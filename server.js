// RapidKL bus tracker — Node.js MVP backend.
// Express server that fetches Malaysia's GTFS-RT vehicle-position feed,
// parses the protobuf, and exposes bus positions + static route metadata
// as JSON for the static frontend in public/.

require("dotenv").config();
const config  = require("./config");
const express = require("express");
const helmet  = require("helmet");
const compression = require("compression");
const rateLimit = require("express-rate-limit");
const { timingSafeEqual } = require("crypto");
const fs = require("fs");
const path = require("path");
const { execSync } = require("child_process");
const fetch = require("node-fetch");
const { transit_realtime } = require("gtfs-realtime-bindings");
const { parse } = require("csv-parse/sync");
const feedSources = require("./feed-sources");
const {
  applyEkfFilter,
  computeTrustWeighted,
  clearTrustBuffers,
  speedStateStats,
} = require("./speeds");
const {
  recordSample,
  buildHeatmap,
  clearLiveAccumulator,
  accumulatorStats,
  buildHistoricalHeatmap,
  MODES: HEATMAP_MODES,
} = require("./heatmap");
const { computeRouteClusters, computeHourOrder } = require("./cluster");
const {
  appendTick,
  closeWriter,
  loadDate,
  listDates,
  pruneToBudget,
  bootCleanup,
  storeStats,
  klDate,
  DATA_DIR,
} = require("./store");
const { computePooledMedians } = require("./pooled");
const { getWeatherForDate, getWeatherForDates, weatherCodeLabel, isRainy } = require("./weather");
const { createSnapper } = require("./snap");
const { correctOutliers, CORRECTION_METHODS } = require("./outliers");
const { initRouter } = require("./router");
const {
  getCrossDayModel,
  setCrossDayModel,
  getModelVersion,
  adjustRow,
  modelStats: crossDayStats,
} = require("./cross-day");
const {
  accumulateUnknownPositions,
  promoteLearnedShapes,
  stats: learnedShapesStats,
} = require("./learned-shapes");
const { augmentJsonlFile } = require("./augment-jsonl");

const PORT = process.env.PORT || 3000;

// Git SHA used as cache-bust query string for CSS/JS assets.
// Resolution order: Railway's commit env var (the runtime image has no
// usable .git — production served a LITERAL EMPTY `?v=` on every deploy,
// so the 1-year immutable Cache-Control pinned returning visitors to stale
// assets) → local git → startup timestamp. The value is validated so an
// empty/garbage string can never reach the asset URLs again.
let BUILD_VERSION = Date.now().toString(36);
try {
  const sha = execSync("git rev-parse --short HEAD", {
    cwd: __dirname,
    stdio: ["pipe", "pipe", "ignore"],
  }).toString().trim();
  if (/^[0-9a-f]{7,40}$/.test(sha)) BUILD_VERSION = sha;
} catch (_) {}
const RAILWAY_SHA = process.env.RAILWAY_GIT_COMMIT_SHA;
if (RAILWAY_SHA && /^[0-9a-f]{7,40}$/i.test(RAILWAY_SHA)) {
  BUILD_VERSION = RAILWAY_SHA.slice(0, 7);
}
// The upstream URL is no longer a constant — feed-sources.js builds it from
// whichever source this process was started with (FEED_SOURCE, fixed at boot;
// see the note at the top of that file). `rtUrl()` keeps the trailing slash
// after `prasarana`, which skips data.gov.my's 301 canonicalization redirect
// (…/prasarana → …/prasarana/) and saves one HTTP round-trip per fetch tick.
// Keep in sync with busapp/config.py URL.
// Upstream feed updates ~every 30 s. The default cache window is 25 s
// (slightly under) so we don't miss a tick. Clients can pass
// `?interval=<seconds>` to /api/buses to shift the floor; the effective
// cache window is `max(25, requestedInterval - 5)` so a 60 s slider gives
// a 55 s cache. Matches Python's `cache_ttl = max(interval, 30)` model.
const FEED_CACHE_BASE_MS = config.FEED_CACHE_BASE_MS;
// Static GTFS for this process's feed source. Overridable alongside DATA_DIR so
// a non-KL collector keeps its own routes, shapes and learned-shapes output.
const GTFS_DIR = process.env.GTFS_DIR
  ? path.resolve(process.env.GTFS_DIR)
  : path.join(__dirname, "gtfs_static");

// Position history sliding window — mirrors Python's MAX_POSITION_HISTORY=20.
// Each entry is { lat, lon, time (ms epoch), speed, calculated_speed,
// speed_kalman, weighted_speed }. Field names match the Python parquet schema
// (busapp/pipeline.py) — only `time` differs in value (ms-epoch vs datetime).
// Trail rendering reads this on the frontend.
const MAX_HISTORY = config.MAX_POSITION_HISTORY;
// Python doesn't time-prune position_history — entries fall off the
// `maxlen=20` deque naturally. We match that: no idle-prune timer here.
// EKF state, trust buffers, and the live heatmap accumulator are also NOT
// pruned per-tick (Python keeps them across bus absences within a day);
// instead they're cleared at KL midnight rollover via `maybeRunDayRollover`,
// matching Python `busapp/state.py:day_rollover`.

const app = express();
app.disable("x-powered-by");
// Exactly one proxy hop (Railway edge; nginx after the Oracle migration).
// Without this, req.ip is the proxy's address for every client, so the
// per-IP login rate limiter collapses into ONE global bucket — any visitor
// could exhaust the 5 attempts/15 min and lock the real admin out. Do NOT
// use `true` (it would trust client-supplied X-Forwarded-For, letting
// attackers spoof distinct IPs to bypass the limiter).
app.set("trust proxy", 1);
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: [
        "'self'",
        "https://unpkg.com",
        "https://cdn.jsdelivr.net",
        "'unsafe-eval'", // deck.gl requires eval
      ],
      styleSrc: ["'self'", "'unsafe-inline'", "https://unpkg.com", "https://cdn.jsdelivr.net"],
      imgSrc: ["'self'", "data:", "blob:", "https://*.maptiler.com", "https://*.openstreetmap.org"],
      connectSrc: [
        "'self'",
        "https://*.maptiler.com",
        "https://basemaps.cartocdn.com",
        "https://*.basemaps.cartocdn.com",
        "https://nominatim.openstreetmap.org",
        "https://*.openstreetmap.org",
        "https://fonts.openmaptiles.org",
      ],
      fontSrc: ["'self'", "https://fonts.gstatic.com"],
      workerSrc: ["blob:"],
      frameSrc: ["'none'"],
    },
  },
  hsts: { maxAge: 15552000, includeSubDomains: true },
}));

// Origin-level gzip. Railway's edge compresses transparently today, but the
// repo must be self-sufficient: the planned Oracle/nginx migration (and any
// direct `node server.js` use) would otherwise serve multi-MB JSON raw —
// measured 49 MB / 18.8 s for a historical day vs 7 MB / 4.6 s gzipped.
app.use(compression({ threshold: 1024 }));

// Serve index.html with ?v=<git-sha> appended to all local CSS/JS URLs.
// index.html itself is never cached so the new version string reaches the
// browser on every deploy, forcing a cache miss on the renamed asset URL.
const INDEX_PATH = path.join(__dirname, "public", "index.html");
app.get(["/", "/index.html"], (_req, res) => {
  const html = fs.readFileSync(INDEX_PATH, "utf8").replace(
    /(<(?:link|script)[^>]+(?:href|src)=")(\.\/)?(\w[\w\-.]*\.(?:css|js))(")/g,
    (_, prefix, _dot, file, suffix) =>
      `${prefix}./${file}?v=${BUILD_VERSION}${suffix}`
  );
  res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.send(html);
});

// Feed status page — renders the monitor sweep so "why is the map empty?" has a
// public answer instead of looking like a broken site.
app.get("/status", (_req, res) => {
  const html = fs
    .readFileSync(path.join(__dirname, "public", "status.html"), "utf8")
    .replace(
      /(<(?:link|script)[^>]+(?:href|src)=")(\.?\/)?(\w[\w\-.]*\.(?:css|js))(")/g,
      (_, prefix, _dot, file, suffix) => `${prefix}/${file}?v=${BUILD_VERSION}${suffix}`
    );
  res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.send(html);
});

app.get("/privacy", (_req, res) => {
  // Same ?v=<git-sha> rewrite as index.html — static .js is served with a
  // 1-year immutable Cache-Control, so the unversioned /theme-toggle.js
  // reference here would pin returning visitors to a stale copy forever.
  const html = fs
    .readFileSync(path.join(__dirname, "public", "privacy.html"), "utf8")
    .replace(
      /(<(?:link|script)[^>]+(?:href|src)=")(\.?\/)?(\w[\w\-.]*\.(?:css|js))(")/g,
      (_, prefix, _dot, file, suffix) => `${prefix}/${file}?v=${BUILD_VERSION}${suffix}`
    );
  res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.send(html);
});

// CSS/JS assets: cache forever — safe because index.html now references them
// with ?v=<git-sha>, so a new deploy produces a new URL = automatic cache bust.
app.use(express.static(path.join(__dirname, "public"), {
  dotfiles: "deny",
  setHeaders(res, filePath) {
    if (filePath.endsWith(".css") || filePath.endsWith(".js")) {
      res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
    }
  },
}));

// Serve config.js from root (not public/) so both server and browser share it
app.get("/config.js", (req, res) => {
  res.setHeader("Content-Type", "application/javascript");
  res.setHeader("Cache-Control", "no-cache");
  res.sendFile(path.join(__dirname, "config.js"));
});

// ──────────────────────────────────────────────────────────────────────────
// Static GTFS lookups — loaded once at startup, kept in memory.
// Mirror the Python load_route_lookup + load_shape_polylines helpers.
// ──────────────────────────────────────────────────────────────────────────

// `optional` skips the warning when the file legitimately doesn't exist
// yet (e.g. `extended_shapes.txt`, which is generated on demand by the
// learned-shapes pipeline — see learned-shapes.js).
function loadCsv(name, { optional = false, dir = GTFS_DIR } = {}) {
  const file = path.join(dir, name);
  if (!fs.existsSync(file)) {
    if (!optional) {
      console.warn(
        `[gtfs] ${name} not found — skipping. Copy it from the` +
          ` Python project's gtfs_static/ directory.`
      );
    }
    return [];
  }
  return parse(fs.readFileSync(file, "utf8"), {
    columns: true,
    skip_empty_lines: true,
    trim: true,
  });
}

// Wrap the static-GTFS load in a function so we can re-run it after the
// learned-shapes promoter writes new rows to `extended_shapes.txt`. Without
// this, freshly promoted LRN_<bus_id> shapes wouldn't render or snap until
// the next process restart — mirrors Python `load_shape_polylines.clear()`
// behaviour at the end of `promote_learned_shapes`.
// `dir` defaults to the repo-level gtfs_static/ (the rapid-bus-kl feed plus the
// learned extended_* files). Fallback feed sources pass their own cache dir —
// A non-primary collector's GTFS_DIR holds only routes/trips/shapes, so the
// optional extended_* loads below no-op there.
function loadGtfsStatic(dir = GTFS_DIR) {
  const routesRows = loadCsv("routes.txt", { dir });
  const tripsRows = loadCsv("trips.txt", { dir });
  const shapesRows = loadCsv("shapes.txt", { dir });
  // Learned shapes — same schema as shapes.txt; concatenated below so
  // downstream loaders treat them uniformly.
  const extendedShapesRows = loadCsv("extended_shapes.txt", { optional: true, dir });
  const allShapesRows = shapesRows.concat(extendedShapesRows);

  // rapid-bus-mrtfeeder's routes.txt has no real names — route_long_name is
  // just the code ("T117") — but every one of its trips carries a headsign
  // like "MRT SURIAN - SEK 11 KOTA DAMANSARA". Recover a proper label from the
  // most common direction-0 headsign per route (deterministic tie-break, so
  // the label is stable across restarts). The trunk feed's own T-routes
  // (T350, T450…) are a different set and don't cover these.
  const headsignByRoute = {};
  {
    const counts = {};
    for (const t of tripsRows) {
      const hs = (t.trip_headsign || "").trim();
      if (!hs || (t.direction_id || "0") !== "0") continue;
      (counts[t.route_id] = counts[t.route_id] || {})[hs] =
        (counts[t.route_id][hs] || 0) + 1;
    }
    for (const rid of Object.keys(counts)) {
      headsignByRoute[rid] = Object.entries(counts[rid])
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0][0];
    }
  }
  // Headsigns arrive ALL-CAPS; title-case for display, keep transit acronyms,
  // and use the trunk feed's "A ~ B" separator style.
  const titleCaseHeadsign = (hs) =>
    hs
      .toLowerCase()
      .replace(/\b[a-z]/g, (c) => c.toUpperCase())
      .replace(/\b(Mrt|Lrt|Ktm|Brt|Kl|Utc|Ppr)\b/g, (m) => m.toUpperCase())
      .replace(/ - /g, " ~ ");

  const routeLabel = (r) => {
    const short = (r.route_short_name || "").trim();
    const long = (r.route_long_name || "").trim();
    if (short && long) return `${short} – ${long}`;
    const code = short || long;
    if (code && /^[A-Z]{0,3}\d+[A-Za-z]*$/.test(code) && headsignByRoute[r.route_id]) {
      return `${code} – ${titleCaseHeadsign(headsignByRoute[r.route_id])}`;
    }
    return code || r.route_id;
  };

  const routeById = Object.fromEntries(routesRows.map((r) => [r.route_id, routeLabel(r)]));
  const routeByTrip = Object.fromEntries(
    tripsRows.map((t) => [t.trip_id, routeById[t.route_id] || "Unknown"])
  );

  // Fallback index for GTFS-RT `trip.route_id`. Some feeds ship stale trip_ids
  // that miss trips.txt entirely; their route_id often matches
  // route_long_name rather than route_id, so index all three.
  const routeByRtRouteId = {};
  for (const r of routesRows) {
    const label = routeLabel(r);
    const short = (r.route_short_name || "").trim();
    const long = (r.route_long_name || "").trim();
    routeByRtRouteId[r.route_id] = label;
    if (short) routeByRtRouteId[short] = label;
    if (long) routeByRtRouteId[long] = label;
  }

  // Learned-route labels: bus_id → label, for buses promoted from unknown.
  const extendedRoutesRows = loadCsv("extended_routes.txt", { optional: true, dir });
  const learnedRouteByBus = {};
  for (const r of extendedRoutesRows) {
    if (r.route_id && r.route_id.startsWith("LRN_")) {
      const busId = r.route_id.slice(4);
      learnedRouteByBus[busId] = `${r.route_short_name} – ${r.route_long_name}`;
    }
  }

  const shapesById = {};
  for (const row of allShapesRows) {
    const sid = row.shape_id;
    if (!shapesById[sid]) shapesById[sid] = [];
    shapesById[sid].push([
      parseFloat(row.shape_pt_lon),
      parseFloat(row.shape_pt_lat),
      parseInt(row.shape_pt_sequence, 10),
    ]);
  }
  for (const sid of Object.keys(shapesById)) {
    shapesById[sid].sort((a, b) => a[2] - b[2]);
    shapesById[sid] = shapesById[sid].map(([lon, lat]) => [lon, lat]);
  }

  const shapesByRoute = {};
  for (const t of tripsRows) {
    const label = routeById[t.route_id] || "Unknown";
    if (!t.shape_id) continue;
    if (!shapesByRoute[label]) shapesByRoute[label] = new Set();
    shapesByRoute[label].add(t.shape_id);
  }
  for (const k of Object.keys(shapesByRoute)) shapesByRoute[k] = [...shapesByRoute[k]];

  const routeByShape = {};
  for (const [label, sids] of Object.entries(shapesByRoute)) {
    for (const sid of sids) {
      if (!(sid in routeByShape)) routeByShape[sid] = label;
    }
  }

  console.log(
    `[gtfs] loaded ${Object.keys(routeById).length} routes, ` +
      `${Object.keys(routeByTrip).length} trips, ` +
      `${Object.keys(shapesById).length} shapes`
  );

  return {
    routeById,
    routeByTrip,
    routeByRtRouteId,
    learnedRouteByBus,
    shapesById,
    shapesByRoute,
    routeByShape,
  };
}

// Mutable bundle so `reloadGtfsStatic()` can swap atomically. Endpoints read
// through `gtfs.*`; `snapper` is rebuilt on reload because createSnapper
// closes over the maps it was constructed with.
let gtfs = loadGtfsStatic();
let snapper = createSnapper(gtfs.shapesById, gtfs.shapesByRoute);
// Handle on the committed gtfs_static/ bundle so switching back restores it
// without a re-parse. `gtfs` above is what route lookups read.
const primaryGtfs = gtfs;

// Build bus_id → LRN_<bus_id> shape_id map from promoted learned shapes.
// Called before each augment so newly-promoted buses are always included.
// Uses the live gtfs.shapesById which already includes extended_shapes.txt.
function buildInferredByBus() {
  const out = {};
  for (const shapeId of Object.keys(gtfs.shapesById)) {
    if (shapeId.startsWith("LRN_")) out[shapeId.slice(4)] = shapeId;
  }
  return out;
}

function reloadGtfsStatic() {
  gtfs = loadGtfsStatic();
  snapper = createSnapper(gtfs.shapesById, gtfs.shapesByRoute);
}

// The feed this process collects. Normally fixed for the process lifetime; the
// one exception is auto-switching between the two KL feeds when one goes dark
// (see feed-sources.js:switchCandidate for why that specific pair is safe).
//
// A switch is STAGED asynchronously and APPLIED synchronously at the top of a
// tick. That ordering is deliberate: the previous attempt swapped a global from
// a fire-and-forget callback, which landed mid-tick and let an in-flight tick
// repopulate the per-bus maps straight after they were cleared.
let FEED_SOURCE = feedSources.activeSource();
let pendingSwitch = null; // { src, bundle } staged by stageSourceSwitch()

// Per-source GTFS bundles. The primary uses the committed gtfs_static/; a
// sibling downloads its own into gtfs_static/<id>/ on first use.
const bundleCache = new Map([[FEED_SOURCE.id, null]]); // null = use `gtfs`

async function loadBundleFor(src) {
  if (src.id === feedSources.PINNED.id) return null; // the committed bundle
  if (bundleCache.has(src.id)) return bundleCache.get(src.id);
  const dir = path.join(GTFS_DIR, src.id);
  await feedSources.ensureStaticDir(src, dir);
  const g = loadGtfsStatic(dir);
  const bundle = { gtfs: g };
  bundleCache.set(src.id, bundle);
  buildMergedSnapper(g);
  return bundle;
}

// Snapping uses a MERGED view of both KL networks rather than only the active
// source's shapes. Two reasons:
//   - Historical days recorded before a switch must still snap. Swapping
//     `snapper` wholesale would leave stored trunk trails with no matching
//     shapes, drawing them as straight chords.
//   - One day file can now span a switch and hold both networks' rows.
// Merging is unambiguous precisely because the two feeds share no route labels
// and no shape ids (verified 2026-08-15).
function buildMergedSnapper(siblingGtfs) {
  const shapesById = Object.assign({}, primaryGtfs.shapesById, siblingGtfs.shapesById);
  const shapesByRoute = Object.assign({}, primaryGtfs.shapesByRoute, siblingGtfs.shapesByRoute);
  snapper = createSnapper(shapesById, shapesByRoute);
  console.log(
    `[gtfs] snapper now covers both KL networks (${Object.keys(shapesById).length} shapes)`
  );
}

// Download the new source's GTFS first, THEN stage. Staging only once the
// bundle is in hand means the apply step is pure pointer assignment and cannot
// fail halfway, which is how the earlier version wedged itself.
function stageSourceSwitch(src) {
  if (pendingSwitch && pendingSwitch.src.id === src.id) return;
  loadBundleFor(src)
    .then((bundle) => {
      pendingSwitch = { src, bundle };
      console.log(`[feed] staged switch to ${src.id}; applies on the next tick`);
    })
    .catch((err) =>
      console.error(`[feed] could not stage switch to ${src.id}:`, err.message)
    );
}

// The active source survives restarts. Railway redeploys on every push, and
// without this each deploy booted back onto the (dead) pinned feed, showed an
// empty map for a minute, then re-discovered the outage and re-switched — the
// "takes a while after every deploy" symptom. Explicit FEED_SOURCE still wins.
const ACTIVE_SRC_FILE = path.join(DATA_DIR, "active-source.json");

function persistActiveSource(id) {
  try {
    const tmp = `${ACTIVE_SRC_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ id }));
    fs.renameSync(tmp, ACTIVE_SRC_FILE);
  } catch (err) {
    console.warn("[feed] could not persist active source:", err.message);
  }
}

async function restorePersistedSource() {
  if (feedSources.isExplicit()) return; // operator's env pin always wins
  let saved;
  try {
    saved = JSON.parse(fs.readFileSync(ACTIVE_SRC_FILE, "utf8")).id;
  } catch {
    return; // no file yet — first run
  }
  if (!saved || saved === FEED_SOURCE.id) return;
  const src = feedSources.COLLECTABLE.find((s) => s.id === saved);
  if (!src) return;
  const bundle = await loadBundleFor(src);
  feedSources.setActive(src);
  FEED_SOURCE = src;
  gtfs = bundle ? bundle.gtfs : primaryGtfs;
  console.log(`[feed] restored ${src.id} from the previous run — no re-discovery delay`);
}

// Runs synchronously at the top of a tick, before any await.
function applyPendingSwitch() {
  if (!pendingSwitch) return;
  const { src, bundle } = pendingSwitch;
  pendingSwitch = null;
  if (!feedSources.setActive(src)) return;

  FEED_SOURCE = src;
  persistActiveSource(src.id);
  // Route lookups follow the active source; `snapper` is deliberately NOT
  // swapped — buildMergedSnapper already made it cover both networks.
  gtfs = bundle ? bundle.gtfs : primaryGtfs;

  // Different fleet: every map below is keyed by bus_id. The two KL feeds have
  // no id overlap today, but clearing is cheap and removes the whole class of
  // stale-state bugs rather than relying on that staying true.
  prevPositions = new Map();
  clearTrustBuffers();
  positionHistory.clear();
  sparklineHistory.clear();
  feedCache = { ts: 0, buses: [] };
  console.warn(`[feed] now collecting ${src.id} (${src.label}); per-bus state cleared`);
}

// ──────────────────────────────────────────────────────────────────────────
// Position history + speed calculation. State lives entirely in this process
// (mirrors Python's st.session_state.position_history). A worker restart on
// Hostinger will lose the history; the frontend trails simply rebuild as new
// ticks arrive.
// ──────────────────────────────────────────────────────────────────────────

const positionHistory = new Map(); // bus_id -> [{ lat, lon, time, speed, calculated_speed, speed_kalman, weighted_speed }]

// Full-day speed timeline keyed by bus_id — pre-binned into 13-min KL-anchored
// buckets (BIN_MINUTES=13, Python parity), reset at midnight rollover. Shipped
// to the bus-table sparkline + detailed timeline, which render bin means
// directly. Binning server-side (instead of shipping raw per-tick entries)
// keeps the /api/buses payload flat (≤ ~111 bins/bus/day) instead of growing
// all day — raw entries reached ~6-7 MB per poll by evening and the frontend
// collapsed them to these exact bins anyway. Per-mode means bake in the
// frontend's per-point fallback chain (mode value ?? raw speed), so bin means
// are identical to the old client-side binning.
const SPARKLINE_BIN_MS = 13 * 60_000;
const KL_OFFSET_MS = 8 * 3600 * 1000; // KL is UTC+8, no DST
function klMidnightMs(tMs) {
  return Math.floor((tMs + KL_OFFSET_MS) / 86_400_000) * 86_400_000 - KL_OFFSET_MS;
}
const sparklineHistory = new Map(); // bus_id -> { anchorMs, bins: Map<binIdx, {rn,rs,cn,cs,kn,ks,tn,ts,on,os}> }

function recordSparkline(busId, e) {
  if (e.time == null) return;
  let sl = sparklineHistory.get(busId);
  if (!sl) {
    sl = { anchorMs: klMidnightMs(e.time), bins: new Map() };
    sparklineHistory.set(busId, sl);
  }
  const idx = Math.floor((e.time - sl.anchorMs) / SPARKLINE_BIN_MS);
  let b = sl.bins.get(idx);
  if (!b) {
    b = { rn: 0, rs: 0, cn: 0, cs: 0, kn: 0, ks: 0, tn: 0, ts: 0, on: 0, os: 0 };
    sl.bins.set(idx, b);
  }
  const raw = e.speed;
  if (raw != null) { b.rn += 1; b.rs += raw; }
  const calc = e.calculated_speed != null ? e.calculated_speed : raw;
  if (calc != null) { b.cn += 1; b.cs += calc; }
  const kal = e.speed_kalman != null ? e.speed_kalman : raw;
  if (kal != null) { b.kn += 1; b.ks += kal; }
  const tru = e.weighted_speed != null ? e.weighted_speed : raw;
  if (tru != null) { b.tn += 1; b.ts += tru; }
  const cor = e.speed_corrected != null ? e.speed_corrected : raw;
  if (cor != null) { b.on += 1; b.os += cor; }
}

// Wire form: { anchor_ms, bin_ms, bins: [[binIdx, raw, calc, kalman, trust,
// corrected], …] } sorted by binIdx; per-mode mean (2 dp) or null when that
// mode had no samples.
function serializeSparkline(sl) {
  if (!sl || sl.bins.size === 0) return null;
  const bins = [...sl.bins.entries()]
    .sort(([a], [b]) => a - b)
    .map(([i, b]) => [
      i,
      b.rn ? round2(b.rs / b.rn) : null,
      b.cn ? round2(b.cs / b.cn) : null,
      b.kn ? round2(b.ks / b.kn) : null,
      b.tn ? round2(b.ts / b.tn) : null,
      b.on ? round2(b.os / b.on) : null,
    ]);
  return { anchor_ms: sl.anchorMs, bin_ms: SPARKLINE_BIN_MS, bins };
}

// Wholesale-replaced each tick — analogous to Python `st.session_state
// .prev_positions`. EKF and calc-speed read from THIS, not positionHistory,
// so a bus absent from the current feed loses its `prev` (Python parity:
// `prev_positions = positions` at the end of pipeline.py replaces the dict).
// positionHistory continues to accumulate per-bus deques for trail rendering
// (mirrors Python's `position_history` deque, which persists across absences).
let prevPositions = new Map();

function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371.0088;
  const toRad = (x) => (x * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

// Active outlier-correction method — controlled by the sidebar selector.
// Mutable so the /api/settings PUT handler can flip it at runtime.
let activeCorrectionMethod = "iqr";

// Python detect_movement: Moving iff displacement > STATUS_DISTANCE_THRESHOLD_M OR raw speed > 1 km/h.
const STATUS_DISTANCE_THRESHOLD_M = config.STATUS_DISTANCE_THRESHOLD_M;

// Python round(x, 1) / round(x, 2) replacements. Math.round is half-away-from-
// zero; Python's round() is banker's (half-to-even). For real GPS-derived
// values, the chance of landing on an exact half at this precision is
// statistically zero — practical results match.
function round1(x) {
  return Math.round(x * 10) / 10;
}
function round2(x) {
  return Math.round(x * 100) / 100;
}

function recordPositionAndComputeSpeed(busId, lat, lon, tMs, speedRaw, nowMs, prev) {
  // Match Python EXACTLY (busapp/speeds/ekf.py:correct_outliers_ekf and
  // busapp/speeds/trust.py:detect_movement):
  //   - `prev` is the previous tick's prev_positions entry, NOT the last
  //     positionHistory deque entry. A bus absent for the previous tick has
  //     no prev → EKF gets dt = 1.0, calc-speed stays None, status = Moving.
  //   - `dt` for both EKF and calc-speed is `curr_vehicle_ts - prev_vehicle_ts`
  //     (GPS-to-GPS, same clock both sides). `prev.time` stores the prev tick's
  //     vehicle.timestamp (or pipeline-now fallback). 120 s cap guards stale
  //     reappearances; dt <= 0 (duplicate/backwards timestamp) returns null.
  let speedCalc = null;
  let dtSec = null;
  let displacementM = null;
  let moved = true; // Python `detect_movement` default before the `if old:`

  if (prev) {
    dtSec = (tMs - prev.time) / 1000;
    const km = haversineKm(prev.lat, prev.lon, lat, lon);
    displacementM = km * 1000;
    speedCalc = dtSec > 0 ? (km / (dtSec / 3600)) : null;
    // Override the default `moved = True`. Python:
    //   moved = (distance_km * 1000) > distance_threshold_m or data["speed"] > 1
    moved = displacementM > STATUS_DISTANCE_THRESHOLD_M || speedRaw > 1;
  }
  const status = moved ? "Moving" : "Stationary";

  // EKF — uses dtSec when we have one, else seeds with dt=1 on first sighting.
  // Matches Python correct_outliers_ekf which sets `dt = 1.0` when bus_id
  // is not in prev_positions.
  const ekfResult = applyEkfFilter(
    busId,
    lat,
    lon,
    speedRaw,
    dtSec != null ? dtSec : 1
  );

  // Trust-weighted speed (rolling window of GPS vs calculated).
  const trustResult = computeTrustWeighted(busId, speedRaw, speedCalc);

  // Append every tick to positionHistory (Python `position_history` parity).
  // This deque persists across absences for trail rendering; it is NOT what
  // EKF/calc reads — those use the wholesale-replaced `prevPositions`.
  const hist = positionHistory.get(busId) || [];
  hist.push({
    lat,
    lon,
    time: tMs,
    speed: speedRaw,
    calculated_speed: speedCalc,
    speed_kalman: ekfResult.filteredSpeedKmh,
    weighted_speed: trustResult.weighted,
  });
  while (hist.length > MAX_HISTORY) hist.shift();
  positionHistory.set(busId, hist);

  // Sparkline bins are recorded in PASS 2 (fetchFeed), after the cross-bus
  // outlier correction, so the bins can include speed_corrected.

  // EXACT Python parity on rounding (busapp/speeds/trust.py:79-83 in the
  // rows.append() that builds the DataFrame):
  //   "calculated_speed": round(calculated_speed, 1) if not None else None
  //   "weighted_speed":   round(weighted_speed, 1)
  //   "trust_score":      round(trust_buf[-1], 2) if trust_buf else 0.7
  // EKF speed_kalman is NOT rounded by Python (passed through verbatim from
  // result["speed"]); we match.
  return {
    calculated_speed: speedCalc != null ? round1(speedCalc) : null,
    speed_kalman: ekfResult.filteredSpeedKmh,
    weighted_speed: round1(trustResult.weighted),
    trust_score: round2(trustResult.trust),
    status,
    trail: hist,
  };
}

// ──────────────────────────────────────────────────────────────────────────
// Live feed cache. Mirrors the Python @st.cache_data wrapper on
// fetch_feed_bytes — re-fetch only every FEED_CACHE_MS ms.
// ──────────────────────────────────────────────────────────────────────────

let feedCache = { ts: 0, buses: [] };
let fetchInFlight = null; // in-flight fetch promise — concurrent callers share it
let feedFailureCount = 0;
let feedSuccessCount = 0;
let feedEmptyCount = 0;
let lastFeedError = null;
let lastFeedFailureMs = 0;
let lastFeedSuccessMs = Date.now();
let lastFeedEmptyMs = 0;

// Per-hour KL weather cache — fetched once per hour, shared across all
// appendTick calls in that hour. Non-blocking: if WeatherAPI is down,
// weather fields write null and the bus pipeline is unaffected.
// Cache weather per (date, hour) with a 10-minute TTL so mid-hour WeatherAPI
// current readings (real-time, no model lag) are reflected in JSONL rows
// within ~10 min, not at the next hour tick.
const WEATHER_CACHE_TTL_MS = 10 * 60 * 1000;
let weatherHourCache = { date: null, hour: null, data: null, fetchedAt: 0, failedUntil: 0 };

async function getCurrentWeather(tMs) {
  // Derive KL date + hour from the tick timestamp.
  const klMs  = tMs + 8 * 3600 * 1000;
  const d     = new Date(klMs);
  const date  = d.toISOString().slice(0, 10);
  const hour  = d.getUTCHours();
  const age   = Date.now() - weatherHourCache.fetchedAt;
  if (weatherHourCache.date === date && weatherHourCache.hour === hour && age < WEATHER_CACHE_TTL_MS) {
    return weatherHourCache.data;
  }
  // Negative cache: during a WeatherAPI outage every attempt can hang ~15 s,
  // so without this every single tick re-paid the full timeout for the
  // duration of the outage. One retry per 90 s instead.
  if (Date.now() < weatherHourCache.failedUntil) return null;
  try {
    const hourly = await getWeatherForDate(date);
    const data   = hourly[hour] || null;
    weatherHourCache = { date, hour, data, fetchedAt: Date.now(), failedUntil: 0 };
    return data;
  } catch (e) {
    // Degrade gracefully — bus data must not be blocked.
    weatherHourCache.failedUntil = Date.now() + 90_000;
    return null;
  }
}

// Match Python busapp/fetch.py: 3 attempts with 1/2/4 s backoff between them.
// Single-shot fetches fail occasionally because data.gov.my has spotty TLS
// reliability; one cheap retry tier closes the gap.
const FEED_RETRY_BACKOFFS_MS = config.FEED_RETRY_BACKOFFS_MS;

async function fetchFeedBytes() {
  let lastErr = null;
  const url = feedSources.rtUrl(FEED_SOURCE);
  for (let attempt = 0; attempt < FEED_RETRY_BACKOFFS_MS.length; attempt++) {
    try {
      const res = await fetch(url, { timeout: 10000 });
      if (!res.ok) throw new Error(`upstream returned ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    } catch (err) {
      lastErr = err;
      if (attempt < FEED_RETRY_BACKOFFS_MS.length - 1) {
        console.warn(
          `[feed] attempt ${attempt + 1}/${FEED_RETRY_BACKOFFS_MS.length} failed: ${err.message}; ` +
            `retrying in ${FEED_RETRY_BACKOFFS_MS[attempt]}ms`
        );
        await new Promise((r) => setTimeout(r, FEED_RETRY_BACKOFFS_MS[attempt]));
      }
    }
  }
  throw lastErr || new Error("upstream fetch failed");
}

// Tracks the KL date of the most recent feed tick so a midnight crossover
// can trigger the day-rollover augmentation. Matches Python's
// busapp/state.py:day_rollover, which augments yesterday's parquet at the
// first fetch after midnight.
let lastKlDateSeen = klDate(Date.now());
// Single-flight guard so we don't kick off two rollover augmentations from
// concurrent ticks.
let rolloverInFlight = false;

// ── Shared pipeline mutex ─────────────────────────────────────────────────
// Rollover, /api/maintenance/run, and startupMaintenance all run
// augmentJsonlFile/convertDayToParquet over the same date files. Without
// mutual exclusion, two concurrent pipelines write the same <file>.tmp and
// renameSync the interleaved result over the only copy of a day's data
// (e.g. an admin maintenance POST while startupMaintenance is still running,
// or a maintenance run straddling KL midnight). The boolean guards above/
// below remain as cheap "already running" signals for skip/409 responses;
// this promise chain is what guarantees the pipelines never overlap.
let pipelineChain = Promise.resolve();
function withPipelineLock(fn) {
  const result = pipelineChain.then(fn);
  pipelineChain = result.then(
    () => undefined,
    () => undefined
  );
  return result;
}

// Rollover state — exposed via /api/rollover-status so the frontend can
// show a "back in Xs" overlay while the pipeline runs.
const rolloverState = {
  inProgress: false,
  startedAt: null,
  estimatedMs: 60_000, // updated after each run with actual elapsed × 1.15 buffer
};

async function maybeRunDayRollover(nowMs) {
  const today = klDate(nowMs);
  if (today === lastKlDateSeen) return;
  const yesterday = lastKlDateSeen;
  lastKlDateSeen = today;

  // Clear per-day state to match Python busapp/state.py:day_rollover —
  //   st.session_state.day_history       = []   → clearLiveAccumulator()
  //   st.session_state.speed_buffers     = {}
  //   st.session_state.calc_speed_buffers = {}  → clearTrustBuffers()
  //   st.session_state.trust_buffers     = {}
  // Python intentionally does NOT clear kalman_states or position_history;
  // we follow suit — only the trust buffers and the live heatmap reset.
  clearTrustBuffers();
  clearLiveAccumulator();
  sparklineHistory.clear();
  // Close yesterday's append stream before the pipeline rewrites/converts/
  // deletes the file — an open fd would write through to the unlinked inode.
  // (appendTick also routes by current KL date now, so no new writes target
  // yesterday; this covers the stream left open from before midnight.)
  closeWriter(yesterday);
  console.log(
    `[rollover] KL date changed ${yesterday} → ${today}; cleared trust/heatmap/sparkline state, augmenting yesterday…`
  );

  if (rolloverInFlight) return;
  rolloverInFlight = true;
  rolloverState.inProgress = true;
  rolloverState.startedAt = Date.now();

  try {
    await withPipelineLock(async () => {
      const t0 = Date.now();
      const model = await getCrossDayModel({ rebuild: true });
      const t1 = Date.now();

      // Process EVERY pending past-day JSONL, not just yesterday — a day
      // whose rollover failed (crash, OOM, transient volume error) used to
      // sit unconverted forever because lastKlDateSeen had already advanced
      // and only restarts or manual maintenance could pick it up. Production
      // precedent: 2026-06-10 sat as JSONL for two days.
      const pendingDays = listDates().filter(
        (d) => d.source === "jsonl" && d.date !== today
      );
      for (const d of pendingDays) {
        closeWriter(d.date);
        try {
          const result = await augmentJsonlFile(
            d.date,
            model,
            snapper,
            gtfs.shapesByRoute,
            buildInferredByBus()
          );
          const t2 = Date.now();
          console.log(
            `[rollover] ${d.date}: model built in ${t1 - t0}ms, augmented ${result.augmented_rows}/${result.rows} rows in ${t2 - t1}ms`
          );

          // Convert augmented JSONL to parquet for compact on-disk storage.
          const conv = await convertDayToParquet(d.date);
          const t3 = Date.now();
          if (conv) {
            const kb = Math.round(conv.size_bytes / 1024);
            console.log(
              `[rollover] ${d.date}: converted to parquet (${conv.rows} rows, ${kb} KB) in ${t3 - t2}ms`
            );
          }
        } catch (err) {
          // Per-date isolation: one bad day must not block the others, and
          // its JSONL stays on disk for the next rollover/restart to retry.
          console.error(`[rollover] processing ${d.date} failed:`, err);
        }
      }

      const elapsed = Date.now() - t0;
      rolloverState.estimatedMs = Math.ceil(elapsed * 1.15);
    });
  } catch (err) {
    console.error(`[rollover] augmenting ${yesterday} failed:`, err);
  } finally {
    rolloverInFlight = false;
    rolloverState.inProgress = false;
  }
}

async function fetchFeed(cacheMs = FEED_CACHE_BASE_MS) {
  const now = Date.now();
  if (now - feedCache.ts < cacheMs) return feedCache.buses;

  // Single-flight guard — the background polling interval and HTTP handlers can
  // both call fetchFeed concurrently. Since fetchFeed is async (awaits network),
  // two instances can interleave and corrupt shared state (prevPositions, EKF).
  // Concurrent callers now SHARE the in-flight promise instead of receiving
  // the possibly-empty stale cache — at cold start, the second of two
  // concurrent first requests used to render "0 buses" for a full poll cycle.
  if (fetchInFlight) return fetchInFlight;
  fetchInFlight = fetchFeedInner(now).finally(() => {
    fetchInFlight = null;
  });
  return fetchInFlight;
}

async function fetchFeedInner(now) {
  try {

  // Day-rollover hook: when this fetch crosses KL midnight, kick off
  // background augmentation of yesterday's JSONL. We don't await it so the
  // current tick isn't blocked; failures just log.
  maybeRunDayRollover(now);

  // Synchronous, before any await: a staged source switch lands cleanly on a
  // tick boundary instead of mid-flight.
  applyPendingSwitch();

  // Feed bytes and weather fetch in parallel — weather used to be awaited
  // serially after the feed, so a WeatherAPI hang stalled the whole tick
  // (every client served stale cache while fetchInFlight was held).
  // weather.js is pinned to KL coordinates, so only the KL collector attaches
  // it — otherwise a non-KL row would carry KL weather indistinguishably.
  const [buffer, tickWeather] = await Promise.all([
    fetchFeedBytes(),
    feedSources.isPrimary() ? getCurrentWeather(now) : Promise.resolve(null),
  ]);
  const message = transit_realtime.FeedMessage.decode(buffer);

  // PASS 1 — parse + per-bus speed estimates (EKF, calc, trust).
  // `speed_corrected` is filled in PASS 2 because Python computes it cross-bus
  // on the tick's full speed array (not per-bus rolling window).
  //
  // We build `newPositions` during the loop and atomically replace
  // `prevPositions` at the end of fetchFeed. This is Python's
  // `prev_positions = positions` semantics — a bus absent from this feed
  // tick loses its prev entry, so on its next return EKF gets dt = 1.0
  // (fresh) and calc-speed stays null.
  const partialBuses = [];
  const newPositions = new Map();
  for (const entity of message.entity) {
    const v = entity.vehicle;
    if (!v || !v.position) continue;
    const busId = v.vehicle ? v.vehicle.id || entity.id : entity.id;
    const tripId = v.trip ? v.trip.tripId : null;
    // Most to least authoritative: trip_id, then the realtime route_id, then
    // its raw string, then the learned LRN label.
    const rtRouteId = v.trip && v.trip.routeId ? String(v.trip.routeId).trim() : null;
    let route = tripId ? gtfs.routeByTrip[tripId] : undefined;
    if (!route || route === "Unknown") {
      route = rtRouteId ? gtfs.routeByRtRouteId[rtRouteId] : undefined;
    }
    if (!route) route = rtRouteId || undefined;
    if (!route) route = gtfs.learnedRouteByBus[busId] || "Unknown";
    const lat = v.position.latitude;
    const lon = v.position.longitude;
    // EXACT Python parity (busapp/pipeline.py:42-46):
    //   sp = round(v.position.speed * 3.6, 1) if v.position.HasField("speed") else 0
    // - Round to 1 decimal place so EKF / outlier correction / trust /
    //   persistence all see the same rounded km/h Python sees.
    // - Default to 0 (NOT null) when the GTFS speed field is absent. That 0
    //   participates in cross-bus IQR/percentile/stdev like every other bus,
    //   which is what Python's `[b["speed"] for b in bus_data]` produces.
    // Math.round here is half-away-from-zero; Python `round()` is banker's
    // rounding. For real GPS values × 3.6 the chance of hitting an exact
    // half is statistically zero, so the practical results match.
    const speedRaw =
      v.position.speed != null
        ? Math.round(v.position.speed * 3.6 * 10) / 10
        : 0;
    const tMs = v.timestamp ? Number(v.timestamp) * 1000 : now;
    const ageSeconds = v.timestamp
      ? Math.max(0, (now - Number(v.timestamp) * 1000) / 1000)
      : 0;
    const isStale = ageSeconds > config.STALE_AGE_THRESHOLD_S;

    // Pull the wholesale-replaced prev for THIS bus (may be undefined when
    // the bus is new or was absent from the previous tick). Pass through
    // both `now` and `prev` so dt = now - prev.time matches Python's
    // (datetime.now() - prev_positions[vid]["timestamp"]).total_seconds().
    const prev = prevPositions.get(busId);
    const {
      calculated_speed,
      speed_kalman,
      weighted_speed,
      trust_score,
      status,
      trail,
    } = recordPositionAndComputeSpeed(busId, lat, lon, tMs, speedRaw, now, prev);

    // Record this tick's position for the NEXT tick's prev lookup.
    newPositions.set(busId, { lat, lon, time: tMs });

    partialBuses.push({
      bus_id: busId,
      lat,
      lon,
      speed: speedRaw,
      calculated_speed,
      speed_kalman,
      weighted_speed,
      trust_score,
      status,
      bearing: v.position.bearing ?? null,
      route,
      trip_id: tripId,
      timestamp: Math.floor(tMs / 1000),
      is_stale: isStale,
      age_seconds: ageSeconds,
      _tMs: tMs,
      _trail: trail,
    });
  }

  // Wholesale replace — Python's `st.session_state.prev_positions = positions`.
  // A bus that wasn't in this tick is now absent from prevPositions, so its
  // next return is treated as a fresh sighting (EKF dt = 1.0, no calc-speed).
  prevPositions = newPositions;

  // PASS 2 — cross-bus per-tick outlier correction over the full speed array.
  // EXACT Python parity (busapp/pipeline.py:76-82):
  //   raw_speeds = [b["speed"] for b in bus_data]            # always numeric (0-default)
  //   if len(raw_speeds) >= 4:
  //       corrected_speeds = correct_outliers_vectorized(
  //           np.array(raw_speeds, dtype=float), correction_method
  //       ).tolist()
  //   else:
  //       corrected_speeds = raw_speeds
  //
  // Every bus contributes its (rounded, 0-defaulted) speed to the cross-bus
  // distribution. Below the 4-bus threshold, Python keeps the raw list —
  // we mirror with a slice() for a value-equal copy. The clipped value is
  // distributed unconditionally — no null-out of speed_corrected.
  const rawSpeedsArr = partialBuses.map((b) => b.speed);
  let correctedArr =
    rawSpeedsArr.length >= 4
      ? correctOutliers(rawSpeedsArr, activeCorrectionMethod)
      : rawSpeedsArr.slice();
  // Defense in depth: a correction method must return one value per input.
  // A shorter array silently pairs bus i with bus j's corrected speed and
  // persists it (zscore's degenerate path did exactly this before it was
  // fixed at the source in outliers.js).
  if (correctedArr.length !== rawSpeedsArr.length) {
    console.warn(
      `[feed] correction method ${activeCorrectionMethod} returned ${correctedArr.length} values for ${rawSpeedsArr.length} buses — using raw speeds for this tick`
    );
    correctedArr = rawSpeedsArr.slice();
  }

  const buses = [];
  for (let i = 0; i < partialBuses.length; i++) {
    const pb = partialBuses[i];
    const speed_corrected = correctedArr[i];
    // Backfill speed_corrected onto the latest trail point (PASS 1 built the
    // trail before PASS 2 cross-bus correction was available).
    if (pb._trail && pb._trail.length > 0) {
      pb._trail[pb._trail.length - 1].speed_corrected = speed_corrected;
    }
    // `tickSpeeds` uses internal mode short-names (raw/corrected/calc/kalman/
    // trust). `appendTick` maps those to the Python-matching schema columns
    // (speed / speed_corrected / calculated_speed / speed_kalman /
    // weighted_speed) before writing. Mode short-names are NOT renamed —
    // they're internal selectors for dropdowns, URL params, and accumulators.
    const tickSpeeds = {
      raw: pb.speed,
      calc: pb.calculated_speed,
      kalman: pb.speed_kalman,
      trust: pb.weighted_speed,
      corrected: speed_corrected,
    };
    // Feed the heatmap accumulator. Per-(bus_id, hour, mode) first-stage
    // median; /api/heatmap does the route-level second-stage median.
    recordSample(pb.bus_id, pb.route, pb._tMs, tickSpeeds);
    // Full-day sparkline bins — recorded here (not PASS 1) so the bins
    // include the cross-bus speed_corrected. Reset at midnight rollover.
    recordSparkline(pb.bus_id, {
      time: pb._tMs,
      speed: pb.speed,
      calculated_speed: pb.calculated_speed,
      speed_kalman: pb.speed_kalman,
      weighted_speed: pb.weighted_speed,
      speed_corrected,
    });
    // Persist so the accumulator survives restarts and pooled / historical
    // features have data to read.
    appendTick(
      pb.bus_id,
      pb.route,
      pb._tMs,
      pb.lat,
      pb.lon,
      tickSpeeds,
      pb.trust_score,
      tickWeather,
      FEED_SOURCE.id
    );

    buses.push({
      bus_id: pb.bus_id,
      lat: pb.lat,
      lon: pb.lon,
      speed: pb.speed,
      calculated_speed: pb.calculated_speed,
      speed_kalman: pb.speed_kalman,
      weighted_speed: pb.weighted_speed,
      speed_corrected,
      trust_score: pb.trust_score,
      status: pb.status,
      bearing: pb.bearing,
      route: pb.route,
      trip_id: pb.trip_id,
      timestamp: pb.timestamp,
      is_stale: pb.is_stale,
      age_seconds: pb.age_seconds,
      trail: pb._trail,
      sparkline_bins: serializeSparkline(sparklineHistory.get(pb.bus_id)),
      snapped_trail: snapper.snapTrail(pb._trail, pb.route, pb.bus_id),
    });
  }

  // No per-tick pruning. Python's pipeline replaces `prev_positions`
  // wholesale (handled above by `prevPositions = newPositions`), but
  // intentionally KEEPS kalman_states, speed_buffers, calc_speed_buffers,
  // trust_buffers, and day_history across bus absences within a single KL
  // day. They're cleared on midnight rollover only.
  feedCache = { ts: now, buses };
  feedSuccessCount += 1;
  lastFeedSuccessMs = now;
  feedFailureCount = 0; // reset consecutive failure count on success
  lastFeedError = null;
  if (buses.length === 0) {
    feedEmptyCount += 1;
    lastFeedEmptyMs = now;
    console.warn(
      `[feed] 0 vehicles returned from ${FEED_SOURCE.id} ` +
        `(consecutive empty: ${feedEmptyCount})`
    );
  } else {
    feedEmptyCount = 0; // reset on any non-empty tick
  }
  return buses;

  } catch (err) {
    feedFailureCount += 1;
    lastFeedError = err.message || String(err);
    lastFeedFailureMs = Date.now();
    throw err;
  }
}

// ──────────────────────────────────────────────────────────────────────────
// JSON API
// ──────────────────────────────────────────────────────────────────────────

// Historical replay of /api/buses for a past date. Streams the date's
// JSONL/parquet into per-bus aggregates: each bus gets its full day's
// trail plus the last-known position fields the live feed exposes.
// Same response shape as live so the frontend code doesn't need to fork.
const MAX_HIST_TRAIL = 200; // cap per-bus trail length so payload stays sane

async function buildHistoricalBuses(date) {
  // Try to reuse a previously-built cross-day model; only kicks off a build
  // when /api/maintenance/run has populated it (or this is the first call
  // after a startup-triggered build). Skipping the rebuild here keeps the
  // date-picker click responsive.
  const model = await getCrossDayModel().catch(() => null);

  const byBus = new Map();
  await loadDate(date, (row) => {
    let b = byBus.get(row.bus_id);
    if (!b) {
      b = {
        bus_id: row.bus_id,
        route: row.route || "Unknown",
        trail: [],
      };
      byBus.set(row.bus_id, b);
    }
    // Prefer the precomputed adj_lat / adj_lon if the file was augmented
    // on disk (parquet from Python, or JSONL after /api/maintenance/run).
    // Fall back to live-adjusting via the cross-day model when adj_* are
    // absent. Pass-16 semantics: > 2 km from typical → substitute typical.
    let lat = row.lat;
    let lon = row.lon;
    if (row.adj_lat != null && row.adj_lon != null) {
      lat = row.adj_lat;
      lon = row.adj_lon;
    } else if (model) {
      const adj = adjustRow(model, row);
      if (adj) {
        lat = adj.lat;
        lon = adj.lon;
      }
    }
    b.trail.push({
      lat,
      lon,
      time: row.time,
      speed: row.speed,
      speed_corrected: row.speed_corrected ?? null,
      calculated_speed: row.calculated_speed,
      speed_kalman: row.speed_kalman,
      weighted_speed: row.weighted_speed,
      // Carry the precomputed snap fields through so the renderer can skip
      // re-projection when they're already on disk. cumdist is wire-rounded
      // to 0.1 m — full doubles serialize at 15-17 digits for no benefit
      // (persisted values are untouched; this is response assembly only).
      snap_shape_id: row.snap_shape_id ?? null,
      snap_cumdist: row.snap_cumdist != null ? Math.round(row.snap_cumdist * 10) / 10 : null,
    });
    // Always overwrite the last-known fields so the dot lands at the
    // bus's final position of the day (adjusted if the model fired).
    b.lat = lat;
    b.lon = lon;
    b.speed = row.speed;
    b.calculated_speed = row.calculated_speed;
    b.speed_kalman = row.speed_kalman;
    b.weighted_speed = row.weighted_speed;
    b.trust_score = null;
    b.bearing = null;
    b.trip_id = null;
    b.timestamp = Math.floor(row.time / 1000);
  });
  // Even-spaced subsample of each trail so a 1000-point full-day trail
  // collapses to 200 representative dots. Preserves first + last so the
  // line layer's endpoints remain stable.
  for (const b of byBus.values()) {
    if (b.trail.length > MAX_HIST_TRAIL) {
      const step = b.trail.length / MAX_HIST_TRAIL;
      const sampled = [];
      for (let i = 0; i < MAX_HIST_TRAIL; i++) {
        sampled.push(b.trail[Math.floor(i * step)]);
      }
      sampled[sampled.length - 1] = b.trail[b.trail.length - 1];
      b.trail = sampled;
    }
    // Snap historical trails to GTFS polylines so the map shows curved
    // road-following paths instead of straight chords between sampled GPS
    // positions. Falls back to chords (or gaps if > 3 km) when no shape
    // matches within the perpendicular threshold.
    b.snapped_trail = snapper.snapTrail(b.trail, b.route);
  }
  return [...byBus.values()];
}

// LRU of fully-serialized historical /api/buses responses. Past-day files
// are immutable outside maintenance, so entries key on the source file's
// mtime (changes on re-augmentation / rollover conversion / admin upload)
// plus the cross-day model version (entries built before the model existed
// would otherwise cache un-adjusted positions for un-augmented days).
// The serialized Buffer is cached so a repeat date-pick skips both the
// multi-second rebuild AND the multi-MB JSON.stringify.
const HIST_BUSES_CACHE_LIMIT = 3;
const histBusesCache = new Map(); // date -> { key, buf }

app.get("/api/buses", async (req, res) => {
  const date = req.query.date;
  // Same guard as /api/weather (server.js gotcha: `date` reaches filesystem
  // paths in loadDate — see the chokepoint check there too).
  if (date && date !== "today" && !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return res.status(400).json({ error: "date must be YYYY-MM-DD" });
  }
  const today = klDate(Date.now());
  const wantsHistorical = date && date !== today && date !== "today";

  if (wantsHistorical) {
    try {
      const srcEntry = listDates().find((d) => d.date === date);
      const key = `${srcEntry ? srcEntry.mtime_ms : 0}|${getModelVersion()}`;
      const cached = histBusesCache.get(date);
      if (cached && cached.key === key) {
        // Refresh recency so date-hopping doesn't evict the active date.
        histBusesCache.delete(date);
        histBusesCache.set(date, cached);
        return res.type("application/json").send(cached.buf);
      }
      const buses = await buildHistoricalBuses(date);
      const buf = Buffer.from(
        JSON.stringify({
          ts: Date.now(),
          count: buses.length,
          buses,
          is_historical: true,
          date,
        })
      );
      histBusesCache.set(date, { key, buf });
      while (histBusesCache.size > HIST_BUSES_CACHE_LIMIT) {
        histBusesCache.delete(histBusesCache.keys().next().value);
      }
      return res.type("application/json").send(buf);
    } catch (err) {
      console.error("[api/buses historical]", err);
      return res.status(500).json({ error: "Internal server error" });
    }
  }

  try {
    // Slider-driven cache window. Mirrors Python's `cache_ttl =
    // max(interval, API_UPDATE_INTERVAL=30)` so a user with a long polling
    // interval doesn't hammer the upstream feed. We use a 5-second under-
    // cushion so the cache expires slightly before the next client poll.
    const reqInterval = parseInt(req.query.interval, 10);
    const cacheMs = Number.isFinite(reqInterval) && reqInterval > 0
      ? Math.max(FEED_CACHE_BASE_MS, (reqInterval - 5) * 1000)
      : FEED_CACHE_BASE_MS;
    const buses = await fetchFeed(cacheMs);
    res.json({
      ts: feedCache.ts,
      count: buses.length,
      buses,
      is_historical: false,
      date: today,
    });
  } catch (err) {
    console.error("[api/buses]", err);
    res.status(502).json({ error: "Internal server error" });
  }
});

app.get("/api/routes", (_req, res) => {
  res.json({ routes: Object.values(gtfs.routeById).sort() });
});

// Returns the lat/lon bounding box for a specific bus from the historical day
// that has the most data points for that bus (morning-to-end coverage).
// Scans the most recent BUS_BBOX_MAX_DAYS past dates and picks the one with
// the highest row count. Results are cached per bus_id — a full scan costs
// seconds of event-loop-blocking parquet decode, and the answer only changes
// when a past-day file lands or is rewritten (rollover, re-augmentation,
// upload), so the cache key is a fingerprint of the scanned files' mtimes.
const BUS_BBOX_MAX_DAYS = 14;
const busBboxCache = new Map(); // bus_id -> { stamp, payload }

app.get("/api/bus-bbox", async (req, res) => {
  const busId = String(req.query.bus_id || "").trim();
  if (!busId) return res.status(400).json({ error: "bus_id required" });

  const today = klDate(Date.now());
  // listDates() is sorted newest-first; bound the scan so cost stays flat as
  // history grows (recent days are also more representative of where a bus
  // currently roams).
  const pastDates = listDates()
    .filter((d) => d.date < today)
    .slice(0, BUS_BBOX_MAX_DAYS);
  if (pastDates.length === 0) return res.json({ bbox: null });

  const stamp = pastDates.map((d) => `${d.date}:${d.mtime_ms}`).join("|");
  const cached = busBboxCache.get(busId);
  if (cached && cached.stamp === stamp) return res.json(cached.payload);

  let bestDate = null, bestCount = 0, bestBbox = null;

  for (const d of pastDates) {
    let count = 0;
    let minLat = Infinity, maxLat = -Infinity, minLon = Infinity, maxLon = -Infinity;
    await loadDate(d.date, (row) => {
      if (row.bus_id !== busId) return;
      const lat = row.adj_lat ?? row.lat;
      const lon = row.adj_lon ?? row.lon;
      if (lat == null || lon == null || !Number.isFinite(lat) || !Number.isFinite(lon)) return;
      count++;
      if (lat < minLat) minLat = lat;
      if (lat > maxLat) maxLat = lat;
      if (lon < minLon) minLon = lon;
      if (lon > maxLon) maxLon = lon;
    });
    if (count > bestCount) {
      bestCount = count;
      bestDate = d.date;
      bestBbox = { minLat, maxLat, minLon, maxLon };
    }
  }

  const payload = bestBbox
    ? { bbox: bestBbox, date: bestDate, count: bestCount }
    : { bbox: null };
  busBboxCache.set(busId, { stamp, payload });
  res.json(payload);
});

app.get("/api/shapes", (req, res) => {
  // Optional ?routes=label1,label2 filter; otherwise returns ALL polylines.
  // For "Active only" mode the frontend can intersect with currently-visible
  // buses' routes and pass them here.
  const routesParam = req.query.routes;
  let shapeIds = null;
  if (routesParam) {
    shapeIds = new Set();
    for (const label of String(routesParam).split(",")) {
      for (const sid of gtfs.shapesByRoute[label] || []) shapeIds.add(sid);
    }
  }
  const shapes = {};
  const routeOf = {};
  for (const sid of Object.keys(gtfs.shapesById)) {
    if (shapeIds && !shapeIds.has(sid)) continue;
    shapes[sid] = gtfs.shapesById[sid];
    if (gtfs.routeByShape[sid]) routeOf[sid] = gtfs.routeByShape[sid];
  }
  // `route_of` lets the frontend color each polyline by its route's cluster.
  // Shape geometry changes only on deploy or LRN-shape promotion (rare) —
  // let browsers reuse it for an hour instead of re-downloading ~700 KB gz
  // on every page load.
  res.setHeader("Cache-Control", "public, max-age=3600");
  res.json({ shapes, route_of: routeOf });
});

// Frontend-facing config bundle. Currently just the MapTiler API key, so the
// public placeholder in main.js can be replaced server-side without baking a
// secret into the static bundle. Set MAPTILER_KEY to enable the satellite
// basemap at production volume.
app.get("/api/config", (_req, res) => {
  res.json({
    maptiler_key: process.env.MAPTILER_KEY || null,
  });
});

app.get("/api/health", (_req, res) => {
  let totalHistoryPoints = 0;
  for (const hist of positionHistory.values()) totalHistoryPoints += hist.length;
  const nowMs = Date.now();
  res.json({
    ok: true,
    routes: Object.keys(gtfs.routeById).length,
    shapes: Object.keys(gtfs.shapesById).length,
    cached_buses: feedCache.buses.length,
    cache_age_ms: nowMs - feedCache.ts,
    tracked_buses: positionHistory.size,
    total_history_points: totalHistoryPoints,
    feed_ok: feedFailureCount === 0,
    feed_failure_count: feedFailureCount,
    feed_success_count: feedSuccessCount,
    feed_empty_count: feedEmptyCount,
    // What this process collects, plus the latest sweep of every known source
    // — the comparison that makes a dead feed obvious.
    feed_source: {
      id: FEED_SOURCE.id,
      label: FEED_SOURCE.label,
      region: FEED_SOURCE.region,
      is_primary: feedSources.isPrimary(),
      monitor: feedSources.monitorStatus(),
    },
    last_feed_failure_ms: lastFeedFailureMs || null,
    last_feed_success_ms: lastFeedSuccessMs || null,
    last_feed_empty_ms: lastFeedEmptyMs || null,
    feed_down_for_ms: feedFailureCount > 0 && lastFeedFailureMs ? nowMs - lastFeedSuccessMs : 0,
    ...speedStateStats(),
    heatmap: accumulatorStats(),
    store: storeStats(),
  });
});

app.get("/api/heatmap", async (req, res) => {
  const requested = req.query.mode || "trust";
  const anchorMode = req.query.anchor === "pooled" ? "pooled" : "physical";
  const requestedDate = req.query.date;
  if (requestedDate && requestedDate !== "today" && !/^\d{4}-\d{2}-\d{2}$/.test(requestedDate)) {
    return res.status(400).json({ error: "date must be YYYY-MM-DD" });
  }
  const today = klDate(Date.now());
  // "today" or absent → live accumulator (real-time). Anything else → stream
  // the JSONL once into a scratch accumulator and answer from that.
  const isHistorical =
    requestedDate && requestedDate !== today && requestedDate !== "today";

  // Helper that picks the right buildHeatmap callable based on `date`.
  async function buildOne(mode, anchorOverride) {
    if (isHistorical) {
      const hist = await buildHistoricalHeatmap(
        requestedDate,
        loadDate,
        { mode, anchor: anchorOverride }
      );
      if (hist == null) {
        // No data for that date — return an empty-but-well-formed payload.
        return {
          ts: Date.now(),
          mode,
          anchor_mode: anchorMode,
          anchor: anchorOverride,
          edges: [],
          spike_threshold: null,
          tz: "Asia/Kuala_Lumpur",
          kl_date: requestedDate,
          routes: [],
          hours: Array.from({ length: 24 }, (_, i) => i),
          cells: [],
          stats: { buses_tracked: 0, samples_total: 0, cells_populated: 0 },
        };
      }
      return hist;
    }
    return buildHeatmap({ mode, anchor: anchorOverride });
  }

  try {
    let pooled = null;
    if (anchorMode === "pooled") pooled = (await computePooledMedians()).anchors;

    if (requested === "all") {
      const all = {};
      for (const m of HEATMAP_MODES) {
        // > 0 (not just != null): a pooled median of exactly 0 — possible
        // when history is dominated by parked buses — collapses every bin
        // edge to ~0 and blanks the heatmap. Mirrors Python _resolve_anchor
        // (`if v and v > 0`).
        const anchorOverride =
          anchorMode === "pooled" && pooled[m] > 0 ? pooled[m] : null;
        all[m] = await buildOne(m, anchorOverride);
      }
      return res.json({
        ts: Date.now(),
        anchor_mode: anchorMode,
        modes: HEATMAP_MODES,
        per_mode: all,
        kl_date: isHistorical ? requestedDate : today,
        is_historical: isHistorical,
      });
    }

    if (!HEATMAP_MODES.includes(requested)) {
      return res.status(400).json({
        error: `unknown mode '${requested}', expected 'all' or one of ${HEATMAP_MODES.join(", ")}`,
      });
    }
    const anchorOverride =
      anchorMode === "pooled" && pooled && pooled[requested] > 0
        ? pooled[requested]
        : null;
    const body = await buildOne(requested, anchorOverride);
    body.anchor_mode = anchorMode;
    body.is_historical = isHistorical;
    res.json(body);
  } catch (err) {
    console.error("[api/heatmap]", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// GET /api/weather?date=YYYY-MM-DD  (or ?date=today)
// Returns hourly weather for KL for the requested date.
// Shape: { date, hours: { "0": {temp,precip,wind,code,label,rainy}, ... } }
app.get("/api/weather", async (req, res) => {
  try {
    const now8 = new Date(Date.now() + 8 * 3600 * 1000);
    const today = now8.toISOString().slice(0, 10);
    const rawDate = req.query.date;
    if (rawDate && rawDate !== "today" && !/^\d{4}-\d{2}-\d{2}$/.test(rawDate))
      return res.status(400).json({ error: "date must be YYYY-MM-DD" });
    const date = (!rawDate || rawDate === "today") ? today : rawDate;
    const hourly = await getWeatherForDate(date);
    // Annotate each hour with a human label and rainy flag for the frontend.
    const hours = {};
    for (const [h, d] of Object.entries(hourly)) {
      hours[h] = { ...d, label: weatherCodeLabel(d.code), rainy: isRainy(d) };
    }
    res.json({ date, hours });
  } catch (err) {
    console.error("[api/weather]", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// GET /api/weather/range?start=YYYY-MM-DD&end=YYYY-MM-DD
// Returns weather for every date in [start, end] inclusive.
// Shape: { dates: { "YYYY-MM-DD": { hours: {...} } } }
app.get("/api/weather/range", async (req, res) => {
  try {
    const { start, end } = req.query;
    if (!start || !end) return res.status(400).json({ error: "start and end required" });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end))
      return res.status(400).json({ error: "start and end must be YYYY-MM-DD" });
    // Build date list.
    const dates = [];
    let cur = new Date(start + "T00:00:00Z");
    const endDate = new Date(end + "T00:00:00Z");
    while (cur <= endDate) {
      dates.push(cur.toISOString().slice(0, 10));
      cur.setUTCDate(cur.getUTCDate() + 1);
    }
    if (dates.length > 90) return res.status(400).json({ error: "range max 90 days" });
    const weatherMap = await getWeatherForDates(dates);
    const result = {};
    for (const [d, hourly] of weatherMap) {
      const hours = {};
      for (const [h, data] of Object.entries(hourly)) {
        hours[h] = { ...data, label: weatherCodeLabel(data.code), rainy: isRainy(data) };
      }
      result[d] = { hours };
    }
    res.json({ dates: result });
  } catch (err) {
    console.error("[api/weather/range]", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

app.get("/api/pooled-anchors", async (_req, res) => {
  try {
    res.json(await computePooledMedians());
  } catch (err) {
    console.error("[api/pooled-anchors]", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// Mirror of Python's "Pre-augment all history" button. SINGLE-PASS over all
// stored dates feeding both the cross-day position model AND the unknown-
// observation accumulator simultaneously, then runs the learned-shape
// promotion. Previously the model + accumulator did independent full scans
// of every parquet/jsonl — roughly halves the runtime.
const {
  buildCrossDayModelFromRow,
  finalizeCrossDayModel,
  unknownAccumulatorFromRow,
  closeUnknownAccumulator,
} = require("./maintenance-pass");
const { convertDayToParquet } = require("./convert-day");

let maintenanceInFlight = false;
let lastMaintenanceReport = null; // exposed via /api/maintenance/status
app.post("/api/maintenance/run", requireAdmin, express.json({ limit: "16kb" }), async (_req, res) => {
  if (maintenanceInFlight) {
    return res.status(409).json({ error: "maintenance already running" });
  }
  maintenanceInFlight = true;
  // Respond immediately and run in the background — the full-history scan
  // outlives the edge proxy's request timeout (the synchronous version 502'd
  // and, before the memory fixes, took the whole process down with it). The
  // report lands in /api/maintenance/status when done.
  res.status(202).json({ started: true, status_url: "/api/maintenance/status" });
  try {
    await withPipelineLock(async () => {
    const dates = listDates();
    console.log(
      `[maintenance] starting single-pass scan of ${dates.length} date(s)…`
    );
    const t0 = Date.now();
    const crossDayCtx = buildCrossDayModelFromRow();
    const unknownCtx = unknownAccumulatorFromRow();
    // The cross-day model only consumes the most recent N days (memory cap —
    // see CROSS_DAY_MODEL_MAX_DAYS in config.js); the unknown accumulator
    // still sees every date. listDates() is newest-first.
    const today = klDate(Date.now());
    const modelDates = new Set(
      dates
        .filter((d) => d.date !== today)
        .slice(0, config.CROSS_DAY_MODEL_MAX_DAYS)
        .map((d) => d.date)
    );
    let totalRows = 0;
    let modelDaysUsed = 0;
    for (let i = 0; i < dates.length; i++) {
      const d = dates[i];
      // Skip today's in-progress data entirely — Python parity: both
      // build_cross_day_position_model and accumulate_unknown_positions skip
      // today. Feeding a partial day to the unknown accumulator was worse
      // than useless: its per-(bus, date) dedup then permanently truncated
      // that day's position count against the >= 100 promotion criterion.
      if (d.date === today) continue;
      const tDate = Date.now();
      let dateRows = 0;
      // Whole days, newest first, until the row budget is spent — the model's
      // memory tracks rows held (see CROSS_DAY_MODEL_MAX_ROWS in config.js).
      const inModel =
        modelDates.has(d.date) &&
        crossDayCtx.rowsSeenRef() < config.CROSS_DAY_MODEL_MAX_ROWS;
      if (inModel) modelDaysUsed += 1;
      await loadDate(d.date, (row) => {
        if (inModel) crossDayCtx.consume(row);
        unknownCtx.consume(row, d.date);
        dateRows += 1;
      });
      totalRows += dateRows;
      console.log(
        `[maintenance] ${i + 1}/${dates.length} ${d.date}: ${dateRows.toLocaleString()} rows in ${Date.now() - tDate}ms`
      );
    }
    const model = finalizeCrossDayModel(crossDayCtx, modelDaysUsed);
    // Install into the cross-day cache — this freshly-built model used to be
    // discarded, leaving buildHistoricalBuses adjusting against a stale (or
    // absent) model until the next midnight rebuild.
    setCrossDayModel(model);
    const unknownCount = await closeUnknownAccumulator(unknownCtx);
    const t1 = Date.now();
    console.log(`[maintenance] scan done in ${t1 - t0}ms; promoting…`);
    const promotionResult = await promoteLearnedShapes();
    // Reload the static-GTFS bundle so freshly written extended_shapes.txt
    // rows take effect in this process without a restart. Mirrors Python's
    // load_shape_polylines.clear() / load_shape_geometries.clear() at the
    // end of promote_learned_shapes.
    if (promotionResult.promoted > 0) {
      reloadGtfsStatic();
      console.log(
        `[maintenance] reloaded static GTFS (now ${Object.keys(gtfs.shapesById).length} shapes)`
      );
    }
    const t2 = Date.now();
    console.log(
      `[maintenance] promotion done in ${t2 - t1}ms; cumulative ${t2 - t0}ms`
    );

    // JSONL augmentation: write adj_lat/adj_lon/snap_shape_id/snap_cumdist
    // back to each stored day's file. Mirrors Python snap_augment_parquet.
    // Skips today's file (live pipeline is mid-write) and files already
    // augmented. Done AFTER promotion + GTFS reload so newly-published
    // LRN_* shapes are eligible snap targets for unknown-route rows.
    let augmentedFiles = 0;
    let augmentedRows = 0;
    // Dates whose augmentation threw — these must NOT be converted below:
    // convertDayToParquet deletes the JSONL after writing, and a parquet
    // written from un-augmented rows has null adj_*/snap_* columns with no
    // remaining source to re-augment from. Leave the JSONL in place so the
    // next maintenance run (or startup) can retry the augment.
    const augmentFailed = new Set();
    for (const d of dates) {
      if (d.date === today) continue;
      try {
        const result = await augmentJsonlFile(
          d.date,
          model,
          snapper,
          gtfs.shapesByRoute,
          buildInferredByBus()
        );
        if (!result.skipped) {
          augmentedFiles += 1;
          augmentedRows += result.augmented_rows;
          console.log(
            `[maintenance] augmented ${d.date}: ${result.augmented_rows}/${result.rows} rows`
          );
        }
      } catch (err) {
        augmentFailed.add(d.date);
        console.error(`[maintenance] augment ${d.date} failed:`, err);
      }
    }
    const t3 = Date.now();
    console.log(
      `[maintenance] augmentation done in ${t3 - t2}ms; total ${t3 - t0}ms`
    );

    // Convert any augmented JSOLs (past days) to parquet. A JSONL is only
    // eligible if it exists AND is not today's file (still being written).
    // Already-converted days have no JSONL so convertDayToParquet returns null.
    let convertedFiles = 0;
    let convertedRows = 0;
    for (const d of dates) {
      if (d.date === today) continue;
      if (augmentFailed.has(d.date)) {
        console.warn(
          `[maintenance] skipping conversion of ${d.date} — augmentation failed, keeping JSONL for retry`
        );
        continue;
      }
      try {
        const conv = await convertDayToParquet(d.date);
        if (conv != null) {
          convertedFiles += 1;
          convertedRows += conv.rows;
          const kb = Math.round(conv.size_bytes / 1024);
          console.log(
            `[maintenance] converted ${d.date}: ${conv.rows} rows → ${kb} KB parquet`
          );
        }
      } catch (err) {
        console.error(`[maintenance] convert ${d.date} failed:`, err);
      }
    }
    const t4 = Date.now();
    console.log(
      `[maintenance] conversion done in ${t4 - t3}ms; total ${t4 - t0}ms`
    );

    lastMaintenanceReport = {
      ok: true,
      finished_at: new Date().toISOString(),
      cross_day_model: {
        rows: model.total_rows,
        days: model.days_scanned,
        bus_route_bucket_cells: model.byBusRouteBucket.size,
        route_bucket_cells: model.byRouteBucket.size,
      },
      unknown_accumulator: {
        observations_written: unknownCount,
      },
      learned_shapes: {
        ...promotionResult,
      },
      jsonl_augmentation: {
        files_augmented: augmentedFiles,
        rows_with_snap: augmentedRows,
      },
      parquet_conversion: {
        files_converted: convertedFiles,
        rows_converted: convertedRows,
      },
      single_pass_rows: totalRows,
      total_elapsed_ms: t4 - t0,
    };
    console.log("[maintenance] report:", JSON.stringify(lastMaintenanceReport));
    });
  } catch (err) {
    console.error("[api/maintenance/run]", err);
    // Status endpoint is unauthenticated — generic text only, detail in logs.
    lastMaintenanceReport = {
      ok: false,
      finished_at: new Date().toISOString(),
      error: "internal error — see server logs",
    };
  } finally {
    maintenanceInFlight = false;
  }
});

app.get("/api/maintenance/status", (_req, res) => {
  res.json({
    in_flight: maintenanceInFlight,
    last_run: lastMaintenanceReport,
    cross_day: crossDayStats(),
    learned: learnedShapesStats(),
  });
});

app.get("/api/dates", (_req, res) => {
  res.json({ dates: listDates() });
});

// Stream a raw data file for a given date. Prefers .parquet; falls back to
// .jsonl for today's live file. Used by the sync-data script to pull
// accumulated data from any running instance (production → local, or
// old host → new host at migration time).
app.get("/api/data/:date", requireAdmin, (req, res) => {
  const date = req.params.date;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return res.status(400).json({ error: "date must be YYYY-MM-DD" });
  }
  const parquetPath = path.join(DATA_DIR, `${date}.parquet`);
  const jsonlPath   = path.join(DATA_DIR, `${date}.jsonl`);
  if (fs.existsSync(parquetPath)) {
    res.setHeader("Content-Type", "application/octet-stream");
    res.setHeader("Content-Disposition", `attachment; filename="${date}.parquet"`);
    return fs.createReadStream(parquetPath).pipe(res);
  }
  if (fs.existsSync(jsonlPath)) {
    res.setHeader("Content-Type", "application/x-ndjson");
    res.setHeader("Content-Disposition", `attachment; filename="${date}.jsonl"`);
    return fs.createReadStream(jsonlPath).pipe(res);
  }
  res.status(404).json({ error: `no data for ${date}` });
});

// Upload a pre-augmented parquet from an external source (e.g. local Python
// snap_augment_parquet). Overwrites any existing file for that date.
// Used by upload-data.sh to push locally-fixed parquets to Railway.
app.post("/api/data/:date", requireAdmin,
  express.raw({ type: "*/*", limit: "50mb" }),
  (req, res) => {
    const date = req.params.date;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return res.status(400).json({ error: "date must be YYYY-MM-DD" });
    }
    // Validate parquet magic bytes BEFORE persisting — a malformed upload
    // (the upload-data.sh UTC foot-gun shipped JSONL bytes as .parquet to
    // this exact endpoint and masked 2026-06-10 for two days) silently
    // overwrites a real day's file with garbage.
    const body = req.body;
    const isParquet =
      Buffer.isBuffer(body) &&
      body.length >= 8 &&
      body.subarray(0, 4).toString() === "PAR1" &&
      body.subarray(-4).toString() === "PAR1";
    if (!isParquet) {
      return res.status(400).json({ error: "body is not a parquet file (PAR1 magic missing)" });
    }
    const outPath = path.join(DATA_DIR, `${date}.parquet`);
    const tmpPath = `${outPath}.${process.pid}.${Date.now()}.upload.tmp`;
    // Async + tmp/rename: the old synchronous 50 MB writeFileSync blocked the
    // event loop, and a failed write could leave a truncated file at the
    // final path.
    fs.promises
      .writeFile(tmpPath, body)
      .then(() => {
        fs.renameSync(tmpPath, outPath);
        console.log(`[upload] ${date}.parquet written (${body.length} bytes)`);
        res.json({ ok: true, date, bytes: body.length });
      })
      .catch((err) => {
        try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
        console.error(`[upload] ${date} failed:`, err.message);
        res.status(500).json({ error: "Write failed" });
      });
  }
);

app.get("/api/rollover-status", (_req, res) => {
  res.json({
    in_progress: rolloverState.inProgress,
    started_at: rolloverState.startedAt,
    estimated_ms: rolloverState.estimatedMs,
  });
});

// Server-side switch for the outlier-correction algorithm. POSTed by the
// sidebar's "Outlier Correction Method" selector.
// ──────────────────────────────────────────────────────────────────────────
// Admin auth — server-side password check so the password never appears in
// client JS. Set ADMIN_PASSWORD env var on the host (Railway dashboard /
// Hostinger env panel / .env file). Token lives server-side with 15-min TTL.
// ──────────────────────────────────────────────────────────────────────────
const { randomBytes } = require("crypto");
const SESSION_TTL_MS = config.ADMIN_SESSION_TTL_MS;
const adminSessions  = new Map(); // token → expiresAt

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k) out[k.trim()] = v.join("=");
  }
  return out;
}

function pruneAdminSessions() {
  const now = Date.now();
  for (const [tok, exp] of adminSessions) if (exp < now) adminSessions.delete(tok);
}

function requireAdmin(req, res, next) {
  const cookies = parseCookies(req.headers.cookie);
  const token   = cookies.adminToken;
  pruneAdminSessions();
  const exp = token && adminSessions.get(token);
  if (exp && exp > Date.now()) return next();
  res.status(401).json({ ok: false, error: "Unauthorized" });
}

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { ok: false, error: "Too many login attempts — try again in 15 minutes" },
});

app.post("/api/admin/login", loginLimiter, express.json({ limit: "16kb" }), (req, res) => {
  const configured = process.env.ADMIN_PASSWORD;
  if (!configured) return res.status(503).json({ ok: false, error: "Admin not configured" });
  const supplied = req.body && typeof req.body.password === "string" ? req.body.password : "";
  const configuredBuf = Buffer.from(configured);
  const suppliedBuf   = Buffer.from(supplied);
  // Constant-length compare to prevent timing oracle — pad to same length first.
  const maxLen = Math.max(configuredBuf.length, suppliedBuf.length);
  const a = Buffer.alloc(maxLen, 0); configuredBuf.copy(a);
  const b = Buffer.alloc(maxLen, 0); suppliedBuf.copy(b);
  if (!timingSafeEqual(a, b) || configured.length !== supplied.length)
    return res.status(401).json({ ok: false, error: "Wrong password" });

  pruneAdminSessions();
  const token = randomBytes(32).toString("hex");
  adminSessions.set(token, Date.now() + SESSION_TTL_MS);
  const isSecure = process.env.NODE_ENV === "production";
  res.setHeader("Set-Cookie",
    `adminToken=${token}; HttpOnly; Max-Age=${config.ADMIN_SESSION_TTL_MS / 1000}; SameSite=Strict; Path=/${isSecure ? "; Secure" : ""}`);
  res.json({ ok: true, expiresIn: SESSION_TTL_MS });
});

app.get("/api/admin/check", (req, res) => {
  const cookies = parseCookies(req.headers.cookie);
  const token   = cookies.adminToken;
  pruneAdminSessions();
  const exp = token && adminSessions.get(token);
  if (exp && exp > Date.now()) return res.json({ ok: true });
  res.json({ ok: false });
});

app.post("/api/admin/logout", (req, res) => {
  const cookies = parseCookies(req.headers.cookie);
  if (cookies.adminToken) adminSessions.delete(cookies.adminToken);
  res.setHeader("Set-Cookie", "adminToken=; HttpOnly; Max-Age=0; SameSite=Strict; Path=/");
  res.json({ ok: true });
});

// ──────────────────────────────────────────────────────────────────────────
// Trip planner — A* over OSM road graph with live bus congestion weights
// ──────────────────────────────────────────────────────────────────────────
// requireAdmin matches the documented design (and the frontend, which hides
// the trip planner behind the admin UI) — without it, any anonymous client
// could run an A* search over up to ROUTER_MAX_SETTLED=600k nodes on the
// main thread per request.
app.get("/api/route", requireAdmin, (req, res) => {
  if (!router) return res.status(503).json({ error: "Router not ready yet — try again in a few seconds" });

  const parseLatLon = (s) => {
    if (!s) return null;
    const parts = s.split(",").map(Number);
    if (parts.length !== 2 || parts.some(isNaN)) return null;
    const [lat, lon] = parts;
    if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;
    return { lat, lon };
  };

  const from = parseLatLon(req.query.from);
  const to   = parseLatLon(req.query.to);
  if (!from || !to) return res.status(400).json({ error: "Pass ?from=lat,lon&to=lat,lon" });

  // Extract live bus positions as congestion signal — use trust-weighted speed
  const observations = [];
  for (const bus of feedCache.buses) {
    if (bus.lat != null && bus.lon != null)
      observations.push({ lat: bus.lat, lon: bus.lon, speed: bus.weighted_speed ?? bus.speed ?? 0 });
  }

  const result = router.findRoute(from.lat, from.lon, to.lat, to.lon, observations);
  console.log("[route]", JSON.stringify(result.error || result.properties));
  if (result.error) return res.status(404).json(result);
  res.json(result);
});

app.post("/api/correction-method", requireAdmin, express.json({ limit: "16kb" }), (req, res) => {
  const method = req.body && req.body.method;
  if (!CORRECTION_METHODS.includes(method)) {
    return res.status(400).json({
      error: `unknown method '${method}', expected one of ${CORRECTION_METHODS.join(", ")}`,
    });
  }
  activeCorrectionMethod = method;
  res.json({ ok: true, method });
});

app.get("/api/clusters", async (req, res) => {
  const metric = req.query.metric === "correlation" ? "correlation" : "euclidean";
  const k = Math.max(2, Math.min(10, parseInt(req.query.k, 10) || 6));
  const anchorMode = req.query.anchor === "pooled" ? "pooled" : "physical";
  // When `?date=YYYY-MM-DD` is set (and not today's), cluster features come
  // from that day's stored data via buildHistoricalHeatmap. Mirrors Python
  // compute_route_clusters(source, settings) where source can be a
  // historical DataFrame, not just today's accumulator.
  const date = req.query.date || null;
  if (date && date !== "today" && !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return res.status(400).json({ error: "date must be YYYY-MM-DD" });
  }
  // When `?hours=1`, also return the clustered hour-of-day order so the
  // heatmap's y-axis can mirror Python timeline.py:_cluster_hours.
  const wantHours = req.query.hours === "1";
  try {
    const routeRes = await computeRouteClusters({ metric, k, anchorMode, date });
    if (wantHours) {
      routeRes.hour_order = await computeHourOrder({ metric, anchorMode, date });
    }
    res.json(routeRes);
  } catch (err) {
    console.error("[api/clusters]", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// Replay today's JSONL (if any) into the in-memory accumulator before we
// start serving traffic. This makes the heatmap "warm" after a restart
// instead of starting from zero. Idempotent — recordSample's per-cell cap
// trims as it goes.
async function replayTodaysData() {
  const today = klDate(Date.now());
  let rowCount = 0;
  let skippedOtherSource = 0;
  // A day file can legitimately hold BOTH KL feeds when the auto-switch fired
  // mid-day (redeploys reset the process, so this is common). Replay accepts
  // any collectable KL source — measured zero bus_id and zero route-label
  // overlap between the two — otherwise every redeploy silently dropped the
  // earlier half of the day from sparklines, trails and the heatmap. Rows from
  // any OTHER source can only mean a mis-set DATA_DIR; those are still skipped.
  const collectableIds = new Set(feedSources.COLLECTABLE.map((s) => s.id));
  await loadDate(today, (row) => {
    if (row.lat == null || row.lon == null) return;
    if (row.feed_source && !collectableIds.has(row.feed_source)) {
      skippedOtherSource += 1;
      return;
    }
    recordSample(row.bus_id, row.route, row.time, {
      raw: row.speed,
      calc: row.calculated_speed,
      kalman: row.speed_kalman,
      trust: row.weighted_speed,
      corrected: row.speed_corrected,
    });
    // Restore positionHistory (map trail — last 20 points) and full-day
    // sparklineHistory from today's JSONL so both are warm on restart.
    const hist = positionHistory.get(row.bus_id) || [];
    hist.push({
      lat: row.lat,
      lon: row.lon,
      time: row.time,
      speed: row.speed,
      calculated_speed: row.calculated_speed,
      speed_kalman: row.speed_kalman,
      weighted_speed: row.weighted_speed,
    });
    while (hist.length > MAX_HISTORY) hist.shift();
    positionHistory.set(row.bus_id, hist);

    recordSparkline(row.bus_id, { time: row.time, speed: row.speed, calculated_speed: row.calculated_speed, speed_kalman: row.speed_kalman, weighted_speed: row.weighted_speed, speed_corrected: row.speed_corrected });
    rowCount += 1;
  });
  if (rowCount > 0 || skippedOtherSource > 0) {
    const skipNote = skippedOtherSource
      ? ` (skipped ${skippedOtherSource.toLocaleString()} rows from other feed sources)`
      : "";
    console.log(
      `[store] replayed ${rowCount.toLocaleString()} rows from ${today}.jsonl${skipNote}`
    );
  }
}

let router = null;
if (process.env.ENABLE_ROUTER === "true") {
  initRouter()
    .then(r => { router = r; console.log("[router] ready"); })
    .catch(err => console.error("[router] failed to init:", err));
} else {
  console.log("[router] disabled (set ENABLE_ROUTER=true to enable trip planner)");
}

// .catch BEFORE .finally: .finally passes rejections through, and an
// unhandled rejection on Node ≥15 kills the process — one bad row in
// today's JSONL would crash-loop every boot (same file replayed each time).
// The server must come up cold-cache instead.
// A non-primary collector starts with an empty GTFS_DIR, so fetch its static
// feed before use. No-op for the primary: gtfs_static/ is committed.
async function bootstrapSourceGtfs() {
  if (feedSources.isPrimary()) return;
  if (fs.existsSync(path.join(GTFS_DIR, "routes.txt"))) return;
  await feedSources.ensureStaticDir(FEED_SOURCE, GTFS_DIR);
  reloadGtfsStatic();
  console.log(`[gtfs] loaded ${FEED_SOURCE.id} bundle from ${GTFS_DIR}`);
}

// First thing, before any write: remove leftover temporary files and free
// disk space if the volume is short. Synchronous on purpose — nothing else is
// running yet, and on a full volume the process must make room before its
// first append rather than 30 s later.
try {
  bootCleanup(klDate(Date.now()));
} catch (err) {
  console.error("[startup] disk cleanup failed:", err.message);
}

bootstrapSourceGtfs()
  .catch((err) => console.error("[startup] static GTFS bootstrap failed:", err.message))
  .then(() => restorePersistedSource())
  .catch((err) => console.error("[startup] source restore failed (staying on pinned):", err.message))
  .then(() => replayTodaysData())
  .catch((err) => console.error("[startup] replay failed (starting cold):", err))
  .finally(() => {
    app.listen(PORT, () => {
      console.log(`[busjs] listening on http://localhost:${PORT}`);
      console.log(
        `[busjs] collecting ${FEED_SOURCE.id} (${FEED_SOURCE.label}, ${FEED_SOURCE.region})` +
          ` -> ${DATA_DIR}`
      );
    });
    // The sweep also decides whether to auto-switch between the two KL feeds.
    // It only stages the change; applyPendingSwitch() commits it on a tick edge.
    feedSources.startMonitor(stageSourceSwitch);
    // SEQUENCED, not parallel: when a pending JSONL exists, startupMaintenance
    // scans the full history and now installs its model into the cross-day
    // cache, so the getCrossDayModel() call afterwards is a no-op cache hit.
    // Running both concurrently doubled boot peak memory (two full-history
    // scans) and repeatedly OOM-killed the 512 MB production container.
    startupMaintenance()
      .catch((err) => console.error("[startup] maintenance failed:", err))
      .finally(() => {
        getCrossDayModel().catch((err) =>
          console.error("[startup] cross-day model build failed:", err)
        );
      });
  });

// Heartbeat timer — fires every minute so maybeRunDayRollover triggers at KL
// midnight even when no browser is actively polling /api/buses. The rollover
// itself is single-flight (rolloverInFlight guard) so concurrent ticks are safe.
setInterval(() => maybeRunDayRollover(Date.now()), 60_000).unref();

// Disk-budget check. Runs under the pipeline lock so it can never delete a
// file that rollover or maintenance is rewriting. Also runs once shortly after
// boot, since a restart is exactly when a nearly-full volume bites.
function runStorePrune() {
  withPipelineLock(() => pruneToBudget(klDate(Date.now()))).catch((err) =>
    console.error("[store] prune failed:", err.message)
  );
}
setTimeout(runStorePrune, 30_000).unref();
setInterval(runStorePrune, config.STORE_PRUNE_INTERVAL_MS).unref();

// Background data-collection poller — ensures GTFS-RT data is fetched and
// written to JSONL even when no browser client is actively polling /api/buses.
// Without this, the server collects data ONLY when a browser requests /api/buses,
// so overnight or between sessions the JSONL stays empty.
// Checks every 10 s against a 28 s cache window: when idle this fetches every
// ~30 s (matching the upstream GTFS-RT cadence); if a browser refreshed the
// cache <28 s ago the check skips silently, preventing double-writes.
// NOTE: the check interval MUST be shorter than the cache window — a check
// interval >= window means the cache is never stale on the next tick and the
// effective cadence silently doubles (this exact bug halved 2026 data density;
// per-bus median inter-row delta was 60 s instead of 30 s).
setInterval(() => fetchFeed(28_000).catch(() => {}), 10_000).unref();

async function startupMaintenance() {
  await withPipelineLock(() => startupMaintenanceLocked());
}

async function startupMaintenanceLocked() {
  const today = klDate(Date.now());
  const pending = listDates().filter(
    (d) => d.source === "jsonl" && d.date !== today
  );
  if (pending.length === 0) return;
  console.log(
    `[startup] ${pending.length} unprocessed JSONL(s) — running maintenance…`
  );

  // Build cross-day model + unknown accumulator in a single scan pass,
  // same as the API endpoint. All required modules are already imported
  // at the top of this file. Model consumption is capped to the most
  // recent CROSS_DAY_MODEL_MAX_DAYS dates (memory bound); the unknown
  // accumulator sees every PAST date — today is skipped entirely (Python
  // parity, and a partial day permanently truncates the unknown
  // accumulator's per-(bus, date) counts).
  const dates = listDates().filter((d) => d.date !== today);
  const modelDates = new Set(
    dates.slice(0, config.CROSS_DAY_MODEL_MAX_DAYS).map((d) => d.date)
  );
  const crossDayCtx = buildCrossDayModelFromRow();
  const unknownCtx = unknownAccumulatorFromRow();
  let modelDaysUsed = 0;
  for (const d of dates) {
    // Whole days, newest first, until the row budget is spent — the model's
    // memory tracks rows held (see CROSS_DAY_MODEL_MAX_ROWS in config.js).
    const inModel =
      modelDates.has(d.date) &&
      crossDayCtx.rowsSeenRef() < config.CROSS_DAY_MODEL_MAX_ROWS;
    if (inModel) modelDaysUsed += 1;
    await loadDate(d.date, (row) => {
      if (inModel) crossDayCtx.consume(row);
      unknownCtx.consume(row, d.date);
    });
  }
  const model = finalizeCrossDayModel(crossDayCtx, modelDaysUsed);
  // Install into the cross-day cache so boot doesn't need a second
  // full-history scan via getCrossDayModel (the two used to run
  // CONCURRENTLY at boot whenever a pending JSONL existed — double the
  // peak memory, which is what kept killing the 512 MB production
  // container before 2026-06-10 could ever convert).
  setCrossDayModel(model);
  await closeUnknownAccumulator(unknownCtx);
  const promotionResult = await promoteLearnedShapes();
  if (promotionResult.promoted > 0) reloadGtfsStatic();

  for (const d of pending) {
    try {
      const aug = await augmentJsonlFile(
        d.date,
        model,
        snapper,
        gtfs.shapesByRoute,
        buildInferredByBus()
      );
      const conv = await convertDayToParquet(d.date);
      if (conv) {
        const action = aug.skipped ? "converted" : "augmented + converted";
        console.log(
          `[startup] ${d.date}: ${action} (${conv.rows} rows, ${Math.round(conv.size_bytes / 1024)} KB)`
        );
      }
    } catch (err) {
      console.error(`[startup] ${d.date} failed:`, err);
    }
  }
  console.log("[startup] maintenance complete");
}

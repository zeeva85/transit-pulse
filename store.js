// JSON Lines persistence for accumulator data.
//
// Each tick's bus rows are appended to `data/<KL_DATE>.jsonl` — one JSON
// object per line. Format intentionally matches one row of the Python parquet
// day_history so a future tool can convert between them.
//
// Storage budget: ~300 buses × 30 s cadence × 16 active hours/day ×
// ~250 bytes/line ≈ 14 MB/day. Well under any Hostinger Premium disk quota.
//
// JSONL chosen over parquet because:
//   - parse-on-write is trivial (`fs.appendFile`)
//   - no JS parquet library needed
//   - human-inspectable (`tail -f data/2026-05-12.jsonl`)
//   - tolerates partial last-line damage cleanly

const fs = require("fs");
const path = require("path");
const readline = require("readline");
const config = require("./config");
const { STORE_STREAM_IDLE_CLOSE_MS, FEED_SOURCES } = config;

// Index 0 of the pool is the preferred/original source (rapid-bus-kl). Used to
// backfill `feed_source` on rows written before that column existed.
const DEFAULT_FEED_SOURCE = FEED_SOURCES[0].id;

// Where this process writes its day files. Overridable so a second instance can
// collect a different feed into a separate directory. Node module state is
// per-process and every history scanner reads one directory, so one source per
// process gives complete isolation for free — two agencies can never meet.
const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(__dirname, "data");
// Read-only source of historical parquet files written by the Python app.
// Configurable so the JS app can run alongside or independently.
const HISTORY_DIR = process.env.HISTORY_DIR
  ? path.resolve(process.env.HISTORY_DIR)
  : path.join(__dirname, "..", "history");

// hyparquet is ESM-only — load it lazily through dynamic import so the rest
// of this CommonJS module stays simple.
let _hyparquet = null;
async function getHyparquet() {
  if (!_hyparquet) _hyparquet = await import("hyparquet");
  return _hyparquet;
}
const KL_TZ = "Asia/Kuala_Lumpur";
const KL_DATE_FMT = new Intl.DateTimeFormat("en-CA", {
  timeZone: KL_TZ,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

function klDate(tMs) {
  return KL_DATE_FMT.format(new Date(tMs)); // "2026-05-12"
}

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
}
ensureDataDir();

function fileFor(klDateStr) {
  return path.join(DATA_DIR, `${klDateStr}.jsonl`);
}

// Buffered writer to avoid open(2)+close(2) per tick. Each unique date has
// its own append-only stream that we keep open until day rollover or process
// exit. Buffer is flushed when it reaches BUFFER_LINES or when the date
// rolls.
const writers = new Map(); // klDateStr -> { stream, lastUsedMs } // explicit flush every 2 s

// A failed append (ENOSPC on a full volume, EIO, …) must never take the
// process down: a stream 'error' with no listener is an uncaught exception,
// and dying on the first write of every boot is what turned "disk is full"
// into a crash loop that could not clean up after itself. The rows of that
// tick are lost; the stream is dropped so the next tick opens a fresh one and
// collection resumes as soon as there is room again.
const writeErrors = { count: 0, last_ms: null, last_code: null };
let lastWriteErrorLogMs = 0;
function noteWriteError(err) {
  writeErrors.count += 1;
  writeErrors.last_ms = Date.now();
  writeErrors.last_code = (err && err.code) || "UNKNOWN";
  if (Date.now() - lastWriteErrorLogMs > 60_000) {
    lastWriteErrorLogMs = Date.now();
    console.error(
      `[store] write failed (${writeErrors.last_code}): ${err && err.message}. ` +
        `Rows are being dropped until this clears (${writeErrors.count} failed write(s) so far).`
    );
  }
}

function getStream(klDateStr) {
  let w = writers.get(klDateStr);
  if (!w) {
    const stream = fs.createWriteStream(fileFor(klDateStr), { flags: "a" });
    stream.on("error", (err) => {
      const cur = writers.get(klDateStr);
      if (cur && cur.stream === stream) writers.delete(klDateStr);
      noteWriteError(err);
    });
    w = { stream, lastUsedMs: Date.now() };
    writers.set(klDateStr, w);
  } else {
    w.lastUsedMs = Date.now();
  }
  return w.stream;
}

function closeIdleStreams(idleMs = STORE_STREAM_IDLE_CLOSE_MS) {
  const now = Date.now();
  for (const [date, w] of writers) {
    if (now - w.lastUsedMs > idleMs) {
      w.stream.end();
      writers.delete(date);
    }
  }
}
setInterval(closeIdleStreams, 30_000).unref();

// Close (and forget) the append stream for one date. Called by the rollover
// pipeline before augmenting/converting yesterday's file so no open fd can
// write through to the unlinked inode mid-pipeline.
function closeWriter(klDateStr) {
  const w = writers.get(klDateStr);
  if (!w) return;
  w.stream.end();
  writers.delete(klDateStr);
}

// One row per (bus, tick). Field names match the Python parquet schema
// (busapp/pipeline.py:131-145) byte-for-byte so the JSONL and parquet are
// interchangeable persistence formats. Only the `time` field differs in VALUE
// representation — Python writes a pandas datetime; JS writes an epoch-ms
// integer — but the column name matches. Pass values come from the live
// pipeline; `speeds.*` keys are internal mode short-names (raw / corrected /
// calc / kalman / trust) that map to schema column names via:
//
//   speeds.raw       → "speed"            (Python: `speed`, raw GTFS value)
//   speeds.corrected → "speed_corrected"  (Python: `speed_corrected`)
//   speeds.calc      → "calculated_speed" (Python: `calculated_speed`)
//   speeds.kalman    → "speed_kalman"     (Python: `speed_kalman`)
//   speeds.trust     → "weighted_speed"   (Python: `weighted_speed`)
//
// Older JSONL files (pre-rename) used `speed_raw / speed_calc / speed_trust /
// t` — `normalizeRow` below upgrades them transparently on read.
function appendTick(
  busId,
  route,
  tMs,
  lat,
  lon,
  speeds,
  trustScore = null,
  weather = null,
  feedSource = null
) {
  // Route by the CURRENT KL date, not the row's vehicle timestamp (Python
  // parity: busapp persists every row to history/<date.today()>.parquet).
  // In the first ticks after midnight, stale buses still carry pre-midnight
  // GPS timestamps — routing those by klDate(tMs) wrote to yesterday's file
  // concurrently with the rollover pipeline rewriting/converting/deleting it
  // (writes through the old fd landed on the unlinked inode and vanished, or
  // recreated a stray <yesterday>.jsonl that shadowed the parquet).
  const date = klDate(Date.now());
  const row = {
    bus_id: busId,
    route: route || "Unknown",
    time: tMs,
    lat,
    lon,
    speed: speeds.raw,
    speed_corrected: speeds.corrected,
    calculated_speed: speeds.calc,
    speed_kalman: speeds.kalman,
    weighted_speed: speeds.trust,
    trust_score: trustScore,
    weather_temp:   weather ? weather.temp   : null,
    weather_precip: weather ? weather.precip : null,
    weather_wind:   weather ? weather.wind   : null,
    weather_code:   weather ? weather.code   : null,
    // Which upstream this row came from. Legacy rows are backfilled to
    // rapid-bus-kl by normalizeRow, which is correct — everything written
    // before this column existed came from that feed.
    feed_source: feedSource || null,
  };
  getStream(date).write(JSON.stringify(row) + "\n");
}

// Graceful-shutdown flush: end every open append stream so queued writes
// drain to disk before the process exits. Without this, every Railway
// redeploy silently dropped whatever rows sat in the stream buffers.
// (The old flushAll-every-2s mechanism wrote an empty string, which flushes
// nothing — fs.WriteStream has no time-based coalescing buffer; it was dead
// code giving false durability confidence.)
let shuttingDown = false;
function closeAllWriters() {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const [date, w] of writers) {
    try { w.stream.end(); } catch { /* ignore */ }
    writers.delete(date);
  }
}
process.on("SIGTERM", () => { closeAllWriters(); process.exit(0); });
process.on("SIGINT", () => { closeAllWriters(); process.exit(0); });

// Normalize a JSONL row in-place so legacy files (written before the
// Python-schema rename) load alongside new ones. Only the four renamed
// fields need translating; everything else (bus_id / route / lat / lon /
// speed_kalman / speed_corrected / trust_score / adj_* / snap_*) was
// already named to match Python.
//
// Legacy → current:
//   t              → time
//   speed_raw      → speed
//   speed_calc     → calculated_speed
//   speed_trust    → weighted_speed
//
// Idempotent: a row already in the new schema passes through untouched.
function normalizeRow(row) {
  if (row.time == null && row.t != null) row.time = row.t;
  if (row.speed == null && row.speed_raw != null) row.speed = row.speed_raw;
  if (row.calculated_speed == null && row.speed_calc != null) {
    row.calculated_speed = row.speed_calc;
  }
  if (row.weighted_speed == null && row.speed_trust != null) {
    row.weighted_speed = row.speed_trust;
  }
  // Factually correct, not a guess: everything predating this column came from
  // rapid-bus-kl. Keeps consumers free of null checks.
  if (row.feed_source == null) row.feed_source = DEFAULT_FEED_SOURCE;
  return row;
}

// Stream a JSONL file row by row through a callback. Tolerates partial last
// lines (interrupted writes). Every row passes through `normalizeRow` so
// downstream code only ever sees the current schema.
async function loadJsonlFile(file, onRow) {
  if (!fs.existsSync(file)) return 0;
  return await new Promise((resolve, reject) => {
    let count = 0;
    let settled = false;
    const stream = fs.createReadStream(file, { encoding: "utf8" });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    rl.on("line", (line) => {
      if (settled || !line) return;
      let row;
      try {
        row = normalizeRow(JSON.parse(line));
      } catch {
        return; /* partial line or invalid JSON — skip silently */
      }
      try {
        onRow(row);
      } catch (err) {
        // onRow threw — reject the promise so callers see a real error
        // rather than a silent dropped row. Distinct from parse failures above.
        settled = true;
        rl.close();
        reject(err);
        return;
      }
      count += 1;
    });
    rl.on("close", () => { if (!settled) resolve(count); });
    rl.on("error", (err) => { settled = true; reject(err); });
  });
}

// Load a Python parquet file (history/<date>.parquet schema). Since the
// schema rename, JS field names match Python 1:1 — only `time` requires unit
// conversion (Python datetime → JS epoch ms). `adj_lat / adj_lon` substitute
// for `lat / lon` per Pass-16 cleanup when present. hyparquet returns rows as
// plain objects with native Date for `time` and nullable numbers for missing
// values, which maps cleanly.
// Rows materialized per slice when reading a parquet. Reading a whole day at
// once held ~100-200 MB of row objects transiently PER FILE — measured 500+
// MB peak RSS during the cross-day scan, which is what OOM-killed the 512 MB
// production container at boot/maintenance. 25k rows ≈ tens of MB transient.
const PARQUET_READ_SLICE = 25_000;

async function loadParquetFile(file, onRow) {
  if (!fs.existsSync(file)) return null;
  const { parquetReadObjects, asyncBufferFromFile, parquetMetadataAsync } = await getHyparquet();
  // asyncBufferFromFile does ranged async reads from an fd — replaces the
  // old readFileSync + full ArrayBuffer copy, which held 2× the file size in
  // memory and blocked the event loop for the whole read. Matters most at
  // midnight rollover / maintenance, when every stored day is loaded
  // back-to-back on the production container.
  let ab;
  try {
    ab = await asyncBufferFromFile(file);
  } catch (err) {
    console.warn(`[store] cannot read ${file}: ${err.message}`);
    return null;
  }

  // Ask only for the columns we need — hyparquet honors this and skips the
  // rest, which cuts memory + decode time roughly in half on a typical day.
  // `speed_corrected` and `trust_score` ARE present in Python parquets
  // (busapp/pipeline.py writes them every flush); fetch them so historical
  // replays in the heatmap "Corrected" mode show Python's actual values
  // rather than silently falling back to raw.
  const wantedColumns = [
    "bus_id",
    "route",
    "time",
    "lat",
    "lon",
    "adj_lat",
    "adj_lon",
    "snap_shape_id",
    "snap_cumdist",
    "speed",
    "speed_corrected",
    "calculated_speed",
    "speed_kalman",
    "weighted_speed",
    "trust_score",
  ];

  let count = 0;
  let ranges;
  try {
    const meta = await parquetMetadataAsync(ab);
    // Read ranges aligned to ROW-GROUP boundaries: parquet decodes whole row
    // groups, so an unaligned slice re-decodes the same group once per
    // overlapping slice (Python-written files are a single 40k+ row group —
    // fixed-size slices made those reads slower, not lighter). Aligned
    // ranges decode every group exactly once while keeping the per-call
    // object materialization bounded near PARQUET_READ_SLICE rows.
    ranges = [];
    let rangeStart = 0;
    let acc = 0;
    let pos = 0;
    for (const g of meta.row_groups) {
      const n = Number(g.num_rows);
      acc += n;
      pos += n;
      if (acc >= PARQUET_READ_SLICE) {
        ranges.push([rangeStart, pos]);
        rangeStart = pos;
        acc = 0;
      }
    }
    if (pos > rangeStart) ranges.push([rangeStart, pos]);
  } catch (err) {
    console.warn(`[store] corrupt parquet ${file}: ${err.message} — skipping`);
    return null;
  }
  for (const [rangeStartRow, rangeEndRow] of ranges) {
  let rows;
  try {
    rows = await parquetReadObjects({
      file: ab,
      columns: wantedColumns,
      rowStart: rangeStartRow,
      rowEnd: rangeEndRow,
    });
  } catch (err) {
    console.warn(`[store] corrupt parquet ${file}: ${err.message} — skipping`);
    return null;
  }
  for (const r of rows) {
    if (r.bus_id == null) continue;
    // Emit BOTH representations — raw lat/lon AND adj_lat/adj_lon — instead
    // of merging adj into lat/lon. Merging meant the cross-day model and the
    // unknown-route accumulator consumed model-substituted positions as raw
    // evidence (a self-reinforcing feedback loop; Python builds from raw),
    // and buildHistoricalBuses' adj-preference branch could never fire for
    // parquet rows. Rows are kept when EITHER pair is finite — e.g.
    // 2026-01-27's 12k reconstructed rows have NaN raw but valid adj.
    const rawLat = r.lat != null && Number.isFinite(r.lat) ? r.lat : null;
    const rawLon = r.lon != null && Number.isFinite(r.lon) ? r.lon : null;
    const adjLat = r.adj_lat != null && Number.isFinite(r.adj_lat) ? r.adj_lat : null;
    const adjLon = r.adj_lon != null && Number.isFinite(r.adj_lon) ? r.adj_lon : null;
    const hasRaw = rawLat != null && rawLon != null;
    const hasAdj = adjLat != null && adjLon != null;
    if (!hasRaw && !hasAdj) continue;
    const tMs = r.time instanceof Date ? r.time.getTime() : Number(r.time);
    onRow({
      bus_id: r.bus_id,
      route: r.route || "Unknown",
      time: tMs,
      lat: rawLat,
      lon: rawLon,
      adj_lat: adjLat,
      adj_lon: adjLon,
      speed: r.speed,
      // Python parquets DO carry speed_corrected (cross-bus per-tick outlier
      // correction, computed in the live pipeline). Use it directly. Fall
      // back to raw only when the column is genuinely absent (very old
      // parquets predating the corrected column).
      speed_corrected: r.speed_corrected != null ? r.speed_corrected : r.speed,
      calculated_speed: r.calculated_speed,
      speed_kalman: r.speed_kalman,
      weighted_speed: r.weighted_speed,
      trust_score: r.trust_score != null ? r.trust_score : null,
      snap_shape_id: r.snap_shape_id ?? null,
      snap_cumdist: r.snap_cumdist != null ? Number(r.snap_cumdist) : null,
    });
    count += 1;
  }
  } // end slice loop
  return count;
}

// Load a date from whichever source has it. Priority:
//   1. busjs/data/<date>.parquet  — converted from JSONL (most compact)
//   2. busjs/data/<date>.jsonl    — live or in-progress
//   3. ../history/<date>.parquet  — Python-generated historical data
async function loadDate(klDateStr, onRow) {
  // Chokepoint guard: the date string reaches path.join below, and several
  // unauthenticated endpoints pass it straight from a query param — without
  // this check a request like ?date=../../../../etc/x traverses outside the
  // data dirs (existence probing / arbitrary .parquet/.jsonl reads).
  if (!/^\d{4}-\d{2}-\d{2}$/.test(klDateStr)) return 0;
  const localParquet = path.join(DATA_DIR, `${klDateStr}.parquet`);
  if (fs.existsSync(localParquet)) {
    const n = await loadParquetFile(localParquet, onRow);
    if (n !== null) return n;  // null = corrupt — fall through to JSONL
    console.warn(`[store] ${klDateStr}.parquet is corrupt, falling back to JSONL`);
  }
  const jsonl = fileFor(klDateStr);
  if (fs.existsSync(jsonl)) return await loadJsonlFile(jsonl, onRow);
  const parquet = path.join(HISTORY_DIR, `${klDateStr}.parquet`);
  if (fs.existsSync(parquet)) {
    const n = await loadParquetFile(parquet, onRow);
    if (n !== null) return n;
  }
  return 0;
}

// List dates with stored data, newest first. Priority per date:
//   1. busjs/data/<date>.parquet  — converted (local_parquet)
//   2. busjs/data/<date>.jsonl    — in-progress / not yet converted (jsonl)
//   3. ../history/<date>.parquet  — Python-generated (parquet)
function listDates() {
  ensureDataDir();
  const byDate = new Map();
  const jsonlRe = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;
  const parquetRe = /^(\d{4}-\d{2}-\d{2})\.parquet$/;

  // Local parquets take highest priority.
  for (const name of fs.readdirSync(DATA_DIR)) {
    const m = name.match(parquetRe);
    if (!m) continue;
    const f = path.join(DATA_DIR, name);
    const st = fs.statSync(f);
    byDate.set(m[1], {
      date: m[1],
      source: "local_parquet",
      size_bytes: st.size,
      mtime_ms: st.mtimeMs,
    });
  }
  // JSOLs win over Python parquets but yield to local parquets.
  for (const name of fs.readdirSync(DATA_DIR)) {
    const m = name.match(jsonlRe);
    if (!m) continue;
    if (byDate.has(m[1])) continue; // local parquet wins
    const f = path.join(DATA_DIR, name);
    const st = fs.statSync(f);
    byDate.set(m[1], {
      date: m[1],
      source: "jsonl",
      size_bytes: st.size,
      mtime_ms: st.mtimeMs,
    });
  }
  // Python history parquets as fallback.
  if (fs.existsSync(HISTORY_DIR)) {
    for (const name of fs.readdirSync(HISTORY_DIR)) {
      const m = name.match(parquetRe);
      if (!m) continue;
      if (byDate.has(m[1])) continue;
      const f = path.join(HISTORY_DIR, name);
      const st = fs.statSync(f);
      byDate.set(m[1], {
        date: m[1],
        source: "parquet",
        size_bytes: st.size,
        mtime_ms: st.mtimeMs,
      });
    }
  }
  return [...byDate.values()].sort((a, b) => (a.date < b.date ? 1 : -1));
}

// ── Disk budget ─────────────────────────────────────────────────────────────
// The production volume is small and fails outright once it fills, which used
// to be handled by wiping it by hand (losing every stored day). This keeps the
// directory under a byte budget by deleting the OLDEST past-day parquets, and
// only those: today's JSONL, unconverted past JSOLs (the pipeline still owes
// them a conversion) and every non-day file are never touched.
const STORE_MAX_BYTES = process.env.STORE_MAX_MB != null && process.env.STORE_MAX_MB !== ""
  ? Number(process.env.STORE_MAX_MB) * 1024 * 1024
  : config.STORE_MAX_BYTES;
let lastPrune = { at: null, deleted: [], dir_bytes: null, free_bytes: null, reserve_bytes: null };

function dataDirBytes() {
  let total = 0;
  for (const name of fs.readdirSync(DATA_DIR)) {
    try {
      const st = fs.statSync(path.join(DATA_DIR, name));
      if (st.isFile()) total += st.size;
    } catch { /* raced with a rename/unlink — ignore */ }
  }
  return total;
}

// Real free space on the filesystem that holds DATA_DIR, or null when the
// platform cannot report it. Asking the disk beats guessing its size: the
// 400 MB byte budget alone assumed 100 MB of headroom was enough, and the
// midnight conversion needs more than that.
function freeDiskBytes() {
  try {
    if (typeof fs.statfsSync !== "function") return null;
    const s = fs.statfsSync(DATA_DIR);
    return Number(s.bavail) * Number(s.bsize);
  } catch {
    return null;
  }
}

// Free space the next day conversion needs. Augmentation writes a full
// rewritten copy of the day's JSONL beside the original before swapping them,
// so the room required scales with the largest JSONL present (today's, which
// is converted at midnight, or a past day still waiting for conversion).
function conversionReserveBytes() {
  let largest = 0;
  for (const name of fs.readdirSync(DATA_DIR)) {
    if (!/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)) continue;
    try {
      largest = Math.max(largest, fs.statSync(path.join(DATA_DIR, name)).size);
    } catch { /* raced with a rename/unlink — ignore */ }
  }
  return Math.ceil(largest * config.STORE_CONVERT_RESERVE_FACTOR) + config.STORE_FREE_MARGIN_BYTES;
}

// Returns { dir_bytes, deleted: [dates] }. Safe to call often: two readdirs and
// one statfs when nothing needs deleting. Callers hold the pipeline lock so a
// prune can never race a rollover or maintenance rewrite of the same files.
//
// Two conditions, either one triggers deletion of the oldest past days:
//   1. the directory is over the byte budget (STORE_MAX_BYTES), or
//   2. the disk has less free space than the next conversion needs.
function pruneToBudget(todayKl) {
  ensureDataDir();
  let total = dataDirBytes();
  const deleted = [];
  const enabled = STORE_MAX_BYTES > 0;
  const free = freeDiskBytes();
  const reserve = conversionReserveBytes();
  // Bytes that must be freed to restore the reserve. Without statfs, fall back
  // to treating the byte budget as the size of the disk.
  const needFree = !enabled
    ? 0
    : free != null
      ? Math.max(0, reserve - free)
      : Math.max(0, total + reserve - STORE_MAX_BYTES);
  let freed = 0;
  const satisfied = () => total <= STORE_MAX_BYTES && freed >= needFree;
  if (!enabled || satisfied()) {
    lastPrune = {
      at: lastPrune.at,
      deleted: lastPrune.deleted,
      dir_bytes: total,
      free_bytes: free,
      reserve_bytes: reserve,
    };
    return { dir_bytes: total, deleted };
  }

  const parquetRe = /^(\d{4}-\d{2}-\d{2})\.parquet$/;
  const days = fs
    .readdirSync(DATA_DIR)
    .map((name) => (name.match(parquetRe) || [])[1])
    .filter((d) => d && d !== todayKl)
    .sort(); // oldest first
  // Days that exist on disk in any form — the floor counts all of them, so a
  // nearly-empty store is never emptied further.
  let storedDays = listDates().filter((d) => d.source !== "parquet").length;

  for (const date of days) {
    if (satisfied()) break;
    if (storedDays <= config.STORE_MIN_DAYS_KEPT) break;
    for (const name of [`${date}.parquet`, `weather-${date}.json`]) {
      const f = path.join(DATA_DIR, name);
      try {
        const { size } = fs.statSync(f);
        fs.unlinkSync(f);
        total -= size;
        freed += size;
      } catch { /* weather cache may not exist */ }
    }
    deleted.push(date);
    storedDays -= 1;
  }

  const mb = (n) => (n / 1048576).toFixed(0);
  const freeNow = freeDiskBytes();
  const state =
    `directory ${mb(total)} MB (budget ${mb(STORE_MAX_BYTES)} MB)` +
    (freeNow != null ? `, ${mb(freeNow)} MB free on disk` : "") +
    `, ${mb(reserve)} MB needed free for the next conversion`;
  if (deleted.length) {
    console.warn(`[store] freed disk space — deleted oldest day(s) ${deleted.join(", ")}; ${state}`);
  }
  if (!satisfied()) {
    console.warn(`[store] disk is short but nothing more is safe to delete; ${state}`);
  }
  lastPrune = { at: Date.now(), deleted, dir_bytes: total, free_bytes: freeNow, reserve_bytes: reserve };
  return { dir_bytes: total, deleted };
}

// Runs once at process start, synchronously, BEFORE anything is written.
//
// A conversion that dies part-way (out of disk, out of memory, a redeploy)
// leaves its temporary file behind. Those files are named per process, so
// nothing ever reused or removed them, and the prune above only knows how to
// delete finished day files. On a small volume a few leftovers fill the disk
// for good. No pipeline is running yet at this point, so every *.tmp in the
// data directory is by definition an orphan.
//
// The prune then runs here rather than 30 s later behind the pipeline lock:
// on a full volume the process used to die before that timer ever fired.
function bootCleanup(todayKl) {
  ensureDataDir();
  let removed = 0;
  let bytes = 0;
  for (const name of fs.readdirSync(DATA_DIR)) {
    if (!name.endsWith(".tmp")) continue;
    const f = path.join(DATA_DIR, name);
    try {
      const st = fs.statSync(f);
      if (!st.isFile()) continue;
      fs.unlinkSync(f);
      removed += 1;
      bytes += st.size;
    } catch { /* already gone */ }
  }
  if (removed) {
    console.warn(
      `[store] startup: removed ${removed} leftover temporary file(s), ${(bytes / 1048576).toFixed(0)} MB`
    );
  }
  return { removed_tmp: removed, removed_tmp_bytes: bytes, ...pruneToBudget(todayKl) };
}

// Used by /api/health.
function storeStats() {
  const dates = listDates();
  let totalBytes = 0;
  let jsonlDays = 0;
  let parquetDays = 0;
  for (const d of dates) {
    totalBytes += d.size_bytes;
    if (d.source === "jsonl") jsonlDays += 1;
    else parquetDays += 1;
  }
  return {
    open_writers: writers.size,
    days_stored: dates.length,
    jsonl_days: jsonlDays,
    parquet_days: parquetDays,
    bytes_stored: totalBytes,
    newest_date: dates[0] ? dates[0].date : null,
    // Disk budget: whole-directory size, the limit, and what the last prune
    // removed — so a deletion is visible instead of a silent gap.
    dir_bytes: lastPrune.dir_bytes,
    max_bytes: STORE_MAX_BYTES > 0 ? STORE_MAX_BYTES : null,
    free_bytes: lastPrune.free_bytes,
    reserve_bytes: lastPrune.reserve_bytes,
    last_prune_ms: lastPrune.at,
    last_pruned_dates: lastPrune.deleted,
    // Failed appends (disk full etc.). Non-zero means rows were dropped.
    write_error_count: writeErrors.count,
    last_write_error_ms: writeErrors.last_ms,
    last_write_error_code: writeErrors.last_code,
    // history_dir (an absolute server filesystem path) was removed from this
    // payload — /api/health is unauthenticated and the path aided traversal
    // crafting + deployment fingerprinting.
  };
}

module.exports = {
  DATA_DIR,
  appendTick,
  closeWriter,
  loadDate,
  listDates,
  pruneToBudget,
  bootCleanup,
  storeStats,
  klDate,
  normalizeRow,
};

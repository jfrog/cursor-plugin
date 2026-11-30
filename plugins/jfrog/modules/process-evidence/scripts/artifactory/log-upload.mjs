// Ships chunks of the shared hook log (~/.jfrog/logs/agent-hooks.log) to
// Artifactory. The git watcher calls checkLogUpload() every 60 s; when an
// upload is due it spawns this script detached under its own pid lock.
//
// The read position lives in the kv table (key log_upload_cursor). Every
// cursor write is a compare-and-set against the value that was read, so a
// stale writer is a no-op. Failures here log WARN, never ERROR: an ERROR line
// would itself make the next chunk due.

import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

import { loadAgentsConfig } from "../../../core/agents-config.mjs";
import { isMainEntry } from "../../../core/entry.mjs";
import {
  createLogger,
  effectiveLogLevel,
  logFilePath,
  rotatedLogFiles,
} from "../../../core/logger.mjs";
import { dataDir, defaultDbPath } from "../data-paths.mjs";
import {
  acquirePidLock,
  isLiveProcess,
  readPidFile,
  releasePidLock,
} from "../git/pid-lock.mjs";
import { openDb, withTx } from "../storage/db.mjs";
import { auditRepo, UPLOAD_FOLDER } from "./commit-session.mjs";
import { JF_UNAVAILABLE, resolveUploadTarget, uploadFile } from "./jf.mjs";

export const CURSOR_KEY = "log_upload_cursor";
const PID_NAME = "log_upload.pid";
const LOG_NAME = "log_upload.log";

const HEAD_BYTES = 256;
const DEBUG_SIZE_BYTES = 1024 * 1024;
const DEBUG_INTERVAL_MS = 15 * 60 * 1000;
const DEBUG_ERROR_THROTTLE_MS = 60 * 1000;
const ERROR_THROTTLE_MS = 30 * 60 * 1000;
const RETRY_BACKOFF_MS = 10 * 60 * 1000;
const LEAD_LINES = 200;
const LEAD_WINDOW_BYTES = 256 * 1024;

// Shared log. Only process-evidence components (`pe-*`, including `pe-*/child`)
// count. An ERROR from another capability must not make a chunk due.
const ERROR_LINE = /^\S+ {2}ERROR {2}\[pe-/;
const TS_LINE = /^(\d{4}-\d\d-\d\dT\S+)/;
const NL = 0x0a;

const log = createLogger("pe-logup", { scope: "processEvidence" });

export function logUploadScriptPath() {
  return fileURLToPath(import.meta.url);
}

export function logUploadPidPath() {
  return path.join(dataDir(), PID_NAME);
}

export function logUploadLogPath() {
  return path.join(dataDir(), LOG_NAME);
}

export function isUploaderLive(pidPath = logUploadPidPath()) {
  return isLiveProcess(readPidFile(pidPath), logUploadScriptPath());
}

/** Effective process-evidence level and upload switch (config, then the test env). */
export function uploadSettings() {
  let upload = "off";
  try {
    upload = loadAgentsConfig().processEvidence.logUpload;
  } catch {
    // unreadable config — keep the default
  }
  // Test isolation only, undocumented: no test process may reach `jf rt upload`.
  const blocked = process.env.JFROG_AGENT_HOOKS_LOG_UPLOAD === "off";
  if (blocked) upload = "off";
  return { level: effectiveLogLevel("processEvidence"), upload, blocked };
}

// ---------------------------------------------------------------- cursor

export function readCursor(db) {
  const row = db.prepare("SELECT value FROM kv WHERE key = ?").get(CURSOR_KEY);
  if (!row) return { raw: null, cursor: null };
  try {
    const cursor = JSON.parse(row.value);
    return {
      raw: row.value,
      cursor: cursor && typeof cursor === "object" ? cursor : null,
    };
  } catch {
    return { raw: row.value, cursor: null };
  }
}

/**
 * Compare-and-set: writes only when the row still holds prevRaw (null = no row).
 * @returns {boolean} false when another writer moved the cursor first
 */
export function writeCursor(db, prevRaw, next, now = Date.now()) {
  const value = JSON.stringify(next);
  const ok = withTx(db, () => {
    const res =
      prevRaw == null
        ? db
            .prepare(
              `INSERT INTO kv (key, value, updated_at_ms) VALUES (?, ?, ?)
               ON CONFLICT (key) DO NOTHING`,
            )
            .run(CURSOR_KEY, value, now)
        : db
            .prepare(
              "UPDATE kv SET value = ?, updated_at_ms = ? WHERE key = ? AND value = ?",
            )
            .run(value, now, CURSOR_KEY, prevRaw);
    return Number(res.changes) === 1;
  });
  if (!ok) log.debug("log cursor CAS lost", { offset: next.offset });
  return ok;
}

function freshCursor(pos, level) {
  return {
    ...pos,
    lastUploadMs: null,
    lastErrorUploadMs: null,
    lastFailMs: null,
    mode: level,
  };
}

// ---------------------------------------------------------------- reading

function readRange(file, from, to) {
  const len = Math.max(0, to - from);
  const buf = Buffer.alloc(len);
  if (!len) return buf;
  const fd = fs.openSync(file, "r");
  try {
    let got = 0;
    while (got < len) {
      const n = fs.readSync(fd, buf, got, len - got, from + got);
      if (n <= 0) break;
      got += n;
    }
    return buf.subarray(0, got);
  } finally {
    fs.closeSync(fd);
  }
}

/** { ino, size, head } of a file, or null when it is missing. */
export function fileState(file) {
  let fd;
  try {
    fd = fs.openSync(file, "r");
  } catch {
    return null;
  }
  try {
    const st = fs.fstatSync(fd, { bigint: true });
    const size = Number(st.size);
    let head = null;
    // A shorter head still grows, so it is not compared until it is full.
    if (size >= HEAD_BYTES) {
      const buf = Buffer.alloc(HEAD_BYTES);
      fs.readSync(fd, buf, 0, HEAD_BYTES, 0);
      head = createHash("sha1").update(buf).digest("hex");
    }
    return { ino: String(st.ino), size, head };
  } finally {
    fs.closeSync(fd);
  }
}

function lineStarts(buf) {
  const starts = [];
  let i = 0;
  while (i < buf.length) {
    starts.push(i);
    const nl = buf.indexOf(NL, i);
    if (nl < 0) break;
    i = nl + 1;
  }
  return starts;
}

function lineHead(buf, start) {
  return buf.toString("utf8", start, Math.min(buf.length, start + 64));
}

function countErrors(buf) {
  let n = 0;
  for (const s of lineStarts(buf)) if (ERROR_LINE.test(lineHead(buf, s))) n++;
  return n;
}

const EMPTY = Buffer.alloc(0);

/**
 * New complete lines since the cursor. After a rotation: the rest of the
 * rolled file the cursor was in, any newer rolled files whole, then the new
 * file from 0. When no rolled file matches the cursor (pruned or unreadable),
 * the new file is read from 0 and the loss is reported as `gap`. A trailing
 * partial line stays for the next read.
 */
export function scanDelta(cursor, file = logFilePath()) {
  const cur = fileState(file) || { ino: null, size: 0, head: null };
  const atEnd = { file, ino: cur.ino, head: cur.head, offset: cur.size };
  const empty = { buf: EMPTY, bytes: 0, errors: 0, rotated: false, gap: false };
  if (!cursor) return { ...empty, reset: "first_run", next: atEnd };
  if (cursor.file !== file) {
    return { ...empty, reset: "path_changed", next: atEnd };
  }
  if (cursor.ino === cur.ino && cursor.offset === cur.size) {
    return { ...empty, reset: null, next: { ...atEnd, head: cursor.head } };
  }
  const rotated =
    cursor.ino !== cur.ino ||
    cur.size < cursor.offset ||
    Boolean(cursor.head && cur.head && cursor.head !== cur.head);
  const parts = [];
  let gap = false;
  let start = { file, offset: cursor.offset };
  let base = cursor.offset;
  if (rotated) {
    const rolled = rotatedLogFiles(file);
    const at = rolled.findIndex((f) => {
      const st = fileState(f);
      return (
        st &&
        st.size >= cursor.offset &&
        (st.ino === cursor.ino ||
          Boolean(cursor.head && st.head === cursor.head))
      );
    });
    if (at >= 0) {
      const prevFile = rolled[at];
      parts.push(readRange(prevFile, cursor.offset, fileState(prevFile).size));
      start = { file: prevFile, offset: cursor.offset };
      // Rolled more than once since the last check: newer rolled files whole.
      for (const f of rolled.slice(0, at).reverse()) {
        const st = fileState(f);
        if (st) parts.push(readRange(f, 0, st.size));
      }
    } else {
      gap = Boolean(cursor.ino);
      start = { file, offset: 0 };
    }
    base = 0;
  }
  const tail = readRange(file, base, cur.size);
  const keep = tail.lastIndexOf(NL) + 1;
  parts.push(tail.subarray(0, keep));
  const buf = parts.length === 1 ? parts[0] : Buffer.concat(parts);
  return {
    reset: null,
    buf,
    bytes: buf.length,
    errors: countErrors(buf),
    rotated,
    gap,
    start,
    next: { file, ino: cur.ino, head: cur.head, offset: base + keep },
  };
}

/** Up to n complete lines that end right before `offset` (bounded read). */
function linesBefore(file, offset, n) {
  if (!n || !offset) return EMPTY;
  const from = Math.max(0, offset - LEAD_WINDOW_BYTES);
  let buf;
  try {
    buf = readRange(file, from, offset);
  } catch {
    return EMPTY;
  }
  if (from > 0) buf = buf.subarray(buf.indexOf(NL) + 1);
  const starts = lineStarts(buf);
  return starts.length > n ? buf.subarray(starts[starts.length - n]) : buf;
}

/**
 * Chunk to upload: the whole delta. Normal-mode error chunks start LEAD_LINES
 * before the first process-evidence ERROR (reaching back before the cursor
 * when needed). No size cap: the log rolls at 10 MB, so a delta is ~20 MB raw
 * unless it rolled more than once between checks.
 */
export function buildChunk(delta, { trigger, level }) {
  let buf = delta.buf;
  if (trigger === "error" && level !== "debug") {
    const starts = lineStarts(buf);
    const first = starts.findIndex((s) => ERROR_LINE.test(lineHead(buf, s)));
    if (first >= 0) {
      const from = Math.max(0, first - LEAD_LINES);
      const lead =
        first < LEAD_LINES && delta.start
          ? linesBefore(
              delta.start.file,
              delta.start.offset,
              LEAD_LINES - first,
            )
          : EMPTY;
      buf = Buffer.concat([lead, buf.subarray(starts[from])]);
    }
  }
  return { buf, errors: countErrors(buf), ...chunkSpan(buf) };
}

/** Newest rolled log + current log whole, for --force ("send me your logs"). */
export function buildTailChunk(file = logFilePath()) {
  const parts = [];
  const prev = rotatedLogFiles(file)[0];
  for (const f of prev ? [prev, file] : [file]) {
    const st = fileState(f);
    if (st) parts.push(readRange(f, 0, st.size));
  }
  const all = Buffer.concat(parts);
  const buf = all.subarray(0, all.lastIndexOf(NL) + 1);
  return { buf, errors: countErrors(buf), ...chunkSpan(buf) };
}

function chunkSpan(buf) {
  const starts = lineStarts(buf);
  let from = null;
  let to = null;
  for (const s of starts) {
    const m = TS_LINE.exec(lineHead(buf, s));
    if (m) {
      from = m[1];
      break;
    }
  }
  for (let i = starts.length - 1; i >= 0 && i >= starts.length - 50; i--) {
    const m = TS_LINE.exec(lineHead(buf, starts[i]));
    if (m) {
      to = m[1];
      break;
    }
  }
  return { from, to };
}

// ---------------------------------------------------------------- rule

/**
 * Pure upload rule.
 * @returns {{ due: boolean, trigger?: string, advance?: boolean, reason: string }}
 *   advance = move the cursor to the end of the delta without uploading
 */
export function decideUpload({
  level,
  upload,
  delta,
  cursor,
  now,
  force = false,
}) {
  const c = cursor || {};
  if (upload === "off")
    return { due: false, advance: true, reason: "upload_off" };
  if (force) return { due: true, trigger: "manual", reason: "force" };
  if (!delta.bytes) return { due: false, advance: false, reason: "empty" };
  if (c.lastFailMs && now - c.lastFailMs < RETRY_BACKOFF_MS) {
    return { due: false, advance: false, reason: "backoff" };
  }
  const debug = level === "debug";
  if (debug || c.mode === "debug") {
    // debug → normal: one final flush of everything collected while debugging.
    if (!debug) return { due: true, trigger: "debug", reason: "debug_flush" };
    if (delta.rotated)
      return { due: true, trigger: "rotate", reason: "rotated" };
    const since = now - (c.lastUploadMs || 0);
    if (delta.errors && since >= DEBUG_ERROR_THROTTLE_MS) {
      return { due: true, trigger: "error", reason: "errors" };
    }
    if (delta.bytes >= DEBUG_SIZE_BYTES) {
      return { due: true, trigger: "debug", reason: "size" };
    }
    if (since >= DEBUG_INTERVAL_MS) {
      return { due: true, trigger: "debug", reason: "interval" };
    }
    return { due: false, advance: false, reason: "debug_wait" };
  }
  if (!delta.errors) return { due: false, advance: true, reason: "no_errors" };
  if (c.lastErrorUploadMs && now - c.lastErrorUploadMs < ERROR_THROTTLE_MS) {
    return { due: false, advance: false, reason: "error_throttle" };
  }
  return { due: true, trigger: "error", reason: "errors" };
}

/**
 * Persist a no-upload decision. The stored mode follows the current level
 * whenever the cursor moves, or when debug turns on; it stays "debug" while a
 * debug flush is still pending.
 */
function saveProgress(db, raw, cursor, delta, decision, level, now) {
  let next;
  if (decision.advance) next = { ...cursor, ...delta.next, mode: level };
  else if (level === "debug") next = { ...cursor, mode: level };
  else return false;
  if (JSON.stringify(next) === raw) return false;
  return writeCursor(db, raw, next, now);
}

// ---------------------------------------------------------------- target

function sanitizeSegment(s) {
  const out = String(s ?? "").replace(/[^A-Za-z0-9._-]/g, "_");
  return !out || /^\.+$/.test(out) ? "unknown" : out;
}

function sanitizeProp(s) {
  return String(s).replace(/[^A-Za-z0-9._:+@-]/g, "_");
}

function utcStamp(ms) {
  const iso = new Date(ms).toISOString();
  return {
    day: iso.slice(0, 10),
    ts: iso.replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z"),
  };
}

export function logTarget({ trigger, id, now, repo }) {
  const { day, ts } = utcStamp(now);
  const name = `${ts}-${sanitizeSegment(id)}-${sanitizeSegment(trigger)}.log.gz`;
  return `${auditRepo(repo)}/${UPLOAD_FOLDER}/logs/${day}/${name}`;
}

export function logProps(p) {
  const props = {
    "pe.trigger": p.trigger,
    "pe.errors": p.errors,
    "pe.level": p.level,
    "pe.hooksVersion": p.hooksVersion,
    "pe.os": p.os,
    "pe.from": p.from,
    "pe.to": p.to,
    "pe.gap": p.gap ? "true" : null,
  };
  const out = {};
  for (const [k, v] of Object.entries(props)) {
    if (v != null && v !== "") out[k] = sanitizeProp(v);
  }
  return out;
}

let cachedVersion;
export function hooksVersion() {
  if (cachedVersion !== undefined) return cachedVersion;
  cachedVersion = "unknown";
  try {
    const pkg = JSON.parse(
      fs.readFileSync(
        path.resolve(
          path.dirname(logUploadScriptPath()),
          "../../../../package.json",
        ),
        "utf8",
      ),
    );
    if (pkg && pkg.version) cachedVersion = String(pkg.version);
  } catch {
    // shipped without package.json
  }
  return cachedVersion;
}

// ---------------------------------------------------------------- watcher side

/**
 * Cheap 60 s check run by the git watcher. Reads only the new bytes, moves the
 * cursor when nothing is due, and spawns the uploader when something is.
 */
export function checkLogUpload(opts = {}) {
  const now = opts.now ?? Date.now();
  const live = opts.isUploaderLive || (() => isUploaderLive());
  if (live()) return { action: "skip", reason: "uploader_running" };
  const db = opts.db || openDb(defaultDbPath());
  const file = opts.file || logFilePath();
  const { level, upload } = opts.settings || uploadSettings();
  const { raw, cursor } = readCursor(db);
  const delta = scanDelta(cursor, file);
  if (delta.reset) {
    writeCursor(db, raw, freshCursor(delta.next, level), now);
    log.debug("log cursor reset", {
      reason: delta.reset,
      offset: delta.next.offset,
    });
    return { action: "reset", reason: delta.reset };
  }
  const decision = decideUpload({ level, upload, delta, cursor, now });
  if (decision.due) {
    const started = (opts.spawn || spawnLogUploader)();
    log.debug("log upload due", {
      trigger: decision.trigger,
      reason: decision.reason,
      bytes: delta.bytes,
      errors: delta.errors,
      spawned: started !== false,
    });
    return { action: "spawned", ...decision };
  }
  saveProgress(db, raw, cursor, delta, decision, level, now);
  if (decision.reason === "upload_off" && delta.bytes) {
    log.debug("log upload off", { bytes: delta.bytes });
  }
  return { action: decision.advance ? "advanced" : "wait", ...decision };
}

/**
 * Start the uploader when its pid is not already live.
 * @returns {boolean} true when a process was spawned
 */
export function spawnLogUploader(opts = {}) {
  const pidPath = opts.pidPath || logUploadPidPath();
  const scriptPath = opts.scriptPath || logUploadScriptPath();
  const live =
    typeof opts.isLive === "function"
      ? opts.isLive()
      : isLiveProcess(readPidFile(pidPath), scriptPath);
  if (live) return false;
  const spawnFn = opts.spawn || spawn;
  const logPath = opts.logPath || logUploadLogPath();
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  const logFd = fs.openSync(logPath, "a");
  try {
    // Progress goes to the shared hook log; this file only catches crashes.
    const child = spawnFn(process.execPath, [scriptPath], {
      stdio: ["ignore", "ignore", logFd],
      detached: true,
      env: process.env,
      windowsHide: true,
    });
    if (child && typeof child.on === "function") {
      child.on("error", (exc) =>
        log.warn("log upload spawn failed", {
          error: String(exc),
          execPath: process.execPath,
        }),
      );
    }
    if (child && typeof child.unref === "function") child.unref();
  } finally {
    fs.closeSync(logFd);
  }
  return true;
}

// ---------------------------------------------------------------- uploader

function writeGzip(buf, now) {
  const out = path.join(
    os.tmpdir(),
    `agent-hooks-log-${process.pid}-${now}.log.gz`,
  );
  fs.writeFileSync(out, zlib.gzipSync(buf));
  return out;
}

/**
 * jf missing or without a server: a failed upload that is not worth a WARN.
 * The cursor stays and the 10 min retry backoff applies.
 */
function jfUnavailable(db, raw, base, now, reason) {
  log.debug("log upload skipped: jf unavailable", { reason });
  writeCursor(db, raw, { ...base, lastFailMs: now }, now);
  return { due: true, reason, ok: false };
}

/**
 * One uploader pass. Re-applies the rule (or uploads unconditionally with
 * force), uploads, and moves the cursor only after a successful upload.
 * @returns {{ due: boolean, reason: string, trigger?: string, target?: string, bytes?: number, errors?: number, ok?: boolean }}
 */
export function runLogUpload(opts = {}) {
  const now = opts.now ?? Date.now();
  const db = opts.db || openDb(defaultDbPath());
  const file = opts.file || logFilePath();
  const { level, upload } = opts.settings || uploadSettings();
  const force = Boolean(opts.force);
  const dryRun = Boolean(opts.dryRun);
  const { raw, cursor } = readCursor(db);
  const delta = scanDelta(cursor, file);
  const base = delta.reset ? freshCursor(delta.next, level) : cursor;
  if (delta.reset && !force) {
    if (!dryRun) writeCursor(db, raw, base, now);
    return { due: false, reason: delta.reset };
  }
  const decision = decideUpload({ level, upload, delta, cursor, now, force });
  if (!decision.due) {
    if (!dryRun) saveProgress(db, raw, cursor, delta, decision, level, now);
    return { due: false, reason: decision.reason };
  }
  const trigger = decision.trigger;
  const chunk = force
    ? buildTailChunk(file)
    : buildChunk(delta, { trigger, level });
  const advanced = { ...base, ...delta.next, mode: level };
  if (!chunk.buf.length) {
    if (!dryRun) writeCursor(db, raw, advanced, now);
    return { due: false, reason: "empty" };
  }
  let dest;
  if (!dryRun) {
    dest = (opts.resolveTarget || resolveUploadTarget)();
    if (dest.mode === "server" && !dest.serverId) {
      return jfUnavailable(db, raw, base, now, "no_server");
    }
  }
  const id = opts.id || randomBytes(4).toString("hex");
  const target = logTarget({ trigger, id, now, repo: opts.repo });
  const props = logProps({
    trigger,
    errors: chunk.errors,
    level,
    hooksVersion: hooksVersion(),
    os: process.platform,
    from: chunk.from,
    to: chunk.to,
    gap: !force && delta.gap,
  });
  const summary = {
    due: true,
    trigger,
    target,
    bytes: chunk.buf.length,
    errors: chunk.errors,
  };
  if (dryRun) return { ...summary, reason: decision.reason, props };

  const t0 = performance.now();
  let result;
  let gzPath;
  try {
    gzPath = writeGzip(chunk.buf, now);
    const send = opts.upload || uploadFile;
    result = send(gzPath, target, { props, dest });
  } catch (exc) {
    result = { ok: false, error: String(exc) };
  } finally {
    if (gzPath) fs.rmSync(gzPath, { force: true });
  }
  const ms = Math.round(performance.now() - t0);
  if (!result || result.ok === false) {
    if (result && JF_UNAVAILABLE.has(result.reason)) {
      return jfUnavailable(db, raw, base, now, result.reason);
    }
    log.warn("log upload failed", {
      trigger,
      target,
      ms,
      ...(result && result.reason && { reason: result.reason }),
      error: String((result && result.error) || "upload failed").slice(0, 300),
    });
    writeCursor(db, raw, { ...base, lastFailMs: now }, now);
    return { ...summary, reason: decision.reason, ok: false };
  }
  writeCursor(
    db,
    raw,
    {
      ...advanced,
      lastUploadMs: now,
      lastErrorUploadMs:
        trigger === "error" ? now : (base.lastErrorUploadMs ?? null),
      lastFailMs: null,
    },
    now,
  );
  log.info("log uploaded", { ...summary, ms });
  return { ...summary, reason: decision.reason, ok: true };
}

let shutdownInstalled = false;

function installShutdown() {
  if (shutdownInstalled) return;
  shutdownInstalled = true;
  process.on("exit", () => releasePidLock(logUploadPidPath()));
  const onSignal = () => {
    releasePidLock(logUploadPidPath());
    process.exit(0);
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  if (process.platform !== "win32") process.on("SIGHUP", onSignal);
}

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const force = args.includes("--force");
  // --force is the user asking to send the logs now, so it uploads even when
  // logUpload is off (the default).
  const settings = uploadSettings();
  if (force && !settings.blocked) settings.upload = "auto";
  if (dryRun) {
    const out = runLogUpload({ dryRun, force, settings });
    process.stdout.write(JSON.stringify(out, null, 2) + "\n");
    return 0;
  }
  installShutdown();
  if (!acquirePidLock(logUploadPidPath(), logUploadScriptPath())) return 0;
  try {
    const out = runLogUpload({ force, settings });
    process.stdout.write(JSON.stringify(out, null, 2) + "\n");
    return out.ok === false ? 1 : 0;
  } finally {
    releasePidLock(logUploadPidPath());
  }
}

if (isMainEntry(import.meta.url)) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      log.warn("log upload crashed", { error: String(err) });
      process.stderr.write(String(err) + "\n");
      process.exit(1);
    },
  );
}

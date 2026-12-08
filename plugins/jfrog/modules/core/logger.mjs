// Shared logger — every hook, resolver call, and feature-flag check writes here.
//
// Log file: ~/.jfrog/logs/agent-hooks.log
// Format:   <iso-timestamp>  <LEVEL>  [component]  <message>  k1=v1 k2=v2 ...
//
// One line per event, append-only, sync writes so short-lived hook processes
// flush before exit. Tail with `make logs` / `tail -F ~/.jfrog/logs/agent-hooks.log`.
// Hooks, the git watcher and the publish worker all write here. At
// MAX_LOG_BYTES the file rolls to agent-hooks.log.<UTC timestamp>, e.g.
// agent-hooks.log.2025-12-04.10-39-25.6053 (seconds to 1/10000); the newest
// MAX_ROTATED_LOGS rolled files are kept.
//
// Errors from the logger itself are swallowed — a misbehaving log MUST NOT
// break the hook (otherwise the agent session breaks).
//
// Log level: `logLevel` in ~/.jfrog/agents-conf.json (default info). A logger
// created with { scope: "processEvidence" } uses `processEvidence.logLevel`
// when set, else the global level. The level is re-read at most every 30 s,
// so a long-lived process (the git watcher) follows config edits.
// Undocumented; for test isolation only — not a customer-facing control:
// JFROG_AGENT_HOOKS_LOG_FILE overrides the log path.
//
// Levels:
//   silent  no output at all
//   debug   step-by-step internals (resolver probes, feature-flag detail)
//   info    user-visible events (hook fired, rewrite applied)
//   event   one-line header + indented fields (hook summaries; easy to scan)
//   warn    recoverable issues (unresolved repo, conflict, fallback)
//   error   unexpected failures (caught exceptions, IO errors)

import {
  appendFileSync,
  mkdirSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import process from "node:process";
import { performance } from "node:perf_hooks";
import { randomBytes } from "node:crypto";

import { getScopedLogLevel } from "./agents-config.mjs";

function defaultLogFile() {
  return path.join(homedir(), ".jfrog", "logs", "agent-hooks.log");
}

function logFile() {
  return process.env.JFROG_AGENT_HOOKS_LOG_FILE || defaultLogFile();
}

const MAX_LOG_BYTES = 10 * 1024 * 1024;
const MAX_ROTATED_LOGS = 5;
const ROTATED_SUFFIX = /^\.\d{4}-\d{2}-\d{2}\.\d{2}-\d{2}-\d{2}\.\d{4}$/;

const pad = (n, w = 2) => String(n).padStart(w, "0");

/**
 * Rolled-over name for `file`: `<file>.YYYY-MM-DD.HH-MM-SS.ffff` in UTC, the
 * same clock as the log lines. Fixed width, so names sort by time.
 * @param {string} file
 * @param {number} [nowMs] epoch ms; may carry a fraction
 */
export function rotatedLogName(
  file,
  nowMs = performance.timeOrigin + performance.now(),
) {
  const tenths = Math.round(nowMs * 10); // 1/10 ms, one rounding for both parts
  const d = new Date(Math.floor(tenths / 10));
  const frac = tenths % 10000;
  return (
    `${file}.${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}` +
    `.${pad(d.getUTCHours())}-${pad(d.getUTCMinutes())}-${pad(d.getUTCSeconds())}` +
    `.${pad(frac, 4)}`
  );
}

/** Rolled-over copies of `file` (see rotatedLogName), newest first. */
export function rotatedLogFiles(file) {
  const dir = path.dirname(file);
  const base = path.basename(file);
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter(
      (n) => n.startsWith(base) && ROTATED_SUFFIX.test(n.slice(base.length)),
    )
    .sort()
    .reverse()
    .map((n) => path.join(dir, n));
}

// Concurrent writers may race the rename; the loser's rename fails or rolls a
// near-empty file under its own timestamp. Either way no writer breaks.
function rotateIfFull(file) {
  try {
    if (statSync(file).size < MAX_LOG_BYTES) return;
    renameSync(file, rotatedLogName(file));
  } catch {
    return; // missing file or lost the race — nothing to rotate
  }
  for (const old of rotatedLogFiles(file).slice(MAX_ROTATED_LOGS)) {
    try {
      unlinkSync(old);
    } catch {
      // another writer pruned it first
    }
  }
}

// `silent` is a sentinel above every numeric level — nothing matches it.
const LEVELS = {
  debug: 10,
  info: 20,
  event: 25,
  warn: 30,
  error: 40,
  silent: 1000,
};

const LEVEL_RESOLVE_MS = 30_000;

// scope ("" = global) -> { level, num, resolvedAtMs }
const levelCache = new Map();

function resolveLevel(scope = "") {
  const now = Date.now();
  const hit = levelCache.get(scope);
  if (hit && now - hit.resolvedAtMs < LEVEL_RESOLVE_MS) return hit;
  let level = "info";
  try {
    level = getScopedLogLevel(scope || undefined);
  } catch {
    // unreadable config — keep the default
  }
  const entry = {
    level,
    num: LEVELS[level] ?? LEVELS.info,
    resolvedAtMs: now,
  };
  levelCache.set(scope, entry);
  return entry;
}

/** Drop cached levels so the next write re-reads agents-conf.json (tests). */
export function resetLogLevelCache() {
  levelCache.clear();
}

/** Current min level name for a logger scope (re-read at most every 30 s). */
export function effectiveLogLevel(scope) {
  return resolveLevel(scope).level;
}

// Short trace id per process — lets you correlate a single hook invocation's
// multi-line output (resolver + feature flag + outcome).
const TRACE_ID = randomBytes(4).toString("hex");

// Per-process context that imported modules inherit. The session hook
// (inject-instructions) calls setLogContext({ ide, sessionId }) after
// detecting them, so feature-flag and resolver log lines pick up the same
// IDE / session tag automatically.
const CONTEXT = {};
export function setLogContext(ctx) {
  if (!ctx) return;
  for (const [k, v] of Object.entries(ctx)) {
    if (v !== undefined && v !== null) CONTEXT[k] = v;
  }
}

let ensuredDir = false;
let ensuredDirFor = "";
function ensureDir() {
  const file = logFile();
  if (ensuredDir && ensuredDirFor === file) return;
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    ensuredDir = true;
    ensuredDirFor = file;
  } catch {
    // ignore — write attempt below will also swallow
  }
}

// Tags we promote to fixed-width bracket prefixes for scannability.
// Everything else in kv goes to the tail as key=value.
const PREFIX_TAGS = ["ide", "sessionId", "trace"];

// Column widths — every line uses these exactly so brackets line up across
// the file. Sized for current values with a small safety margin; any value
// longer than its column is truncated with an ellipsis by `fitCol` so a
// future long component / IDE name can never silently break alignment.
//
//   COL_LEVEL    — log level inside two spaces (e.g. "EVENT", "DEBUG")
//   COL_COMPONENT — "[component]" bracketed, e.g. "[session-policy]"
//   COL_IDE      — inside the [...] (the brackets themselves are added later)
//   COL_SESSION  — "sess:<8 hex>", inside [...]
//   COL_TRACE    — "trace:<8 hex>", inside [...]
const COL_LEVEL = 5;
const COL_COMPONENT = 20;
const COL_IDE = 12;
const COL_SESSION = 13; // "sess:" (5) + 8-char shortId
const COL_TRACE = 14; // "trace:" (6) + 8-char shortId

function fitCol(s, width) {
  if (s.length === width) return s;
  if (s.length < width) return s.padEnd(width);
  // Truncate with an ellipsis so overflow is visible but doesn't break the
  // column. (Single char ellipsis keeps width exact.)
  return s.slice(0, width - 1) + "…";
}

function shortId(s) {
  if (!s) return "";
  return String(s).split("-")[0].slice(0, 8);
}

// Control characters and Unicode line breaks, escaped so that a logged value
// can never start a line of its own (as jfrog-telemetry.mjs does).
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
const NAMED_ESCAPES = { "\n": "\\n", "\r": "\\r", "\t": "\\t" };

function escapeControl(s) {
  return s.replace(
    CONTROL_CHARS,
    (c) =>
      NAMED_ESCAPES[c] ?? `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

function formatKV(kv) {
  if (!kv) return "";
  const parts = [];
  for (const [k, v] of Object.entries(kv)) {
    if (v === undefined || v === null) continue;
    const s = typeof v === "string" ? v : JSON.stringify(v);
    const needsQuote = /[\s="']/.test(s);
    const escaped = escapeControl(
      s.replace(/\\/g, "\\\\").replace(/"/g, '\\"'),
    );
    parts.push(`${k}=${needsQuote ? `"${escaped}"` : escaped}`);
  }
  return parts.length ? " " + parts.join(" ") : "";
}

function formatKVLines(kv, indent = "  ") {
  if (!kv) return "";
  const lines = [];
  for (const [k, v] of Object.entries(kv)) {
    if (v === undefined || v === null) continue;
    const s = typeof v === "string" ? v : JSON.stringify(v);
    lines.push(`${indent}${k}: ${escapeControl(s)}`);
  }
  return lines.length ? `\n${lines.join("\n")}` : "";
}

function bracketPrefixes(kv) {
  // Bracketed columns in fixed order: [ide] [sess:xxxx] [trace:xxxx]
  // Each inner value is padded/truncated to a fixed width by fitCol so the
  // brackets themselves always land at the same byte column.
  const ide = fitCol(escapeControl(String(kv.ide ?? "-")), COL_IDE);
  const sess = fitCol(
    escapeControl(`sess:${shortId(kv.sessionId) || "-"}`),
    COL_SESSION,
  );
  const trace = fitCol(`trace:${kv.trace || "-"}`, COL_TRACE);
  return `[${ide}]  [${sess}]  [${trace}]`;
}

function write(level, component, message, kv, scope) {
  const min = resolveLevel(scope).num;
  if (min >= LEVELS.silent) return;
  const num = LEVELS[level] ?? LEVELS.info;
  if (num < min) return;

  const ts = new Date().toISOString();
  const lvl = fitCol(level.toUpperCase(), COL_LEVEL);
  const comp = fitCol(`[${component}]`, COL_COMPONENT);

  const allKv = {
    trace: TRACE_ID,
    ide: CONTEXT.ide,
    sessionId: CONTEXT.sessionId,
    ...kv,
  };
  const prefix = bracketPrefixes(allKv);

  // Strip promoted tags from the kv tail so we don't print them twice.
  const tailKv = { ...allKv, pid: process.pid };
  for (const k of PREFIX_TAGS) delete tailKv[k];
  delete tailKv.trace;

  // EVENT summaries (sessionStart / preToolUse) use a short header plus one
  // field per indented line — much easier to scan than a long k=v tail.
  const msg = escapeControl(String(message));
  const line =
    level === "event"
      ? `${ts}  ${lvl}  ${comp}  ${prefix}  ${msg}${formatKVLines(tailKv)}\n`
      : `${ts}  ${lvl}  ${comp}  ${prefix}  ${msg}${formatKV(tailKv)}\n`;

  try {
    ensureDir();
    const file = logFile();
    rotateIfFull(file);
    appendFileSync(file, line);
  } catch {
    // swallow — the hook must keep working
  }
}

/**
 * @param {string} component
 * @param {{ scope?: string }} [opts] scope = agents-conf.json section whose
 *   `logLevel` overrides the global one (e.g. "processEvidence")
 */
export function createLogger(component, opts = {}) {
  const scope = opts.scope || "";
  return {
    debug: (msg, kv) => write("debug", component, msg, kv, scope),
    info: (msg, kv) => write("info", component, msg, kv, scope),
    warn: (msg, kv) => write("warn", component, msg, kv, scope),
    error: (msg, kv) => write("error", component, msg, kv, scope),
    event: (msg, kv) => write("event", component, msg, kv, scope),
    isDebug: () => resolveLevel(scope).num <= LEVELS.debug,
    child: (sub) => createLogger(`${component}/${sub}`, opts),
  };
}

export function logFilePath() {
  return logFile();
}

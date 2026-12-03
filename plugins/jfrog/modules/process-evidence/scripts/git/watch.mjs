import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { dataDir, defaultDbPath } from "../data-paths.mjs";
import { openDb } from "../storage/db.mjs";
import { WatchedRepos } from "../storage/watched-repos.mjs";
import { FileEdits } from "../storage/file-edits.mjs";
import { createPruneCheck } from "../storage/prune.mjs";
import { hasDueEvidence } from "../evidence/queue.mjs";
import { isMainEntry } from "../../../core/entry.mjs";
import { createLogger } from "../../../core/logger.mjs";
import { isProcessEvidenceEnabled } from "../../../core/agents-config.mjs";
import { checkLogUpload } from "../artifactory/log-upload.mjs";
import { spawnPublisher } from "./publish-worker.mjs";
import { createDevUpdateCheck, devUpdateSha } from "./dev-update.mjs";
import {
  acquirePidLock,
  isLiveProcess,
  ownsPidLock,
  readPidFile,
  releasePidLock,
  stopRecordedProcess,
} from "./pid-lock.mjs";

const STATE_KEY = "git_watch_state";
const DEFAULT_POLL_SEC = Number(process.env.GIT_WATCH_POLL_SEC || 2);
const WATCH_PID_NAME = "git_watch.pid";
// A failure that repeats every poll is logged once, then summarised this often.
const REPEAT_LOG_MS = 5 * 60 * 1000;
const LOG_CHECK_MS = 60 * 1000;
const HEARTBEAT_MS = 5 * 60 * 1000;
const SLOW_TICK_MS = 500;
const MAX_SEEN_PUSHES = 1000;

const log = createLogger("pe-watch", { scope: "processEvidence" });

export function watchScriptPath() {
  return fileURLToPath(import.meta.url);
}

export function watchPidPath() {
  return path.join(dataDir(), WATCH_PID_NAME);
}

export function readWatchPid(pidPath = watchPidPath()) {
  return readPidFile(pidPath);
}

export function isLiveWatcher(pid, scriptPath = watchScriptPath()) {
  return isLiveProcess(pid, scriptPath);
}

/**
 * Exclusive singleton for `--watch`. `link` publishes a complete pid file in
 * one step, so two overlapping starts leave one owner. A dead pid, or a live
 * pid that is not this watch.mjs, is renamed aside and replaced.
 * @returns {boolean} true when this process should poll
 */
export function acquireWatchLock() {
  return acquirePidLock(watchPidPath(), watchScriptPath());
}

export function releaseWatchLock() {
  releasePidLock(watchPidPath());
}

function ownsWatchLock() {
  return ownsPidLock(watchPidPath());
}

export function stopRecordedWatcher(pidPath = watchPidPath()) {
  stopRecordedProcess(pidPath, watchScriptPath());
}

let shutdownInstalled = false;

function installWatchShutdown() {
  if (shutdownInstalled) return;
  shutdownInstalled = true;
  process.on("exit", () => {
    releaseWatchLock();
  });
  const onSignal = (signal) => {
    log.info("watch stopped", { signal });
    releaseWatchLock();
    process.exit(0);
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  if (process.platform !== "win32") process.on("SIGHUP", onSignal);
}

/**
 * The watcher's last heartbeat: `{ pid, atMs }`, or null before the first
 * tick or when the DB cannot be read. Hooks use it to skip the `ps` fork
 * of the process-command check while the watcher is ticking.
 */
export function readWatchHeartbeat(dbPath = defaultDbPath()) {
  try {
    const row = openDb(dbPath)
      .prepare("SELECT value, updated_at_ms FROM kv WHERE key = ?")
      .get(STATE_KEY);
    if (!row) return null;
    const pid = JSON.parse(row.value)?.pid;
    return Number.isInteger(pid) ? { pid, atMs: row.updated_at_ms } : null;
  } catch {
    return null;
  }
}

/**
 * Nothing left to do: no stored hook events, no watched repo and no pending
 * evidence. After a prune this means no hook has fired for retentionDays,
 * for example after the plugin was uninstalled (no harness runs a hook on
 * uninstall). A new hook event starts a watcher again.
 */
export function isWatcherIdle(db = openDb(defaultDbPath())) {
  const any = (sql) => Boolean(db.prepare(sql).get());
  return (
    !any("SELECT 1 FROM hooks_events LIMIT 1") &&
    !any("SELECT 1 FROM watched_repos LIMIT 1") &&
    !any(
      "SELECT 1 FROM acked_commits " +
        "WHERE commit_sessions_evidence_status = 'pending' LIMIT 1",
    )
  );
}

function saveState(state) {
  openDb(defaultDbPath())
    .prepare(
      `INSERT INTO kv (key, value, updated_at_ms) VALUES (?, ?, ?)
       ON CONFLICT (key) DO UPDATE SET
         value = excluded.value, updated_at_ms = excluded.updated_at_ms`,
    )
    .run(STATE_KEY, JSON.stringify(state), Date.now());
}

// Publisher spawns for a push that stays unacked back off 2 s, 4 s, 8 s, ...
// up to 10 min, so a missing jf or server does not start one every poll.
const PUSH_BACKOFF_BASE_MS = 2000;
const PUSH_BACKOFF_MAX_MS = 10 * 60 * 1000;

/**
 * Per-push next-attempt times for publisher spawns, kept by the watcher
 * process. A push leaves the table once it is no longer reported (acked).
 */
export function createPushBackoff(opts = {}) {
  const baseMs = opts.baseMs ?? PUSH_BACKOFF_BASE_MS;
  const maxMs = opts.maxMs ?? PUSH_BACKOFF_MAX_MS;
  const pushes = new Map();
  const key = (c) => c.root + "\0" + c.sha;
  return {
    /** Drop acked pushes; true when any reported push is due. */
    due(commits, now) {
      const live = new Set(commits.map(key));
      for (const k of pushes.keys()) if (!live.has(k)) pushes.delete(k);
      return commits.some((c) => (pushes.get(key(c))?.nextMs ?? 0) <= now);
    },
    /** A publisher was started for these pushes. */
    started(commits, now) {
      for (const c of commits) {
        const prev = pushes.get(key(c));
        if (prev && prev.nextMs > now) continue;
        const attempts = (prev?.attempts ?? 0) + 1;
        const delay = Math.min(baseMs * 2 ** (attempts - 1), maxMs);
        pushes.set(key(c), { attempts, nextMs: now + delay });
      }
    },
  };
}

export function tick(opts) {
  opts = opts || {};
  const fileEdits = opts.fileEdits || new FileEdits();
  const watched = opts.watched || new WatchedRepos(undefined, { fileEdits });
  const persist = !opts.dryRun;
  const repoErrors = [];
  const commits =
    opts.commits ||
    watched.detectPushes({
      persist,
      fileEdits,
      onError: (root, exc) =>
        repoErrors.push({ root, error: String(exc), reason: "detect_pushes" }),
    });
  const report = {
    commits: commits || [],
    published: [],
    skipped: [],
    errors: [],
    // Per-repo detection failures; logged by runWatch, not an exit failure.
    repo_errors: repoErrors,
    publisher: null,
    evidenceDue: false,
    roots: typeof watched.repos === "function" ? watched.repos() : [],
  };
  const now = opts.now ?? Date.now();
  const backoff = opts.pushBackoff;
  // Also drops acked pushes from the backoff table when none is reported.
  const pushesDue = backoff
    ? backoff.due(report.commits, now) && report.commits.length > 0
    : report.commits.length > 0;
  if (persist && !opts.detectOnly && !pushesDue) {
    // Retries of signed commit evidence also need the publisher.
    try {
      const db = opts.db || watched.db || openDb(defaultDbPath());
      report.evidenceDue = hasDueEvidence(db, now);
    } catch (exc) {
      report.errors.push({ error: String(exc), reason: "evidence_check" });
    }
  }
  if (persist && !opts.detectOnly && report.commits.length && !pushesDue) {
    report.publisher = "backoff";
  }
  if (persist && !opts.detectOnly && (pushesDue || report.evidenceDue)) {
    try {
      const start = opts.spawnPublisher || spawnPublisher;
      report.publisher = start() === false ? "already_running" : "spawned";
      if (backoff && report.publisher === "spawned") {
        backoff.started(report.commits, now);
      }
    } catch (exc) {
      report.errors.push({ error: String(exc), reason: "publisher_spawn" });
    }
  }
  if (persist) {
    // Heartbeat: tests and e2e wait on last_run_at / updated_at_ms.
    saveState({
      last_run_at: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
      pid: process.pid,
    });
  }
  return report;
}

function sleepSec(sec, shouldContinue) {
  const sleepMs = Math.round(sec * 1000);
  if (sleepMs <= 0) return Promise.resolve(shouldContinue());
  return new Promise((resolve) => {
    const deadline = Date.now() + sleepMs;
    const check = () => {
      if (!shouldContinue()) {
        resolve(false);
        return;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        resolve(true);
        return;
      }
      setTimeout(check, Math.min(250, remaining));
    };
    setTimeout(check, Math.min(250, sleepMs));
  });
}

/**
 * Log each distinct failure once, a "still failing" summary every
 * REPEAT_LOG_MS while it persists, and "recovered" when it stops.
 * @param {Map<string, {count: number, loggedAt: number, kv: object}>} active
 * @param {Array<{key: string, kv: object}>} current
 */
export function logRepeatedErrors(active, current, now = Date.now()) {
  const seen = new Set();
  for (const { key, kv } of current) {
    seen.add(key);
    const prev = active.get(key);
    if (!prev) {
      log.error("watch error", kv);
      active.set(key, { count: 0, loggedAt: now, kv });
      continue;
    }
    prev.count += 1;
    if (now - prev.loggedAt >= REPEAT_LOG_MS) {
      log.error("watch error still failing", { ...kv, repeated: prev.count });
      prev.count = 0;
      prev.loggedAt = now;
    }
  }
  for (const [key, prev] of active) {
    if (seen.has(key)) continue;
    log.info("watch error recovered", { ...prev.kv, repeated: prev.count });
    active.delete(key);
  }
}

/**
 * Wrap the log-upload check so it runs at most once per intervalMs (the
 * first call runs it) and can never throw into the watch loop.
 */
export function createLogUploadCheck(opts = {}) {
  const intervalMs = opts.intervalMs ?? LOG_CHECK_MS;
  const check = opts.check || checkLogUpload;
  const now = opts.now || Date.now;
  let lastMs = -Infinity;
  let lastWarnMs = -Infinity;
  return () => {
    const t = now();
    if (t - lastMs < intervalMs) return null;
    lastMs = t;
    try {
      return check();
    } catch (exc) {
      if (t - lastWarnMs >= REPEAT_LOG_MS) {
        lastWarnMs = t;
        log.warn("log upload check failed", { error: String(exc) });
      }
      return null;
    }
  };
}

// root\0sha of commits already logged. A push that is not acked yet is
// detected again on every poll.
const seenPushes = new Set();

function newCommits(commits) {
  const fresh = [];
  for (const c of commits) {
    const key = c.root + "\0" + c.sha;
    if (seenPushes.has(key)) continue;
    if (seenPushes.size >= MAX_SEEN_PUSHES) seenPushes.clear();
    seenPushes.add(key);
    fresh.push(c);
  }
  return fresh;
}

/** Debug lines for one tick; each pushed commit is logged once per process. */
export function logTick(report, ms) {
  if (!log.isDebug()) return;
  const fresh = newCommits(report.commits || []);
  for (const c of fresh) {
    log.debug("push detected", {
      root: c.root,
      sha: c.sha,
      ref: c.ref,
      files: (c.files || []).length,
      session_ids: (c.session_ids || []).length,
    });
  }
  if (report.publisher && fresh.length) {
    log.debug("publisher " + report.publisher);
  } else if (report.evidenceDue && report.publisher === "spawned") {
    log.debug("publisher spawned", { for: "evidence" });
  }
  const errors = report.errors.length + report.repo_errors.length;
  if (fresh.length || errors || ms > SLOW_TICK_MS) {
    log.debug("tick", {
      ms,
      repos: report.roots.length,
      commits: report.commits.length,
      errors,
    });
  }
}

function safeIdle(isIdle) {
  try {
    return isIdle();
  } catch {
    return false;
  }
}

/**
 * @param {number} [pollSec]
 * @param {{ logUploadCheck?: () => unknown, pruneCheck?: () => unknown, devUpdateCheck?: () => unknown, runtimeExists?: () => boolean, scriptExists?: () => boolean, isIdle?: () => boolean }} [opts]
 */
export async function runWatch(pollSec, opts = {}) {
  pollSec = pollSec != null ? pollSec : DEFAULT_POLL_SEC;
  const logUploadCheck = opts.logUploadCheck || createLogUploadCheck();
  const pruneCheck = opts.pruneCheck || createPruneCheck();
  const devUpdateCheck = opts.devUpdateCheck || createDevUpdateCheck();
  const runtimeExists =
    opts.runtimeExists || (() => fs.existsSync(process.execPath));
  const scriptExists =
    opts.scriptExists || (() => fs.existsSync(watchScriptPath()));
  const isIdle = opts.isIdle || (() => isWatcherIdle());
  // e2e helpers wait for this line in git_watch.log (the process's stdout).
  process.stdout.write(
    "[git_watcher] watch started poll=" +
      pollSec +
      "s db=" +
      defaultDbPath() +
      "\n",
  );
  log.info("watch started", {
    pollSec,
    db: defaultDbPath(),
    devSha: devUpdateSha(),
  });
  const active = new Map();
  const pushBackoff = createPushBackoff();
  let prunes = 0;
  const beat = { atMs: Date.now(), ticks: 0, totalMs: 0, maxMs: 0, repos: 0 };
  while (ownsWatchLock()) {
    // Children are spawned with process.execPath, the resolved versioned
    // binary (e.g. a Homebrew Cellar path). An upgrade deletes it under this
    // long-lived process and every spawn fails, so exit and let the next
    // hook start a watcher on the current node.
    if (!runtimeExists()) {
      log.warn("watch stopped", {
        reason: "runtime_missing",
        execPath: process.execPath,
      });
      return;
    }
    // A plugin update can delete the folder this watcher runs from. Its
    // publisher spawns would then fail, so exit and let the next hook start
    // a watcher from the installed copy.
    if (!scriptExists()) {
      log.warn("watch stopped", {
        reason: "script_missing",
        script: watchScriptPath(),
      });
      return;
    }
    // Turning processEvidence.enabled off stops the watcher; the next hook
    // after it is turned back on starts a new one.
    if (!isProcessEvidenceEnabled()) {
      log.info("watch stopped", { reason: "disabled" });
      return;
    }
    let current;
    try {
      const t0 = performance.now();
      const report = tick({ pushBackoff });
      const ms = Math.round(performance.now() - t0);
      logTick(report, ms);
      beat.ticks += 1;
      beat.totalMs += ms;
      beat.maxMs = Math.max(beat.maxMs, ms);
      beat.repos = report.roots.length;
      current = [...report.errors, ...report.repo_errors].map((e) => ({
        key: `${e.reason}\0${e.root || ""}\0${e.error}`,
        kv: e,
      }));
    } catch (exc) {
      current = [
        { key: "tick\0" + exc, kv: { reason: "tick", error: String(exc) } },
      ];
    }
    logRepeatedErrors(active, current);
    logUploadCheck();
    // Checked only right after a prune, and not after the first one in this
    // process (it runs at once when overdue), so a new watcher always gets
    // at least one prune interval before it can stop as idle.
    if (pruneCheck() != null && prunes++ > 0 && safeIdle(isIdle)) {
      log.info("watch stopped", { reason: "idle" });
      return;
    }
    devUpdateCheck();
    if (Date.now() - beat.atMs >= HEARTBEAT_MS) {
      log.debug("heartbeat", {
        repos: beat.repos,
        ticks: beat.ticks,
        avgTickMs: beat.ticks ? Math.round(beat.totalMs / beat.ticks) : 0,
        maxTickMs: beat.maxMs,
        devSha: devUpdateSha(),
      });
      Object.assign(beat, { atMs: Date.now(), ticks: 0, totalMs: 0, maxMs: 0 });
    }
    if (!(await sleepSec(pollSec, ownsWatchLock))) break;
  }
  log.info("watch stopped", { reason: "lock_lost" });
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--watch")) {
    installWatchShutdown();
    if (!acquireWatchLock()) return 0;
    await runWatch(
      args.includes("--poll")
        ? Number(args[args.indexOf("--poll") + 1])
        : DEFAULT_POLL_SEC,
    );
    return 0;
  }
  const report = tick({
    dryRun: args.includes("--dry-run"),
    // Tests run this process, then publish-worker, and read that report.
    detectOnly: args.includes("--detect-only"),
  });
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  return report.errors && report.errors.length ? 1 : 0;
}

if (isMainEntry(import.meta.url)) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      log.error("watch crashed", { error: String(err) });
      process.stderr.write(String(err) + "\n");
      process.exit(1);
    },
  );
}

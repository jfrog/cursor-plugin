import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { dataDir, defaultDbPath } from "../data-paths.mjs";
import { isMainEntry } from "../../../core/entry.mjs";
import { createLogger } from "../../../core/logger.mjs";
import {
  ANON_DENIED,
  JF_UNAVAILABLE,
  createEvidence,
  resolveUploadTarget,
} from "../artifactory/jf.mjs";
import { ensureSigningKey } from "../evidence/keys.mjs";
import { buildCommitPredicate } from "../evidence/predicate.mjs";
import {
  hasDueEvidence,
  pullCommitSessionsEvidenceQueue,
} from "../evidence/queue.mjs";
import { openDb } from "../storage/db.mjs";
import { defaultWatchedReposPath } from "../storage/watched-repos.mjs";
import { onceTarget, publishDetected } from "./after-push.mjs";
import {
  acquirePidLock,
  isLiveProcess,
  readPidFile,
  releasePidLock,
  stopRecordedProcess,
} from "./pid-lock.mjs";

const PID_NAME = "git_publish.pid";
const LOG_NAME = "git_publish.log";
const MAX_PASSES = 20;
// Push loop + evidence drain rounds. A drained row is never due again in the
// same run (its next attempt is at least a minute out), so this only caps
// rows that fall due while a round runs.
const MAX_ROUNDS = 5;

const log = createLogger("pe-publish", { scope: "processEvidence" });

export function publishScriptPath() {
  return fileURLToPath(import.meta.url);
}

export function publishPidPath() {
  return path.join(dataDir(), PID_NAME);
}

export function publishLogPath() {
  return path.join(dataDir(), LOG_NAME);
}

export function isLivePublisher(pid, scriptPath = publishScriptPath()) {
  return isLiveProcess(pid, scriptPath);
}

export function acquirePublishLock() {
  return acquirePidLock(publishPidPath(), publishScriptPath());
}

export function releasePublishLock() {
  releasePidLock(publishPidPath());
}

export function stopRecordedPublisher(pidPath = publishPidPath()) {
  stopRecordedProcess(pidPath, publishScriptPath());
}

function mergeReport(into, pass) {
  const seen = new Set(
    (into.commits || []).map((commit) => `${commit.root}\0${commit.sha}`),
  );
  for (const commit of pass.commits || []) {
    const key = `${commit.root}\0${commit.sha}`;
    if (seen.has(key)) continue;
    seen.add(key);
    into.commits.push(commit);
  }
  into.published.push(...(pass.published || []));
  into.skipped.push(...(pass.skipped || []));
  into.errors.push(...(pass.errors || []));
}

/**
 * Upload unacked pushes. Retries once when a tip did not advance, then scans
 * again after a full ack so a push that landed during upload is handled
 * before this process exits.
 */
function publishPushes(opts, report) {
  let stalledRetry = true;
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const one = publishDetected(opts);
    mergeReport(report, one);
    if (!one.commits.length) break;
    if (one.pending) {
      if (!stalledRetry) break;
      stalledRetry = false;
      continue;
    }
    stalledRetry = true;
  }
}

function emptyEvidence() {
  return { done: [], retried: [], failed: [], skipped: [] };
}

function mergeEvidence(into, pass) {
  for (const key of Object.keys(into)) into[key].push(...(pass[key] || []));
}

/**
 * Upload unacked pushes, then create the signed evidence of every due
 * commit (pullCommitSessionsEvidenceQueue). Exits when no unacked push and
 * no due evidence is left; rows waiting on a later retry don't keep it alive.
 * Uploads and evidence share one upload target, resolved on first use.
 * opts (all optional, for tests): db (the acked_commits DB), dbPath (event
 * store for the predicate), now, resolveTarget, ensureKey, buildPredicate,
 * createEvidence, plus the publishDetected options.
 */
export function runPublishWorker(opts) {
  opts = opts || {};
  const report = {
    commits: [],
    published: [],
    skipped: [],
    errors: [],
    evidence: emptyEvidence(),
  };
  const resolveTarget = onceTarget(opts.resolveTarget || resolveUploadTarget);
  const db =
    opts.db ||
    (opts.watched && opts.watched.db) ||
    openDb(defaultWatchedReposPath());
  const dbPath = opts.dbPath || defaultDbPath();
  const buildPredicate = opts.buildPredicate || buildCommitPredicate;
  // Uploads build the predicate too, stored with the queued evidence.
  const pushOpts = { ...opts, resolveTarget, buildPredicate, dbPath };
  const now = () => (typeof opts.now === "function" ? opts.now() : Date.now());
  for (let round = 0; round < MAX_ROUNDS; round++) {
    publishPushes(pushOpts, report);
    mergeEvidence(
      report.evidence,
      pullCommitSessionsEvidenceQueue({
        db,
        now: now(),
        resolveTarget,
        ensureKey: opts.ensureKey || (() => ensureSigningKey()),
        buildPredicate: ({ root, sha, sessions }) =>
          buildPredicate({ root, sha, sessions, dbPath }),
        createEvidence: opts.createEvidence || createEvidence,
      }),
    );
    if (!hasDueEvidence(db, now())) break;
  }
  // Drop an error only when that same session published for the commit; a
  // sibling session's success must not hide a failed upload. An error with
  // no session (publish threw for the whole commit) goes once the commit
  // is published at all.
  const published = new Map();
  for (const row of report.published) {
    if (!published.has(row.sha)) published.set(row.sha, new Set());
    for (const cid of row.conversation_ids || [])
      published.get(row.sha).add(cid);
  }
  report.errors = report.errors.filter((err) => {
    const cids = published.get(err.sha);
    if (!cids) return true;
    return err.conversation_id != null && !cids.has(err.conversation_id);
  });
  return report;
}

/**
 * Start the publisher when its pid is not already live.
 * @returns {boolean} true when a process was spawned
 */
export function spawnPublisher(opts = {}) {
  const pidPath = opts.pidPath || publishPidPath();
  const scriptPath = opts.scriptPath || publishScriptPath();
  const live =
    typeof opts.isLive === "function"
      ? opts.isLive()
      : isLivePublisher(readPidFile(pidPath), scriptPath);
  if (live) return false;
  const spawnFn = opts.spawn || spawn;
  const logPath = opts.logPath || publishLogPath();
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
        log.warn("publisher spawn failed", {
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

let shutdownInstalled = false;

function installPublishShutdown() {
  if (shutdownInstalled) return;
  shutdownInstalled = true;
  process.on("exit", () => {
    releasePublishLock();
  });
  const onSignal = () => {
    releasePublishLock();
    process.exit(0);
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  if (process.platform !== "win32") process.on("SIGHUP", onSignal);
}

export function logReport(report, durMs) {
  for (const p of report.published) {
    log.debug("uploaded", {
      root: p.root,
      sha: p.sha,
      session_ids: p.conversation_ids.join(","),
      artifacts: p.artifacts.join(","),
    });
  }
  for (const k of report.skipped) {
    log.debug("skipped", { root: k.root, sha: k.sha, reason: k.reason });
  }
  for (const e of report.errors) {
    // No jf or no server: the commit stays unacked and is retried later.
    if (JF_UNAVAILABLE.has(e.reason)) {
      log.debug("upload deferred: jf unavailable", {
        root: e.root,
        sha: e.sha,
        cid: e.conversation_id,
        reason: e.reason,
      });
      continue;
    }
    // Anonymous upload refused: WARN, not ERROR (an ERROR makes a log chunk due).
    const write = e.reason === ANON_DENIED ? log.warn : log.error;
    write("upload failed", {
      root: e.root,
      sha: e.sha,
      cid: e.conversation_id,
      target: e.target,
      error: e.error,
    });
  }
  const evidence = report.evidence || emptyEvidence();
  log.info("publish done", {
    commits: report.commits.length,
    uploaded: report.published.length,
    skipped: report.skipped.length,
    errors: report.errors.length,
    evidenceDone: evidence.done.length,
    evidenceRetried: evidence.retried.length,
    evidenceFailed: evidence.failed.length,
    evidenceSkipped: evidence.skipped.length,
    durMs,
  });
}

async function main() {
  installPublishShutdown();
  if (!acquirePublishLock()) return 0;
  try {
    const t0 = Date.now();
    log.debug("publish started");
    const report = runPublishWorker();
    logReport(report, Date.now() - t0);
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
    return report.errors && report.errors.length ? 1 : 0;
  } finally {
    releasePublishLock();
  }
}

if (isMainEntry(import.meta.url)) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      log.error("publish crashed", { error: String(err) });
      process.stderr.write(String(err) + "\n");
      process.exit(1);
    },
  );
}

// Retention for the process-evidence DB. One limit, `retentionDays`:
//
// - A session expires when its newest hooks_events row is older than the
//   limit. Its events and file edits are deleted together, so a push after
//   that is no longer matched to it.
// - Events with no session id can never be read back; they expire by age.
// - A watched repo with no file edits left is dropped with its tips and its
//   recorded session uploads. The next agent write re-adds it with a fresh
//   tip snapshot.
// - Acked commits are kept (they are tiny): an expired ack lets a later scan
//   upload the commit again, overwriting or duplicating its evidence. They go
//   only when the repo's folder is gone, with its tips and file edits.
// - Finished commit evidence (done / failed / skipped) on an ack older than
//   the limit is shrunk: its JSON and due time are cleared, its status kept.
//   Pending evidence is never touched.
//
// The watcher runs this (it is a singleton), so two prunes never overlap.
// Deletes run in small transactions so hooks never wait near busy_timeout.

import path from "node:path";

import fs from "node:fs";

import { loadAgentsConfig } from "../../../core/agents-config.mjs";
import { createLogger } from "../../../core/logger.mjs";
import { defaultDbPath } from "../data-paths.mjs";
import { openDb, withTx } from "./db.mjs";

const log = createLogger("pe-prune", { scope: "processEvidence" });

const DAY_MS = 24 * 60 * 60 * 1000;
const STATE_KEY = "prune_state";
const SESSION_BATCH = 100;
const ROW_BATCH = 2000;
// VACUUM only when most of a sizeable file is free pages.
const VACUUM_MIN_FREE_BYTES = 16 * 1024 * 1024;

export const PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000;

function runInBatches(db, sql, ...args) {
  const stmt = db.prepare(sql);
  let total = 0;
  for (;;) {
    const n = withTx(db, () => stmt.run(...args, ROW_BATCH).changes);
    total += n;
    if (n < ROW_BATCH) return total;
  }
}

function pruneSessions(db, cutoff) {
  const expired = db
    .prepare(
      "SELECT session_id FROM hooks_events WHERE session_id IS NOT NULL " +
        "GROUP BY session_id HAVING MAX(received_at_ms) < ?",
    )
    .all(cutoff)
    .map((r) => r.session_id);
  const delEdits = db.prepare("DELETE FROM file_edits WHERE session_id = ?");
  const delEvents = db.prepare(
    "DELETE FROM hooks_events WHERE session_id = ? AND received_at_ms < ?",
  );
  const newest = db.prepare(
    "SELECT MAX(received_at_ms) AS at FROM hooks_events WHERE session_id = ?",
  );
  const out = { sessions: 0, edits: 0, events: 0 };
  for (let i = 0; i < expired.length; i += SESSION_BATCH) {
    withTx(db, () => {
      for (const sid of expired.slice(i, i + SESSION_BATCH)) {
        // An event may have arrived since the SELECT; a session that is no
        // longer expired keeps its file edits too.
        if (newest.get(sid).at >= cutoff) continue;
        out.sessions++;
        out.edits += delEdits.run(sid).changes;
        // The cutoff keeps an event that arrived after the SELECT.
        out.events += delEvents.run(sid, cutoff).changes;
      }
    });
  }
  return out;
}

function pruneRepos(db, exists) {
  const roots = db
    .prepare("SELECT repo_root FROM watched_repos")
    .all()
    .map((r) => r.repo_root);
  const unused = db.prepare(
    "DELETE FROM watched_repos WHERE repo_root = ? AND (? OR NOT EXISTS " +
      "(SELECT 1 FROM file_edits WHERE repo_root IN (?, ?)))",
  );
  const delTips = db.prepare("DELETE FROM remote_ref_tips WHERE repo_root = ?");
  const delUploads = db.prepare(
    "DELETE FROM commit_session_uploads WHERE repo_root = ?",
  );
  const delAcks = db.prepare("DELETE FROM acked_commits WHERE repo_root = ?");
  const delEdits = db.prepare(
    "DELETE FROM file_edits WHERE repo_root IN (?, ?)",
  );
  const out = { repos: 0, acks: 0 };
  for (const root of roots) {
    const gone = !exists(root);
    // A watched root is stored as git printed it (C:/x on Windows), while
    // FileEdits stores roots through path.resolve (C:\x there). Match both.
    const editsRoot = path.resolve(root);
    withTx(db, () => {
      if (!unused.run(root, gone ? 1 : 0, root, editsRoot).changes) return;
      out.repos++;
      delTips.run(root);
      // A re-watched repo starts from a fresh tip snapshot, so its unacked
      // commits are not uploaded again.
      delUploads.run(root);
      if (!gone) return;
      out.acks += delAcks.run(root).changes;
      delEdits.run(root, editsRoot);
    });
  }
  return out;
}

// Finished evidence keeps its status; its JSON (session list, last error)
// and due time go once the ack is past the limit. Pending rows are never
// touched: the attempt cap ends them.
function shrinkEvidence(db, cutoff) {
  return runInBatches(
    db,
    "UPDATE acked_commits SET commit_sessions_evidence_json = NULL, " +
      "commit_sessions_evidence_next_attempt_ms = NULL " +
      "WHERE rowid IN (SELECT rowid FROM acked_commits " +
      "WHERE commit_sessions_evidence_status IN ('done', 'failed', 'skipped') " +
      "AND acked_at_ms < ? AND (commit_sessions_evidence_json IS NOT NULL " +
      "OR commit_sessions_evidence_next_attempt_ms IS NOT NULL) LIMIT ?)",
    cutoff,
  );
}

function reclaimSpace(db) {
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  const pageSize = db.prepare("PRAGMA page_size").get().page_size;
  const pages = db.prepare("PRAGMA page_count").get().page_count;
  const free = db.prepare("PRAGMA freelist_count").get().freelist_count;
  if (free * 2 < pages || free * pageSize < VACUUM_MIN_FREE_BYTES) return false;
  db.exec("VACUUM");
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  return true;
}

/**
 * Delete expired sessions and unused repos, shrink finished evidence (see the header).
 * @returns {{sessions, edits, events, orphanEvents, repos, acks, evidenceCleared, vacuumed}}
 */
export function pruneDb(db, opts = {}) {
  const days = opts.retentionDays;
  const now = opts.now ?? Date.now();
  const exists = opts.exists || fs.existsSync;
  const cutoff = now - days * DAY_MS;
  const report = pruneSessions(db, cutoff);
  report.orphanEvents = runInBatches(
    db,
    "DELETE FROM hooks_events WHERE id IN (SELECT id FROM hooks_events " +
      "WHERE session_id IS NULL AND received_at_ms < ? LIMIT ?)",
    cutoff,
  );
  Object.assign(report, pruneRepos(db, exists));
  report.evidenceCleared = shrinkEvidence(db, cutoff);
  report.vacuumed = reclaimSpace(db);
  return report;
}

export function lastPruneMs(db) {
  const row = db.prepare("SELECT value FROM kv WHERE key = ?").get(STATE_KEY);
  try {
    const at = JSON.parse(row?.value ?? "null")?.last_run_ms;
    return Number.isFinite(at) ? at : 0;
  } catch {
    return 0;
  }
}

function saveLastPrune(db, at) {
  db.prepare(
    `INSERT INTO kv (key, value, updated_at_ms) VALUES (?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET
       value = excluded.value, updated_at_ms = excluded.updated_at_ms`,
  ).run(STATE_KEY, JSON.stringify({ last_run_ms: at }), at);
}

/** Prune the default DB with the configured retention and record the run. */
export function runPrune(opts = {}) {
  const db = openDb(opts.dbPath || defaultDbPath());
  const retentionDays =
    opts.retentionDays ?? loadAgentsConfig().processEvidence.retentionDays;
  const now = opts.now ?? Date.now();
  const t0 = performance.now();
  const report = pruneDb(db, { ...opts, retentionDays, now });
  saveLastPrune(db, now);
  const kv = {
    retentionDays,
    ...report,
    ms: Math.round(performance.now() - t0),
  };
  const deleted =
    report.events +
    report.orphanEvents +
    report.edits +
    report.repos +
    report.acks +
    report.evidenceCleared;
  if (deleted || report.vacuumed) log.info("pruned", kv);
  else log.debug("pruned", kv);
  return report;
}

/**
 * Watcher hook: run the prune when the last run (kept in kv, so restarts
 * don't repeat it) is at least intervalMs old. Never throws.
 */
export function createPruneCheck(opts = {}) {
  const intervalMs = opts.intervalMs ?? PRUNE_INTERVAL_MS;
  const prune = opts.prune || runPrune;
  const now = opts.now || Date.now;
  const lastRun =
    opts.lastRun || (() => lastPruneMs(openDb(opts.dbPath || defaultDbPath())));
  let nextMs = null;
  return () => {
    const t = now();
    try {
      if (nextMs == null) nextMs = lastRun() + intervalMs;
      if (t < nextMs) return null;
      nextMs = t + intervalMs;
      return prune();
    } catch (exc) {
      nextMs = t + intervalMs;
      log.warn("prune failed", { error: String(exc) });
      return null;
    }
  };
}

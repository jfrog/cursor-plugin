// Signed commit evidence queue. State lives on the commit's acked_commits row:
//
// - commit_sessions_evidence_status: NULL | pending | done | failed | skipped
// - commit_sessions_evidence_next_attempt_ms: due time while pending
// - commit_sessions_evidence_json: { attempts, lastError, sessions: [{ cid, uri, sha256 }], predicate? }
//   `predicate` is built when the tarballs upload (after-push.mjs), from
//   the same events. Rows without one build it at each attempt.
//
// watched.ack() enqueues (status pending, due now). The publish worker drains
// due rows with pullCommitSessionsEvidenceQueue(); the watcher spawns the
// worker when hasDueEvidence() finds one. Each attempt:
//
// 1. Prepare: resolve the upload target, ensure the signing key, take the
//    stored predicate (or build it) and write it to a temp file. A failure
//    costs an attempt.
// 2. Claim: one UPDATE sets attempts + 1, lastError null and the next due
//    time, so a crash from here on waits out the backoff.
// 3. createEvidence (`jf evd create`), synchronously.
// 4. The very next statement records the result: done, or lastError
//    (failed on the last attempt).
// 5. Temp cleanup and logging.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createLogger } from "../../../core/logger.mjs";
import { JF_UNAVAILABLE } from "../artifactory/jf.mjs";
import { EVIDENCE_STATUS } from "./status.mjs";

const log = createLogger("pe-evidence", { scope: "processEvidence" });

export { EVIDENCE_STATUS };

/** Delay after attempt n (index n - 1), measured from that attempt. */
export const RETRY_DELAYS_MS = Object.freeze([
  60e3, 120e3, 300e3, 900e3, 1800e3, 3600e3, 7200e3, 14400e3, 28800e3,
]);

export const MAX_ATTEMPTS = RETRY_DELAYS_MS.length + 1;

/** Skip reason: the Evidence service rejects anonymous and basic auth. */
export const EVIDENCE_NEEDS_SERVER = "evidence_needs_server";

const MAX_ERROR = 300;

const WHERE_ROW = "WHERE repo_root = ? AND commit_sha = ?";

/**
 * True when a pending row is due. The literal 'pending' lets SQLite use the
 * partial index acked_commits_sessions_evidence_due.
 * @param {import("node:sqlite").DatabaseSync} db
 * @param {number} [now]
 */
export function hasDueEvidence(db, now = Date.now()) {
  return Boolean(
    db
      .prepare(
        "SELECT 1 FROM acked_commits " +
          "WHERE commit_sessions_evidence_status = 'pending' " +
          "AND commit_sessions_evidence_next_attempt_ms <= ? LIMIT 1",
      )
      .get(now),
  );
}

function parseState(text) {
  try {
    const s = JSON.parse(text || "null");
    if (s && typeof s === "object") return s;
  } catch {
    /* fall through */
  }
  return {};
}

function tail(s) {
  const t = String(s || "").trim();
  return t.length > MAX_ERROR ? "…" + t.slice(-MAX_ERROR) : t || undefined;
}

function errorInfo(reason, error, status) {
  return {
    reason,
    ...(status != null && { status }),
    ...(tail(error) && { error: tail(error) }),
  };
}

function statements(db) {
  const prep = (sql) => db.prepare(sql);
  return {
    due: prep(
      "SELECT repo_root, commit_sha, commit_sessions_evidence_json AS json " +
        "FROM acked_commits WHERE commit_sessions_evidence_status = 'pending' " +
        "AND commit_sessions_evidence_next_attempt_ms <= ? " +
        "ORDER BY commit_sessions_evidence_next_attempt_ms, commit_sha",
    ),
    claim: prep(
      "UPDATE acked_commits SET commit_sessions_evidence_json = ?, " +
        "commit_sessions_evidence_next_attempt_ms = ? " +
        WHERE_ROW +
        " AND commit_sessions_evidence_status = 'pending'",
    ),
    done: prep(
      "UPDATE acked_commits SET commit_sessions_evidence_status = 'done', " +
        "commit_sessions_evidence_next_attempt_ms = NULL, " +
        "commit_sessions_evidence_json = " +
        "json_remove(commit_sessions_evidence_json, '$.sessions', '$.predicate') " +
        WHERE_ROW,
    ),
    retry: prep(
      "UPDATE acked_commits SET commit_sessions_evidence_json = " +
        "json_set(commit_sessions_evidence_json, '$.lastError', json(?)) " +
        WHERE_ROW,
    ),
    failedJson: prep(
      "UPDATE acked_commits SET commit_sessions_evidence_status = 'failed', " +
        "commit_sessions_evidence_next_attempt_ms = NULL, " +
        "commit_sessions_evidence_json = ? " +
        WHERE_ROW,
    ),
    failed: prep(
      "UPDATE acked_commits SET commit_sessions_evidence_status = 'failed', " +
        "commit_sessions_evidence_next_attempt_ms = NULL, " +
        "commit_sessions_evidence_json = " +
        "json_set(commit_sessions_evidence_json, '$.lastError', json(?)) " +
        WHERE_ROW,
    ),
    skipped: prep(
      "UPDATE acked_commits SET commit_sessions_evidence_status = 'skipped', " +
        "commit_sessions_evidence_next_attempt_ms = NULL, " +
        "commit_sessions_evidence_json = ? " +
        WHERE_ROW,
    ),
  };
}

// Resolve once per drain: every row in one run goes to the same server.
function once(fn) {
  let done = false;
  let value;
  return () => {
    if (!done) {
      done = true;
      try {
        value = fn();
      } catch (exc) {
        value = { ok: false, error: String(exc) };
      }
    }
    return value;
  };
}

/**
 * Step 1 of an attempt. Returns { dest, keyPath, predicatePath }, { skip }
 * or { fail: { reason, error? } }. ctx.tmpDir is set as soon as it exists
 * so the caller can remove it.
 */
function prepare(row, state, deps, ctx) {
  const dest = deps.target();
  if (!dest || dest.ok === false || !dest.mode) {
    return {
      fail: errorInfo(dest?.reason || "no_server", dest?.error || "no target"),
    };
  }
  if (dest.mode === "url") return { skip: EVIDENCE_NEEDS_SERVER };
  const key = deps.key();
  if (!key || !key.ok || !key.keyPath) {
    return {
      fail: errorInfo(key?.reason || "key_failed", key?.error || "no key"),
    };
  }
  try {
    const stored = state.predicate;
    const predicate =
      stored && typeof stored === "object"
        ? stored
        : deps.buildPredicate({
            root: row.repo_root,
            sha: row.commit_sha,
            sessions: Array.isArray(state.sessions) ? state.sessions : [],
          });
    ctx.tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pe-evidence-"));
    const predicatePath = path.join(ctx.tmpDir, "predicate.json");
    fs.writeFileSync(predicatePath, JSON.stringify(predicate), {
      mode: 0o600,
    });
    return { dest, keyPath: key.keyPath, predicatePath };
  } catch (exc) {
    return { fail: errorInfo("predicate_failed", String(exc)) };
  }
}

/** Step 3: run createEvidence; a throw or a malformed result is a failure. */
function runCreate(createEvidence, args) {
  let res;
  try {
    res = createEvidence(args);
  } catch (exc) {
    return { ok: false, fail: errorInfo("evidence_failed", String(exc)) };
  }
  if (res && res.ok) return { ok: true, fail: null };
  return {
    ok: false,
    fail: errorInfo(res?.reason || "evidence_failed", res?.error, res?.status),
  };
}

function logRetry(kv) {
  const quiet = JF_UNAVAILABLE.has(kv.reason);
  (quiet ? log.debug : log.warn)("evidence retry", kv);
}

/**
 * Create signed evidence for every due pending commit. Every dependency is
 * injected and synchronous:
 *
 * - resolveTarget() → { mode: "server", serverId, artifactoryBaseUrl }
 *   | { mode: "url", url, env, artifactoryBaseUrl }
 *   | { ok: false, reason?, error? } (or a throw): a failed attempt.
 *   Called at most once per drain; mode "url" (anonymous) skips the row.
 * - ensureKey() → { ok, keyPath, error?, reason? }. Called at most once per drain.
 * - buildPredicate({ root, sha, sessions }) → predicate object (may throw).
 *   Called only for a row with no stored `predicate` (queued before
 *   uploads built it, or the upload-time build failed).
 *   sessions: [{ cid, uri, sha256 }] from the row.
 * - createEvidence({ sha, predicatePath, keyPath, dest })
 *   → { ok, status, error?, reason? }; reason jf_missing | no_server |
 *   evidence_denied | evidence_failed. dest is the resolveTarget() result.
 *
 * @param {{
 *   db: import("node:sqlite").DatabaseSync,
 *   now?: number,
 *   resolveTarget: () => object,
 *   ensureKey: () => { ok: boolean, keyPath?: string, error?: string },
 *   buildPredicate: (a: { root: string, sha: string, sessions: object[] }) => object,
 *   createEvidence: (a: object) => { ok: boolean, status?: number|null, error?: string, reason?: string },
 * }} opts
 * @returns {{ done: object[], retried: object[], failed: object[], skipped: object[] }}
 *   entries are { root, sha, attempt, … }
 */
export function pullCommitSessionsEvidenceQueue(opts) {
  const { db, buildPredicate, createEvidence } = opts;
  const now = opts.now ?? Date.now();
  const out = { done: [], retried: [], failed: [], skipped: [] };
  const stmt = statements(db);
  const rows = stmt.due.all(now);
  if (!rows.length) return out;
  const deps = {
    target: once(opts.resolveTarget),
    key: once(opts.ensureKey),
    buildPredicate,
  };
  for (const row of rows) {
    const root = row.repo_root;
    const sha = row.commit_sha;
    const state = parseState(row.json);
    const sessions = Array.isArray(state.sessions) ? state.sessions : [];
    const prior = Number(state.attempts) || 0;
    const attempt = prior + 1;

    // A crash after claiming the last attempt left it pending.
    if (prior >= MAX_ATTEMPTS) {
      stmt.failed.run(JSON.stringify(errorInfo("interrupted")), root, sha);
      log.error("evidence failed", {
        sha,
        root,
        reason: "interrupted",
        attempts: prior,
      });
      out.failed.push({ root, sha, attempt: prior, reason: "interrupted" });
      continue;
    }

    const last = attempt >= MAX_ATTEMPTS;
    const delay =
      RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length) - 1];
    const nextMs = now + delay;
    const claimed = JSON.stringify({
      ...state,
      attempts: attempt,
      lastError: null,
    });
    const ctx = { tmpDir: null };
    let fail = null;
    let ms = 0;
    try {
      const prep = prepare(row, state, deps, ctx);
      if (prep.skip) {
        stmt.skipped.run(
          JSON.stringify({
            attempts: prior,
            lastError: null,
            reason: prep.skip,
          }),
          root,
          sha,
        );
        log.info("evidence skipped", { sha, root, reason: prep.skip });
        out.skipped.push({ root, sha, attempt: prior, reason: prep.skip });
        continue;
      }
      if (prep.fail) {
        // Nothing was sent: claim and record the failure in one statement.
        fail = prep.fail;
        const failedJson = JSON.stringify({
          ...state,
          attempts: attempt,
          lastError: fail,
        });
        if (last) stmt.failedJson.run(failedJson, root, sha);
        else stmt.claim.run(failedJson, nextMs, root, sha);
      } else {
        if (!stmt.claim.run(claimed, nextMs, root, sha).changes) continue;
        const t0 = performance.now();
        const res = runCreate(createEvidence, {
          sha,
          predicatePath: prep.predicatePath,
          keyPath: prep.keyPath,
          dest: prep.dest,
        });
        // Record the result before anything else (crash window).
        if (res.ok) stmt.done.run(root, sha);
        else
          (last ? stmt.failed : stmt.retry).run(
            JSON.stringify(res.fail),
            root,
            sha,
          );
        ms = Math.round(performance.now() - t0);
        fail = res.fail;
      }
    } finally {
      if (ctx.tmpDir) fs.rmSync(ctx.tmpDir, { recursive: true, force: true });
    }

    if (!fail) {
      log.info("evidence created", {
        sha,
        root,
        sessions: sessions.length,
        attempt,
        ms,
      });
      out.done.push({ root, sha, attempt });
    } else if (last) {
      log.error("evidence failed", {
        sha,
        root,
        reason: fail.reason,
        attempts: attempt,
        error: tail(fail.error),
      });
      out.failed.push({ root, sha, attempt, reason: fail.reason });
    } else {
      logRetry({
        sha,
        root,
        reason: fail.reason,
        attempt,
        nextInMs: delay,
        error: tail(fail.error),
      });
      out.retried.push({
        root,
        sha,
        attempt,
        reason: fail.reason,
        nextAttemptMs: nextMs,
      });
    }
  }
  return out;
}

import { WatchedRepos } from "../storage/watched-repos.mjs";
import {
  publishCommitSessions,
  uploadCommitSession,
} from "../artifactory/commit-session.mjs";
import { resolveUploadTarget } from "../artifactory/jf.mjs";
import { buildCommitPredicate } from "../evidence/predicate.mjs";
import { createLogger } from "../../../core/logger.mjs";

const log = createLogger("pe-evidence", { scope: "processEvidence" });

/**
 * Upload one commit-session tarball per pushed commit and matched conversation.
 */
export function publishOnPushes(opts) {
  opts = opts || {};
  const publish = opts.publishCommitSessions || publishCommitSessions;
  const report = {
    commits: opts.commits || [],
    published: [],
    skipped: [],
    errors: [],
  };
  for (const commit of opts.commits || []) {
    const sessionIds = (commit.session_ids || []).filter(Boolean);
    if (!sessionIds.length) {
      report.skipped.push({
        root: commit.root,
        sha: commit.sha,
        reason: "no_matching_sessions",
      });
      continue;
    }
    let result;
    try {
      result = publish([commit], {
        dryRun: Boolean(opts.dryRun),
        repo: opts.repo,
        sessionBuilder: opts.sessionBuilder,
        upload: opts.upload,
        uploads: opts.uploads,
      });
    } catch (exc) {
      report.errors.push({
        sha: commit.sha,
        root: commit.root,
        error: String(exc),
      });
      continue;
    }
    for (const err of result.errors || []) {
      report.errors.push({
        sha: err.sha || commit.sha,
        root: commit.root,
        conversation_id: err.conversation_id,
        target: err.target,
        error: err.error,
        ...(err.reason && { reason: err.reason }),
      });
    }
    const uploaded = result.published || [];
    if (uploaded.length) {
      report.published.push({
        sha: commit.sha,
        root: commit.root,
        conversation_ids: uploaded.map((row) => row.conversation_id),
        artifact: uploaded.length === 1 ? uploaded[0].artifact : null,
        artifacts: uploaded.map((row) => row.artifact),
        sessions: uploaded.map((row) => ({
          cid: row.conversation_id,
          artifact: row.artifact,
          sha256: row.sha256,
        })),
        dry_run: Boolean(opts.dryRun),
      });
    } else if (!(result.errors || []).length) {
      report.skipped.push({
        root: commit.root,
        sha: commit.sha,
        reason:
          (result.skipped[0] && result.skipped[0].reason) ||
          "no_matching_sessions",
      });
    }
  }
  return report;
}

function groupByPush(commits) {
  const groups = [];
  const index = new Map();
  for (const commit of commits || []) {
    const key = [
      commit.root || "",
      commit.ref || "",
      commit.pushNew || commit.new || "",
    ].join("\0");
    let group = index.get(key);
    if (!group) {
      group = [];
      index.set(key, group);
      groups.push(group);
    }
    group.push(commit);
  }
  return groups;
}

function commitFailed(commit, one) {
  return (one.errors || []).some(
    (err) => (err.sha || commit.sha) === commit.sha,
  );
}

/**
 * Memoize a target resolver; a throw is not cached, so the next call retries.
 * @param {() => object} resolve
 */
export function onceTarget(resolve) {
  let dest = null;
  return () => dest || (dest = resolve());
}

/** `<artifactoryBaseUrl>/<target>` with exactly one `/` between them. */
export function artifactUri(baseUrl, target) {
  const path = String(target || "").replace(/^\/+/, "");
  return String(baseUrl || "").replace(/\/+$/, "") + "/" + path;
}

let loggedNoBaseUrl = false;

/**
 * Evidence sessions for a fully uploaded commit: one `{ cid, uri, sha256 }`
 * per uploaded tarball. Empty when any upload lacks a sha256, or when the
 * target has no Artifactory URL (JF_SERVER names a server missing from
 * `jf config show`), since a uri must be absolute.
 * target() is the destination the tarballs went to (already resolved).
 */
function evidenceSessions(one, target) {
  const rows = (one.published || []).flatMap((p) => p.sessions || []);
  if (!rows.length || rows.some((row) => !row.sha256)) return [];
  let base = "";
  try {
    base = target().artifactoryBaseUrl || "";
  } catch {
    /* treated like a missing URL below */
  }
  if (!base) {
    if (!loggedNoBaseUrl) {
      loggedNoBaseUrl = true;
      log.debug("evidence not queued", { reason: "no_artifactory_url" });
    }
    return [];
  }
  return rows.map((row) => ({
    cid: row.cid,
    uri: artifactUri(base, row.artifact),
    sha256: row.sha256,
  }));
}

/**
 * The commit's predicate, built right after its tarballs uploaded and stored
 * with the queued evidence. Every attempt then signs what the tarballs hold,
 * not events recorded later, and a retry needs no git checkout. A failure
 * here is not an error: the evidence step builds the predicate itself.
 */
function uploadTimePredicate(commit, sessions, opts) {
  const build = opts.buildPredicate || buildCommitPredicate;
  try {
    return build({
      root: commit.root,
      sha: commit.sha,
      sessions,
      dbPath: opts.dbPath,
    });
  } catch (exc) {
    log.debug("predicate left to the evidence step", {
      sha: commit.sha,
      root: commit.root,
      error: String(exc),
    });
    return null;
  }
}

function ackOutcome(one) {
  if ((one.published || []).length) return "uploaded";
  const reason = one.skipped && one.skipped[0] && one.skipped[0].reason;
  return reason || "no_matching_sessions";
}

/**
 * Detect unacked pushes, upload outside the file lock, and ack.
 * A push tip advances only when every commit in that push is done.
 * `pending` is true when at least one commit was left for a later run.
 * A commit whose sessions all uploaded (empty-timeline skips aside) is
 * acked with `evidenceSessions`, which queues its signed evidence.
 * opts.resolveTarget: upload destination, resolved once on first use
 * (default resolveUploadTarget); its artifactoryBaseUrl prefixes each uri.
 * opts.buildPredicate / opts.dbPath: build the commit's predicate for
 * `evidencePredicate` (default buildCommitPredicate on the default DB).
 */
export function publishDetected(opts) {
  opts = opts || {};
  const fileEdits = opts.fileEdits;
  const watched = opts.watched || new WatchedRepos(undefined, { fileEdits });
  let commits = [];
  if (Array.isArray(opts.commits)) {
    commits = opts.commits;
  } else if (typeof watched.detectPushes === "function") {
    commits =
      watched.detectPushes({
        persist: !opts.dryRun,
        fileEdits,
        logMatches: true,
      }) || [];
  }
  const report = {
    commits,
    published: [],
    skipped: [],
    errors: [],
    pending: false,
  };
  if (opts.dryRun) return report;

  const target = onceTarget(opts.resolveTarget || resolveUploadTarget);
  const upload =
    opts.upload ||
    ((info) =>
      uploadCommitSession(info.tgzPath, info.target, { dest: target() }));
  // Sessions that uploaded on an earlier run of an unacked commit; a retry
  // skips them (a repo without Overwrite refuses a second PUT with 403).
  const uploads =
    typeof watched.uploadedSession === "function"
      ? {
          get: (root, sha, cid) => watched.uploadedSession(root, sha, cid),
          record: (row) => watched.recordUploadedSession(row),
        }
      : null;
  let pending = false;
  // A ref's push groups arrive in reflog order. Once a group is left
  // incomplete, later groups of the same ref wait for a retry run: a later
  // group's full ack would move the tip past the failed push, whose commits
  // would then never be detected again.
  const blockedRefs = new Set();
  for (const group of groupByPush(commits)) {
    const refKey = (group[0].root || "") + "\0" + (group[0].ref || "");
    if (blockedRefs.has(refKey)) {
      pending = true;
      continue;
    }
    const done = [];
    for (const commit of group) {
      const one = publishOnPushes({
        commits: [commit],
        publishCommitSessions: opts.publishCommitSessions,
        sessionBuilder: opts.sessionBuilder,
        upload,
        uploads,
        repo: opts.repo,
      });
      report.published.push(...one.published);
      report.skipped.push(...one.skipped);
      report.errors.push(...one.errors);
      if (commitFailed(commit, one)) continue;
      if (!one.published.length && !one.skipped.length) continue;
      commit.outcome = ackOutcome(one);
      if (commit.outcome === "uploaded") {
        // Same destination the tarballs went to (already resolved by upload).
        const sessions = evidenceSessions(one, target);
        if (sessions.length) {
          commit.evidenceSessions = sessions;
          const predicate = uploadTimePredicate(commit, sessions, opts);
          if (predicate) commit.evidencePredicate = predicate;
        }
      }
      done.push(commit);
      if (typeof watched.ack === "function") {
        // The write that records the last SHA also advances the tip, so a
        // crash cannot leave every SHA published while the tip stays put.
        if (done.length === group.length) watched.ack(done);
        else watched.ack([commit], { shasOnly: true });
      }
    }
    if (done.length !== group.length) {
      blockedRefs.add(refKey);
      pending = true;
    }
  }
  report.pending = pending;
  return report;
}

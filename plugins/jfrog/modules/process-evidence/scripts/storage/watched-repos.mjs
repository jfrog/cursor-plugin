import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

import { defaultDbPath } from "../data-paths.mjs";
import { openDb, withTx } from "./db.mjs";
import {
  detectPushesForRepo,
  snapshotRemoteTips,
} from "../git/push-detect.mjs";
import { FileEdits } from "./file-edits.mjs";
import { EVIDENCE_STATUS } from "../evidence/status.mjs";
import { createLogger } from "../../../core/logger.mjs";
import { backgroundGitEnv } from "../git/git-env.mjs";

const log = createLogger("pe-repos", { scope: "processEvidence" });
const evidenceLog = createLogger("pe-evidence", { scope: "processEvidence" });

// Debug lines list at most this many files of an unmatched commit.
const MAX_LOGGED_FILES = 50;
const MAX_STDERR = 300;
const MAX_LOGGED_DECISIONS = 1000;

// root\0sha of commits whose match decision this process already logged.
const loggedDecisions = new Set();

function firstDecision(root, sha) {
  const key = root + "\0" + sha;
  if (loggedDecisions.has(key)) return false;
  if (loggedDecisions.size >= MAX_LOGGED_DECISIONS) loggedDecisions.clear();
  loggedDecisions.add(key);
  return true;
}

export function defaultWatchedReposPath() {
  if (process.env.WATCHED_REPOS) return path.resolve(process.env.WATCHED_REPOS);
  return defaultDbPath();
}

const STATUS_CHUNK = 200;

/**
 * Repo-relative paths among relPaths with staged, unstaged or untracked
 * changes. Returns null when git fails, so the caller can keep everything.
 */
// Live checkouts of a repo: the main one and every linked worktree whose
// folder still exists. Falls back to the root alone if git can't list them.
export function checkoutsOf(root) {
  let out;
  try {
    out = spawnSync("git", ["-C", root, "worktree", "list", "--porcelain"], {
      encoding: "utf8",
      env: backgroundGitEnv(),
      timeout: 10_000,
    });
  } catch {
    return [root];
  }
  if (out.status !== 0) return [root];
  const checkouts = [];
  for (const block of (out.stdout || "").split("\n\n")) {
    const lines = block.split("\n");
    const wt = lines.find((l) => l.startsWith("worktree "));
    if (!wt || lines.includes("bare")) continue;
    const dir = wt.slice("worktree ".length);
    if (fs.existsSync(dir)) checkouts.push(dir);
  }
  return checkouts.length ? checkouts : [root];
}

/**
 * Paths among relPaths that are dirty or untracked in any checkout of the
 * repo, so an edit still open in another worktree isn't forgotten. null if a
 * status call fails.
 */
export function dirtyPaths(root, relPaths) {
  const dirty = new Set();
  for (const checkout of checkoutsOf(root)) {
    const one = checkoutDirtyPaths(checkout, relPaths);
    if (!one) return null;
    for (const p of one) dirty.add(p);
  }
  return dirty;
}

export function checkoutDirtyPaths(root, relPaths) {
  const dirty = new Set();
  for (let i = 0; i < relPaths.length; i += STATUS_CHUNK) {
    const chunk = relPaths.slice(i, i + STATUS_CHUNK);
    let out;
    try {
      out = spawnSync(
        "git",
        [
          "-C",
          root,
          "status",
          "--porcelain=v1",
          "-z",
          "--untracked-files=all",
          "--",
          ...chunk,
        ],
        { encoding: "utf8", env: backgroundGitEnv(), timeout: 10_000 },
      );
    } catch {
      return null;
    }
    if (out.status !== 0) {
      log.debug("git status failed", {
        root,
        status: out.status,
        error: out.error?.code,
        stderr: String(out.stderr || "")
          .trim()
          .slice(0, MAX_STDERR),
      });
      return null;
    }
    // Entries are "XY path\0"; a rename or copy adds its source as "path\0".
    const parts = (out.stdout || "").split("\0");
    for (let j = 0; j < parts.length; j++) {
      const entry = parts[j];
      if (entry.length < 4) continue;
      dirty.add(entry.slice(3));
      if (entry[0] === "R" || entry[0] === "C") dirty.add(parts[++j]);
    }
  }
  return dirty;
}

// HEAD reflog entries read per checkout when looking for fresh commits.
const REFLOG_DEPTH = 20;
// A reflog subject written by `git commit`, --amend and the initial commit.
const COMMIT_SUBJECT = /^commit(?: \([^)]*\))?:/;

/**
 * Repo-relative paths touched by the commits made in `root` since `sinceMs`,
 * read from the HEAD reflog newest first. Stops at the first older entry or
 * any HEAD move other than a commit (checkout, reset, pull, merge,
 * cherry-pick, rebase, revert): a file that move put back to HEAD was not
 * committed by the agent. Null if git fails.
 */
export function checkoutCommittedPaths(root, sinceMs) {
  let out;
  try {
    out = spawnSync(
      "git",
      [
        "-c",
        "core.quotePath=false",
        "-C",
        root,
        "log",
        "-g",
        "--date=unix",
        "--format=%x1e%gd%x09%gs",
        "--name-only",
        "-n",
        String(REFLOG_DEPTH),
        "HEAD",
        "--",
      ],
      { encoding: "utf8", env: backgroundGitEnv(), timeout: 10_000 },
    );
  } catch {
    return null;
  }
  if (out.status !== 0) {
    log.debug("git reflog failed", {
      root,
      status: out.status,
      error: out.error?.code,
      stderr: String(out.stderr || "")
        .trim()
        .slice(0, MAX_STDERR),
    });
    return null;
  }
  const committed = new Set();
  // Entries are "\x1eHEAD@{<unix secs>}\t<subject>\n\n<file>\n…".
  for (const entry of (out.stdout || "").split("\x1e").slice(1)) {
    const [head, ...files] = entry.split("\n");
    const m = /@\{(\d+)\}\t(.*)$/.exec(head);
    if (!m || Number(m[1]) * 1000 < sinceMs) break;
    if (!COMMIT_SUBJECT.test(m[2])) break;
    for (const f of files) if (f) committed.add(f);
  }
  return committed;
}

// "<sid8>:<n>,…": how many of the commit's files each matched session
// edited, so a session tied in by one stray file stands out.
function sessionFileCounts(fileEdits, root, files) {
  if (typeof fileEdits.sessionIdsFor !== "function") return undefined;
  const counts = new Map();
  for (const rel of files || []) {
    for (const cid of new Set(fileEdits.sessionIdsFor(root, rel))) {
      if (skipCid(cid)) continue;
      counts.set(cid, (counts.get(cid) || 0) + 1);
    }
  }
  return [...counts]
    .map(([cid, n]) => String(cid).slice(0, 8) + ":" + n)
    .join(",");
}

/**
 * Evidence columns for an acked commit: pending (due now) only for outcome
 * "uploaded" with at least one entry in commit.evidenceSessions. Anything
 * else, including "uploaded" with no sessions, gets NULLs: no evidence.
 */
function evidenceColumns(commit, now) {
  const sessions = commit.evidenceSessions;
  if (commit.outcome !== "uploaded" || !Array.isArray(sessions)) {
    return [null, null, null];
  }
  if (!sessions.length) return [null, null, null];
  const state = {
    attempts: 0,
    lastError: null,
    sessions: sessions.map(({ cid, uri, sha256 }) => ({ cid, uri, sha256 })),
  };
  // Built when the tarballs uploaded; the evidence step signs it as is.
  const predicate = commit.evidencePredicate;
  if (predicate && typeof predicate === "object") state.predicate = predicate;
  return [EVIDENCE_STATUS.PENDING, now, JSON.stringify(state)];
}

function skipCid(cid) {
  if (!cid) return true;
  const s = String(cid);
  return s.endsWith("-probe") || s.startsWith("hook-") || s === "unknown";
}

/**
 * Repos with agent writes that the git watcher scans for pushes. State lives
 * in watched_repos / remote_ref_tips / acked_commits.
 */
export class WatchedRepos {
  constructor(filePath, opts) {
    opts = opts || {};
    this.path = filePath || defaultWatchedReposPath();
    this._snapshotRemoteTips = opts.snapshotRemoteTips || snapshotRemoteTips;
    this._detectPushesForRepo = opts.detectPushesForRepo || detectPushesForRepo;
    this._dirtyPaths = opts.dirtyPaths || dirtyPaths;
    this._fileEdits = opts.fileEdits || null;
    this.db = openDb(this.path);
  }

  _getFileEdits() {
    if (!this._fileEdits) this._fileEdits = new FileEdits();
    return this._fileEdits;
  }

  _remoteRefTips(root) {
    const tips = {};
    for (const r of this.db
      .prepare(
        "SELECT remote_ref, sha FROM remote_ref_tips WHERE repo_root = ?",
      )
      .all(root)) {
      tips[r.remote_ref] = r.sha;
    }
    return tips;
  }

  _setRemoteRefTips(root, tips) {
    const put = this.db.prepare(
      "INSERT INTO remote_ref_tips (repo_root, remote_ref, sha) VALUES (?, ?, ?) " +
        "ON CONFLICT(repo_root, remote_ref) DO UPDATE SET sha = excluded.sha",
    );
    for (const ref of Object.keys(tips || {})) put.run(root, ref, tips[ref]);
  }

  /**
   * Watch a repo. Remote tips are recorded only when the repo is first
   * watched. A repo already watched with no tips (no remote yet) keeps none:
   * detection then reads a new tracking ref's push entries from its reflog.
   * A later snapshot would record a push that happened since as already
   * on the remote, and that push would never be detected.
   */
  noteRepo(info) {
    if (!info || !info.root || !info.head) return;
    const root = info.root;
    const watched = () =>
      Boolean(
        this.db
          .prepare("SELECT 1 FROM watched_repos WHERE repo_root = ?")
          .get(root),
      );
    if (watched()) return;
    // Snapshot outside the transaction. A git call can take as long as the busy wait.
    let snapped;
    try {
      snapped = this._snapshotRemoteTips(root) || {};
    } catch {
      snapped = {};
    }
    const added = withTx(this.db, () => {
      const ins = this.db
        .prepare("INSERT OR IGNORE INTO watched_repos (repo_root) VALUES (?)")
        .run(root);
      if (ins.changes > 0 && !Object.keys(this._remoteRefTips(root)).length) {
        this._setRemoteRefTips(root, snapped);
      }
      return ins.changes > 0;
    });
    if (added) {
      log.debug("repo watched", { root, tips: Object.keys(snapped).length });
    }
  }

  /**
   * The recorded upload of one session of an unacked commit, or null.
   * @returns {{ target: string, sha256: string } | null}
   */
  uploadedSession(root, sha, cid) {
    return (
      this.db
        .prepare(
          "SELECT target, sha256 FROM commit_session_uploads " +
            "WHERE repo_root = ? AND commit_sha = ? AND session_id = ?",
        )
        .get(root, sha, cid) || null
    );
  }

  /** Record that one session of a commit uploaded; ack() drops the rows. */
  recordUploadedSession({ root, sha, cid, target, sha256 }) {
    this.db
      .prepare(
        "INSERT INTO commit_session_uploads (repo_root, commit_sha, " +
          "session_id, target, sha256, uploaded_at_ms) " +
          "VALUES (?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT (repo_root, commit_sha, session_id) DO UPDATE SET " +
          "target = excluded.target, sha256 = excluded.sha256, " +
          "uploaded_at_ms = excluded.uploaded_at_ms",
      )
      .run(root, sha, cid, target, sha256, Date.now());
  }

  repos() {
    return this.db
      .prepare("SELECT repo_root FROM watched_repos ORDER BY repo_root")
      .all()
      .map((r) => r.repo_root);
  }

  _snapshot() {
    const repos = {};
    for (const r of this.db
      .prepare("SELECT repo_root FROM watched_repos ORDER BY repo_root")
      .all()) {
      const acked = this.db
        .prepare("SELECT commit_sha FROM acked_commits WHERE repo_root = ?")
        .all(r.repo_root)
        .map((row) => row.commit_sha);
      repos[r.repo_root] = {
        remote_ref_tips: this._remoteRefTips(r.repo_root),
        acked_commits: acked,
      };
    }
    return repos;
  }

  /**
   * Scan remote-tracking reflogs for pushes. Returns one entry per pushed
   * commit with file paths and matching conversation ids from FileEdits.
   * opts.logMatches logs each commit's match decision once per process (the
   * publisher sets it; the watcher tick does not).
   */
  detectPushes(opts) {
    opts = opts || {};
    const persist = opts.persist !== false;
    const logMatches = Boolean(opts.logMatches) && log.isDebug();
    const fileEdits = opts.fileEdits || this._getFileEdits();
    const snapshot = this._snapshot();
    const found = [];
    const tipUpdates = [];
    for (const root of Object.keys(snapshot).sort()) {
      const repo = snapshot[root];
      const before = Object.assign({}, repo.remote_ref_tips || {});
      const tips = Object.assign({}, before);
      let pushes;
      try {
        pushes = this._detectPushesForRepo(root, tips) || [];
      } catch (exc) {
        if (typeof opts.onError === "function") opts.onError(root, exc);
        continue;
      }
      tipUpdates.push({ root, before, after: tips });
      const acked = new Set(repo.acked_commits || []);
      for (const push of pushes) {
        const logIt = logMatches && firstDecision(root, push.sha);
        if (acked.has(push.sha)) {
          if (logIt) {
            log.debug("commit already acked", {
              sha: push.sha,
              root,
              ref: push.ref,
            });
          }
          continue;
        }
        const sessionIds = [];
        const seen = new Set();
        for (const cid of fileEdits.sessionIdsForPaths(
          root,
          push.files || [],
        )) {
          if (skipCid(cid) || seen.has(cid)) continue;
          seen.add(cid);
          sessionIds.push(cid);
        }
        if (logIt && sessionIds.length) {
          log.debug("commit matched", {
            sha: push.sha,
            root,
            ref: push.ref,
            sessions: sessionIds.join(","),
            sessionFiles: sessionFileCounts(fileEdits, root, push.files),
          });
        } else if (logIt) {
          const files = push.files || [];
          log.debug("commit unmatched", {
            sha: push.sha,
            root,
            ref: push.ref,
            nFiles: files.length,
            files: files.slice(0, MAX_LOGGED_FILES).join(","),
          });
        }
        found.push({
          root,
          ref: push.ref,
          old: push.old,
          new: push.new || push.pushNew,
          sha: push.sha,
          previous: push.previousTip || push.old,
          files: (push.files || []).slice(),
          session_ids: sessionIds,
          kind: push.kind || "push",
          pushNew: push.pushNew || push.new,
        });
      }
    }
    if (persist) {
      // Compare-and-set per ref: only move a tip nobody else moved meanwhile.
      const update = this.db.prepare(
        "UPDATE remote_ref_tips SET sha = ? " +
          "WHERE repo_root = ? AND remote_ref = ? AND sha IS ?",
      );
      const insert = this.db.prepare(
        "INSERT OR IGNORE INTO remote_ref_tips (repo_root, remote_ref, sha) " +
          "SELECT ?, ?, ? WHERE EXISTS " +
          "(SELECT 1 FROM watched_repos WHERE repo_root = ?)",
      );
      withTx(this.db, () => {
        for (const u of tipUpdates) {
          for (const ref of Object.keys(u.after)) {
            if (u.after[ref] === u.before[ref]) continue;
            let changes;
            if (u.before[ref] === undefined) {
              changes = insert.run(u.root, ref, u.after[ref], u.root).changes;
              changes += update.run(u.after[ref], u.root, ref, null).changes;
            } else {
              changes = update.run(
                u.after[ref],
                u.root,
                ref,
                u.before[ref],
              ).changes;
            }
            // Another process moved (or dropped) this tip since the snapshot.
            if (!changes) {
              log.debug("tip CAS lost", {
                root: u.root,
                ref,
                expected: u.before[ref],
                wanted: u.after[ref],
              });
            }
          }
        }
      });
    }
    return found;
  }

  /**
   * Record handled SHAs and their outcome. A full ack (not shasOnly) also moves each push tip
   * and forgets the file edits of pushed files that are now clean, so an
   * old session is not matched to a later commit of the same file. A file
   * that still has uncommitted changes keeps its edits: the rest of the
   * agent's edit may land in a later commit.
   * A commit with outcome "uploaded" and evidenceSessions
   * ([{ cid, uri, sha256 }]) also queues its signed evidence (status pending).
   * Any ack drops the commit's recorded session uploads.
   */
  ack(commits, opts) {
    opts = opts || {};
    const moveTip = !opts.shasOnly;
    // git runs outside the transaction; it can take as long as the busy wait.
    const forget = moveTip ? this._cleanPushedFiles(commits || []) : [];
    const queued = [];
    const dropUploads = this.db.prepare(
      "DELETE FROM commit_session_uploads WHERE repo_root = ? AND commit_sha = ?",
    );
    withTx(this.db, () => {
      for (const commit of commits || []) {
        // An acked commit is never uploaded again.
        if (commit.root && commit.sha) dropUploads.run(commit.root, commit.sha);
        const known = this.db
          .prepare("SELECT 1 FROM watched_repos WHERE repo_root = ?")
          .get(commit.root);
        if (!known) {
          log.debug("ack skipped; repo not watched", {
            root: commit.root,
            sha: commit.sha,
          });
          continue;
        }
        if (commit.sha) {
          const now = Date.now();
          const evidence = evidenceColumns(commit, now);
          const ins = this.db
            .prepare(
              "INSERT OR IGNORE INTO acked_commits (repo_root, commit_sha, " +
                "acked_at_ms, outcome, commit_sessions_evidence_status, " +
                "commit_sessions_evidence_next_attempt_ms, " +
                "commit_sessions_evidence_json) VALUES (?, ?, ?, ?, ?, ?, ?)",
            )
            .run(commit.root, commit.sha, now, commit.outcome, ...evidence);
          if (ins.changes && evidence[0]) {
            queued.push({
              sha: commit.sha,
              root: commit.root,
              sessions: commit.evidenceSessions.length,
            });
          }
        }
        const tip = commit.pushNew || commit.new;
        const tipMoved = moveTip && !!(commit.ref && tip);
        log.debug("ack", {
          sha: commit.sha,
          root: commit.root,
          outcome: commit.outcome,
          tipMoved,
        });
        if (tipMoved)
          this._setRemoteRefTips(commit.root, { [commit.ref]: tip });
      }
      for (const { root, files } of forget) {
        const sessions = this._getFileEdits().forget(root, files);
        log.debug("forgot edits", {
          root,
          n: files.length,
          files: files.slice(0, MAX_LOGGED_FILES).join(","),
          sessions: [...(sessions || [])].join(","),
        });
      }
    });
    for (const kv of queued) evidenceLog.info("evidence queued", kv);
  }

  _cleanPushedFiles(commits) {
    const byRoot = new Map();
    for (const commit of commits) {
      if (!commit.root || !(commit.files || []).length) continue;
      if (!byRoot.has(commit.root)) byRoot.set(commit.root, new Set());
      for (const f of commit.files) byRoot.get(commit.root).add(f);
    }
    const out = [];
    for (const [root, set] of byRoot) {
      const files = [...set];
      let dirty;
      let error;
      try {
        dirty = this._dirtyPaths(root, files);
      } catch (exc) {
        dirty = null;
        error = String(exc);
      }
      if (!dirty) {
        // Keeping every edit is safe; it only risks a stale session match.
        log.warn("dirtyPaths failed; keeping file edits", {
          root,
          files: files.length,
          error,
        });
        continue;
      }
      const clean = files.filter((f) => !dirty.has(f));
      log.debug("forgot files", {
        root,
        n: clean.length,
        keptDirty: files.length - clean.length,
      });
      if (clean.length) out.push({ root, files: clean });
    }
    return out;
  }
}

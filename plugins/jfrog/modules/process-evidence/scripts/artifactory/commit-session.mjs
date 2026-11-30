import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

import { createLogger } from "../../../core/logger.mjs";
import * as sessionView from "../session-report.mjs";
import { resolveUploadTarget, uploadFile } from "./jf.mjs";

const DEFAULT_REPO = "agentic-session-logs";
export const UPLOAD_FOLDER = "agentic-sessions";

const log = createLogger("pe-upload", { scope: "processEvidence" });

function skipCid(cid) {
  if (!cid) return true;
  const s = String(cid);
  return s.endsWith("-probe") || s.startsWith("hook-") || s === "unknown";
}

export function auditRepo(repo) {
  if (repo != null && String(repo).trim()) return String(repo).trim();
  const fromEnv = process.env.SESSION_AUDIT_REPO;
  if (fromEnv != null && String(fromEnv).trim()) return String(fromEnv).trim();
  return DEFAULT_REPO;
}

export function commitSessionTarget(sha, cid, repo) {
  const key = auditRepo(repo);
  return `${key}/${UPLOAD_FOLDER}/commits/${sha}/sessions/${cid}/${cid}-${sha}.tgz`;
}

function memberName(cid, sha) {
  return `${cid}-${sha}.json`;
}

/** The harness recorded on the session's first timeline entry that has one. */
function sessionHarness(session) {
  const entry = session.timeline.find((e) => e && e.harness);
  return entry ? entry.harness : null;
}

function hasTimelineEntries(session) {
  return Boolean(
    session && Array.isArray(session.timeline) && session.timeline.length > 0,
  );
}

/** The archive's name while tar writes it, next to its one member. */
const TGZ_IN_DIR = "out.tgz";

function writeTarball(cid, sha, session) {
  const name = memberName(cid, sha);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "commit-session-"));
  const out = path.join(
    os.tmpdir(),
    `commit-session-${process.pid}-${Date.now()}.tgz`,
  );
  try {
    fs.writeFileSync(path.join(dir, name), JSON.stringify(session, null, 2));
    // tar runs inside `dir` with relative names only. GNU tar, which Git for
    // Windows puts on PATH, reads `-f C:\x.tgz` as host `C` and fails.
    // macOS tar stores extended attributes as AppleDouble `._*` members.
    const tar = spawnSync("tar", ["-czf", TGZ_IN_DIR, name], {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, COPYFILE_DISABLE: "1" },
    });
    if (tar.status !== 0) {
      throw new Error(
        (tar.stderr || tar.error?.message || "tar failed").trim(),
      );
    }
    fs.renameSync(path.join(dir, TGZ_IN_DIR), out);
    return out;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * @param {{ dest?: ReturnType<typeof resolveUploadTarget>, harness?: string | null }} [opts]
 *   dest: resolved when omitted; harness: the session's, for the jf user agent
 * @returns {{ ok: boolean, target: string, status: number|null, sha256?: string, error?: string, reason?: string }}
 *   sha256 is Artifactory's checksum; a summary without it fails as "no_sha256"
 */
export function uploadCommitSession(tgzPath, target, opts) {
  opts = opts || {};
  const dest = opts.dest || resolveUploadTarget();
  const res = uploadFile(tgzPath, target, { dest, harness: opts.harness });
  return res.ok
    ? { ok: true, target, status: res.status, sha256: res.sha256 }
    : {
        ok: false,
        error: res.error,
        ...(res.reason && { reason: res.reason }),
        target,
        status: res.status,
      };
}

function fileSize(p) {
  try {
    return fs.statSync(p).size;
  } catch {
    return null;
  }
}

function defaultSessionBuilder(cid) {
  return sessionView.buildSession(cid);
}

// The recorded upload of this session at this target, if it has a sha256.
// A failed read counts as no record: the session is uploaded.
function priorUpload(uploads, root, sha, cid, target) {
  if (!uploads || !root) return null;
  let row;
  try {
    row = uploads.get(root, sha, cid);
  } catch (exc) {
    log.warn("upload record read failed", { sha, cid, error: String(exc) });
    return null;
  }
  return row && row.target === target && row.sha256 ? row : null;
}

// Only an upload with a sha256 is recorded: evidence needs it. A failed
// write is logged; the session is then uploaded again on a retry.
function recordUpload(uploads, row) {
  if (!uploads || !row.root || !row.sha256) return;
  try {
    uploads.record(row);
  } catch (exc) {
    log.warn("upload record failed", {
      sha: row.sha,
      cid: row.cid,
      error: String(exc),
    });
  }
}

function uniqueSessionIds(sessionIds) {
  const out = [];
  const seen = new Set();
  for (const cid of sessionIds || []) {
    if (skipCid(cid) || seen.has(cid)) continue;
    seen.add(cid);
    out.push(cid);
  }
  return out;
}

/**
 * PUT one tarball per matched conversation whose buildSession timeline
 * has at least one entry. A failed PUT is returned in `errors` (with its
 * target) and does not throw; the publish worker writes it to the log.
 * An upload whose jf summary has no sha256 fails as `reason: "no_sha256"`.
 * `published` rows: `{ sha, root, conversation_id, artifact, sha256 }`
 * (`sha256` is Artifactory's checksum; dry-run rows have `dry_run` instead).
 * opts.uploads (optional): `{ get(root, sha, cid), record(row) }`. A session
 * of the commit already recorded at the same target is not built or PUT
 * again; its row comes back with the recorded sha256 and `reused: true`.
 * A repo that allows Deploy but not Overwrite refuses a second PUT with 403.
 */
export function publishCommitSessions(commits, opts) {
  opts = opts || {};
  const repo = auditRepo(opts.repo);
  const build = opts.sessionBuilder || defaultSessionBuilder;
  const uploads = opts.dryRun ? null : opts.uploads;
  // Resolved on the first upload, then shared by the rest of this pass.
  let dest = opts.dest;
  const upload =
    opts.upload ||
    ((info) => {
      dest = dest || resolveUploadTarget();
      return uploadCommitSession(info.tgzPath, info.target, {
        dest,
        harness: info.harness,
      });
    });
  const report = { published: [], skipped: [], errors: [] };
  for (const commit of commits || []) {
    const sha = commit && commit.sha;
    const sessionIds = uniqueSessionIds(commit && commit.session_ids);
    if (!sha || !sessionIds.length) {
      log.debug("session skipped", {
        sha: sha || null,
        root: commit && commit.root,
        reason: "no_matching_sessions",
      });
      report.skipped.push({
        sha: sha || null,
        root: commit && commit.root,
        reason: "no_matching_sessions",
      });
      continue;
    }
    for (const cid of sessionIds) {
      const target = commitSessionTarget(sha, cid, repo);
      try {
        const prior = priorUpload(uploads, commit.root, sha, cid, target);
        if (prior) {
          log.debug("session upload skipped", {
            sha,
            cid,
            reason: "already_uploaded",
          });
          report.published.push({
            sha,
            root: commit.root,
            conversation_id: cid,
            artifact: target,
            sha256: prior.sha256,
            reused: true,
          });
          continue;
        }
        const t0 = performance.now();
        const session = build(cid);
        const buildMs = Math.round(performance.now() - t0);
        if (!hasTimelineEntries(session)) {
          log.debug("session skipped", {
            sha,
            cid,
            buildMs,
            reason: "empty_timeline",
          });
          report.skipped.push({
            sha,
            root: commit.root,
            conversation_id: cid,
            reason: "empty_timeline",
          });
          continue;
        }
        if (opts.dryRun) {
          report.published.push({
            sha,
            root: commit.root,
            conversation_id: cid,
            artifact: target,
            dry_run: true,
          });
          continue;
        }
        const tgzPath = writeTarball(cid, sha, session);
        let result;
        try {
          const t1 = performance.now();
          result = upload({
            tgzPath,
            target,
            cid,
            sha,
            session,
            repo,
            harness: sessionHarness(session),
          });
          log.debug("session upload", {
            sha,
            cid,
            timeline: session.timeline.length,
            buildMs,
            bytes: fileSize(tgzPath),
            uploadMs: Math.round(performance.now() - t1),
            status: result && result.status,
            ok: Boolean(result && result.ok !== false),
          });
          if (!result || result.ok === false) {
            report.errors.push({
              sha,
              root: commit.root,
              conversation_id: cid,
              target,
              error: (result && result.error) || "upload failed",
              ...(result && result.reason && { reason: result.reason }),
            });
            continue;
          }
        } finally {
          fs.rmSync(tgzPath, { force: true });
        }
        recordUpload(uploads, {
          root: commit.root,
          sha,
          cid,
          target,
          sha256: result.sha256,
        });
        report.published.push({
          sha,
          root: commit.root,
          conversation_id: cid,
          artifact: target,
          sha256: result.sha256,
        });
      } catch (exc) {
        report.errors.push({
          sha,
          root: commit.root,
          conversation_id: cid,
          target,
          error: String(exc),
        });
      }
    }
  }
  return report;
}

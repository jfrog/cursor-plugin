import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

import { createLogger } from "../../../core/logger.mjs";
import { backgroundGitEnv } from "./git-env.mjs";

const log = createLogger("pe-detect", { scope: "processEvidence" });

const ZERO = "0".repeat(40);
const MAX_STDERR = 300;

// null on any failure; the reason is logged at debug. opts.input goes to
// stdin; opts.raw keeps stdout untrimmed (NUL-separated output).
function git(root, args, opts) {
  const t0 = performance.now();
  try {
    const out = spawnSync("git", ["-C", root, ...args], {
      encoding: "utf8",
      timeout: 30_000,
      input: opts?.input,
      env: backgroundGitEnv(),
    });
    if (out.status === 0) {
      const stdout = out.stdout || "";
      return opts?.raw ? stdout : stdout.trim();
    }
    log.debug("git failed", {
      root,
      args: args.join(" "),
      status: out.status,
      signal: out.signal,
      error: out.error?.code,
      stderr: String(out.stderr || "")
        .trim()
        .slice(0, MAX_STDERR),
      ms: Math.round(performance.now() - t0),
    });
    return null;
  } catch (exc) {
    log.debug("git failed", {
      root,
      args: args.join(" "),
      error: String(exc).slice(0, MAX_STDERR),
      ms: Math.round(performance.now() - t0),
    });
    return null;
  }
}

// A failed push read is retried every scan; warn once per push per process.
const MAX_WARNED = 1000;
const warnedFailures = new Set();

function firstFailure(root, ref, sha) {
  const key = root + "\0" + ref + "\0" + sha;
  if (warnedFailures.has(key)) return false;
  if (warnedFailures.size >= MAX_WARNED) warnedFailures.clear();
  warnedFailures.add(key);
  return true;
}

function isZero(sha) {
  return !sha || /^0+$/.test(sha);
}

export function parseReflogLine(line) {
  if (!line || !line.trim()) return null;
  const tab = line.indexOf("\t");
  const head = tab >= 0 ? line.slice(0, tab) : line;
  const message = tab >= 0 ? line.slice(tab + 1).trim() : "";
  const parts = head.split(/\s+/);
  if (parts.length < 2) return null;
  const old = parts[0];
  const neu = parts[1];
  if (!/^[0-9a-f]{40,}$/i.test(old) || !/^[0-9a-f]{40,}$/i.test(neu))
    return null;
  let ts = null;
  for (let i = parts.length - 1; i >= 2; i--) {
    if (/^\d+$/.test(parts[i])) {
      ts = Number(parts[i]);
      break;
    }
  }
  return { old, new: neu, message, ts };
}

export function classifyReflogMessage(message) {
  const m = String(message || "");
  if (m === "update by push" || m.startsWith("update by push")) return "push";
  if (m.startsWith("fetch")) return "fetch";
  if (m.startsWith("pull")) return "pull";
  return "other";
}

export function listRemoteRefs(root) {
  const out = git(root, [
    "for-each-ref",
    "--format=%(objectname) %(refname)",
    "refs/remotes",
  ]);
  if (!out) return [];
  const refs = [];
  for (const line of out.split("\n")) {
    const sp = line.indexOf(" ");
    if (sp < 0) continue;
    const sha = line.slice(0, sp).trim();
    const ref = line.slice(sp + 1).trim();
    if (sha && ref && !ref.endsWith("/HEAD")) refs.push({ sha, ref });
  }
  return refs;
}

function reflogPath(root, ref) {
  // refs/remotes/origin/main → .git/logs/refs/remotes/origin/main
  const gitDir = git(root, ["rev-parse", "--git-path", "logs/" + ref]);
  if (gitDir) {
    const abs = path.isAbsolute(gitDir) ? gitDir : path.join(root, gitDir);
    if (fs.existsSync(abs)) return abs;
  }
  const fallback = path.join(root, ".git", "logs", ref);
  return fs.existsSync(fallback) ? fallback : null;
}

export function readReflog(root, ref) {
  const filePath = reflogPath(root, ref);
  if (!filePath) return [];
  let text;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch {
    return [];
  }
  const rows = [];
  for (const line of text.split("\n")) {
    const row = parseReflogLine(line);
    if (row) rows.push(row);
  }
  return rows;
}

/**
 * Commits a push added, oldest first. null when git fails, so the caller
 * keeps the tip and tries again instead of treating the push as empty.
 */
export function commitsForPush(root, oldSha, newSha, otherTips) {
  if (!newSha || isZero(newSha)) return [];
  // Exclusions go through stdin as ^sha lines. On the command line a repo
  // with many remote refs goes past the Windows 32K command-line limit.
  const args = ["rev-list", "--reverse", "--stdin", newSha];
  const exclude = [];
  const seen = new Set();
  // newSha itself may be excluded: a branch published at a tip the remote
  // already had (`rev-list M --not M`) legitimately yields nothing.
  const add = (sha) => {
    if (!sha || isZero(sha) || seen.has(sha)) return;
    seen.add(sha);
    exclude.push(sha);
  };
  add(oldSha);
  for (const tip of otherTips || []) add(tip);
  const input = exclude.map((sha) => "^" + sha + "\n").join("");
  const out = git(root, args, { input });
  if (out == null) return null;
  return out.split("\n").filter(Boolean);
}

/**
 * Paths a commit touched, both sides of a rename or copy. -z keeps non-ASCII
 * and other unusual names as they are (no octal quoting). null when git fails.
 * A merge commit lists only the files it changed itself (--cc), such as a
 * resolved conflict, not the files it took as they were from one parent.
 */
export function filesForCommit(root, sha) {
  if (!sha) return [];
  const parents = git(root, ["rev-list", "--parents", "-n", "1", sha]);
  if (parents == null) return null;
  const parentCount = parents.split(/\s+/).length - 1;
  const isRoot = parentCount < 1;
  const isMerge = parentCount > 1;
  const out = git(
    root,
    [
      "diff-tree",
      "--no-commit-id",
      "--name-status",
      "-z",
      "-r",
      "-M",
      ...(isRoot ? ["--root"] : []),
      ...(isMerge ? ["--cc"] : []),
      sha,
    ],
    { raw: true },
  );
  if (out == null) return null;
  // Records are "status\0path\0", or "Rnnn\0old\0new\0" for a rename or copy.
  // A merge (--cc) has one status letter per parent and one path, the
  // result path, even for a rename ("RR\0new\0").
  const parts = out.split("\0");
  const files = [];
  const seen = new Set();
  const add = (p) => {
    if (p && !seen.has(p)) {
      seen.add(p);
      files.push(p);
    }
  };
  for (let i = 0; i < parts.length; ) {
    const status = parts[i++];
    if (!status) continue;
    add(parts[i++]);
    if (isMerge) continue;
    if (status.startsWith("R") || status.startsWith("C")) add(parts[i++]);
  }
  return files;
}

/**
 * Detect pushes since remoteTips. Mutates remoteTips for fetch/pull/other tip
 * advances. Push tips are left for the caller to advance after successful upload.
 *
 * @returns {Array<{root, ref, old, new, sha, files, kind, previousTip}>}
 */
export function detectPushesForRepo(root, remoteTips) {
  remoteTips = remoteTips || {};
  const refs = listRemoteRefs(root);
  const found = [];

  for (const { ref, sha: current } of refs) {
    const prev = remoteTips[ref];
    if (prev === current) continue;

    // Exclude what the remote already had: the *other* refs' live tips plus
    // every stored (acked or fetch-advanced) tip, this ref's included. The
    // ref's own live tip is left out: it would swallow any push entry older
    // than it, silently dropping an earlier push of a multi-push window.
    // Stored tips are what makes a branch published at an existing tip
    // (`new` equals main's tip) yield nothing instead of the whole history.
    const otherTips = refs.filter((r) => r.ref !== ref).map((r) => r.sha);
    const storedTips = Object.values(remoteTips).filter((t) => t && !isZero(t));

    const entries = readReflog(root, ref);
    const decide = (decision, kv) =>
      log.debug("ref", {
        root,
        ref,
        prev,
        current,
        entries: entries.length,
        decision,
        ...kv,
      });
    let pending;
    if (!prev) {
      // First sight of this tracking ref. Process the trailing contiguous
      // chain of push entries ending at the current tip (a new branch can be
      // pushed more than once before the first scan). Anything else means the
      // tip did not arrive via push; mark it handled so pre-existing history
      // is not uploaded.
      let start = entries.length;
      while (start > 0) {
        const entry = entries[start - 1];
        if (classifyReflogMessage(entry.message) !== "push") break;
        if (isZero(entry.new)) break;
        const next = start === entries.length ? current : entries[start].old;
        if (entry.new !== next) break;
        start--;
      }
      pending = entries.slice(start);
      if (!pending.length) {
        decide("first-sight-skip");
        remoteTips[ref] = current;
        continue;
      }
    } else {
      let start = 0;
      for (let i = 0; i < entries.length; i++) {
        if (entries[i].new === prev) start = i + 1;
      }
      pending = entries.slice(start).filter((e) => !isZero(e.new));
      if (!pending.length) {
        decide("no-pending");
        remoteTips[ref] = current;
        continue;
      }
    }

    let lastProcessed = prev || ZERO;
    let pushEntries = 0;
    let failed = false;
    for (const entry of pending) {
      const kind = classifyReflogMessage(entry.message);
      if (kind !== "push") {
        lastProcessed = entry.new;
        // Advance only while no push entry has been seen for this ref: a
        // fetch/pull entry after an unacked push must not move the stored tip
        // past the push (the ack after publish moves it).
        if (!pushEntries) remoteTips[ref] = entry.new;
        continue;
      }
      // A live tip equal to `new` is another ref pushed to the same commit
      // in this window (not yet acked), so it must not exclude the commit.
      // A stored tip equal to `new` means the remote already had it.
      const excludes = otherTips
        .filter((t) => t !== entry.new && t !== entry.old)
        .concat(storedTips.filter((t) => t !== entry.old));
      const shas = commitsForPush(root, entry.old, entry.new, excludes);
      const files = shas && shas.map((sha) => filesForCommit(root, sha));
      if (!shas || files.some((f) => f == null)) {
        // Keep the tip where it is: this push and the ones after it are
        // read again on the next scan.
        if (firstFailure(root, ref, entry.new)) {
          log.warn("push read failed; will retry", {
            root,
            ref,
            old: entry.old,
            new: entry.new,
          });
        }
        failed = true;
        break;
      }
      pushEntries++;
      log.debug("push entry", {
        root,
        ref,
        old: entry.old,
        new: entry.new,
        commits: shas.length,
      });
      for (const [i, commitSha] of shas.entries()) {
        found.push({
          root,
          ref,
          old: entry.old,
          new: entry.new,
          sha: commitSha,
          files: files[i],
          kind: "push",
          previousTip: lastProcessed,
          pushNew: entry.new,
        });
      }
      lastProcessed = entry.new;
      // Do not advance remoteTips[ref] yet — caller acks after publish.
    }
    decide(pushEntries ? "push" : "fetch/pull advance", {
      pending: pending.length,
      pushes: pushEntries,
    });
    // Fetch/pull already advanced the tip above. Pure tip moves with no push
    // leave the tip updated so we do not loop.
    if (
      !failed &&
      lastProcessed !== prev &&
      !found.some((f) => f.ref === ref)
    ) {
      remoteTips[ref] = current;
    }
  }
  return found;
}

export function snapshotRemoteTips(root) {
  const tips = {};
  for (const { ref, sha } of listRemoteRefs(root)) tips[ref] = sha;
  return tips;
}

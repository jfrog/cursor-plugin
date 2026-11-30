import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { backgroundGitEnv } from "./git-env.mjs";
import { redactRemoteUrl } from "./remote-url.mjs";

function run(args, cwd) {
  try {
    const out = spawnSync("git", args, {
      cwd,
      encoding: "utf8",
      env: backgroundGitEnv(),
      timeout: 5000,
    });
    return out.status === 0 ? (out.stdout || "").trim() : null;
  } catch {
    return null;
  }
}

// `git rev-parse --show-toplevel` resolves symlinks (macOS /tmp is
// /private/tmp), so the file path must be resolved the same way before it is
// made relative to the checkout. A file that does not exist yet (a deleted or
// not-yet-written path) resolves through its directory.
function realFilePath(filePath) {
  try {
    return fs.realpathSync.native(filePath);
  } catch {
    try {
      return path.join(
        fs.realpathSync.native(path.dirname(filePath)),
        path.basename(filePath),
      );
    } catch {
      return filePath;
    }
  }
}

export function repoRoot(filePath) {
  const d =
    fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()
      ? filePath
      : path.dirname(filePath);
  if (!d || !fs.existsSync(d)) return null;
  return run(["rev-parse", "--show-toplevel"], d);
}

// The repository a checkout belongs to. A linked worktree shares the main
// checkout's git dir, so its edits, watch and pushes are keyed by the main
// checkout (or by the common git dir of a bare repo).
function repoOf(checkout, gitDir, commonDir) {
  if (!gitDir || !commonDir || gitDir === commonDir) return checkout;
  return path.basename(commonDir) === ".git"
    ? path.dirname(commonDir)
    : commonDir;
}

/**
 * `root` is the repository (see repoOf); `checkout` is the working tree.
 * `remote` is origin's URL without credentials (see redactRemoteUrl).
 * `git_dir` and `common_dir` are local paths for this machine only; the
 * session report leaves them out of what is uploaded.
 */
export function repoInfo(checkout) {
  const dirs = run(
    [
      "rev-parse",
      "--absolute-git-dir",
      "--path-format=absolute",
      "--git-common-dir",
    ],
    checkout,
  );
  const [gitDir, commonDir] = dirs ? dirs.split("\n") : [];
  const root = repoOf(checkout, gitDir, commonDir);
  return {
    root,
    checkout,
    name: path.basename(root),
    git_dir: gitDir || null,
    common_dir: commonDir || null,
    branch: run(["rev-parse", "--abbrev-ref", "HEAD"], checkout),
    head: run(["rev-parse", "HEAD"], checkout),
    head_short: run(["rev-parse", "--short", "HEAD"], checkout),
    remote: redactRemoteUrl(
      run(["config", "--get", "remote.origin.url"], checkout),
    ),
  };
}

export function fileInfo(filePath, repoCache) {
  if (!filePath) return { resolved: false, reason: "no path" };
  const exists = fs.existsSync(filePath);
  const checkout = repoRoot(filePath);
  if (!checkout) {
    return {
      resolved: false,
      exists,
      reason: exists ? "not in a git repo" : "path not found",
      path: filePath,
    };
  }
  let info;
  if (repoCache && repoCache[checkout]) {
    info = Object.assign({}, repoCache[checkout]);
  } else {
    info = repoInfo(checkout);
    if (repoCache) repoCache[checkout] = info;
  }
  info = Object.assign({}, info);
  // Repo-relative paths are the same in every worktree.
  // Always "/"-separated: git prints repo paths that way, and these paths are
  // compared with git output and used as keys.
  const rel = path
    .relative(checkout, realFilePath(filePath))
    .split(path.sep)
    .join("/");
  info.path = filePath;
  info.rel_path = rel;
  info.exists = exists;
  info.tracked =
    run(["ls-files", "--error-unmatch", "--", rel], checkout) != null;
  info.dirty = Boolean(run(["status", "--porcelain", "--", rel], checkout));
  const log = run(
    [
      "log",
      "-1",
      "--format=%H%x1f%h%x1f%an%x1f%ad%x1f%s",
      "--date=short",
      "--",
      rel,
    ],
    checkout,
  );
  const parts = log ? log.split("\x1f") : [];
  info.last_commit =
    parts.length === 5
      ? {
          sha: parts[0],
          short: parts[1],
          author: parts[2],
          date: parts[3],
          subject: parts[4],
        }
      : null;
  info.resolved = true;
  return info;
}

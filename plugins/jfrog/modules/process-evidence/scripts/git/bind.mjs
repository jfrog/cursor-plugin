import fs from "node:fs";
import path from "node:path";

import * as gitmeta from "./metadata.mjs";
import {
  WatchedRepos,
  checkoutCommittedPaths,
  checkoutDirtyPaths,
} from "../storage/watched-repos.mjs";
import { FileEdits } from "../storage/file-edits.mjs";
import { canonicalPath } from "../change/path-extractor.mjs";
import {
  eventCwd,
  eventName,
  hookPayload,
  sessionId,
  toolInput,
  toolName,
} from "../storage/record.mjs";
import { Handler } from "../pipeline.mjs";
import { createLogger } from "../../../core/logger.mjs";

const log = createLogger("pe-bind", { scope: "processEvidence" });

// Debug lines list at most this many written paths per event.
const MAX_LOGGED_PATHS = 20;
// The `bind` line shows this much of a shell command.
const MAX_LOGGED_CMD = 80;

function shellCommand(record) {
  const cmd = toolInput(record).command ?? hookPayload(record).command;
  return typeof cmd === "string" ? cmd.slice(0, MAX_LOGGED_CMD) : undefined;
}

// Writes come from the hook payload, not from hashing file contents:
//   - afterFileEdit file_path
//   - postToolUse of a write tool (Claude Code and Cursor names, compared
//     case-insensitively) -> tool_input file path
//   - Claude Code's postToolUse Bash -> tool_response.bashEditDiff: the files
//     the command changed on disk (files[].filePath plus changedFiles, the full
//     list; files[] is capped and skips files the agent hadn't read). Only
//     those that differ from HEAD afterwards are kept: a file that matches
//     HEAD was put there by git (checkout, switch, reset, restore,
//     cherry-pick), not written by the agent, unless a commit made during
//     the same command touched it (`printf >> f && git commit`). Undocumented.
// Shell command text is not parsed: a scan of it can't tell what the command
// wrote. Cursor shell writes are therefore not recorded.
const WRITE_TOOLS = new Set([
  "write",
  "edit",
  "multiedit",
  "notebookedit",
  "strreplace",
  "search_replace",
  "edit_file",
  "write_file",
  "apply_patch",
  "delete",
  "delete_file",
]);

function lowerEvent(record) {
  return String(eventName(record)).toLowerCase();
}

function writeToolPaths(record) {
  if (lowerEvent(record) !== "posttooluse") return [];
  const tool = String(toolName(record) || "").toLowerCase();
  if (!WRITE_TOOLS.has(tool)) return [];
  const input = toolInput(record);
  const cwd = eventCwd(record);
  return [input.file_path, input.notebook_path, input.path, input.target_file]
    .filter((p) => typeof p === "string" && p)
    .map((p) => canonicalPath(p, cwd));
}

function bashEditDiffPaths(record) {
  if (lowerEvent(record) !== "posttooluse") return [];
  const diff = hookPayload(record).tool_response?.bashEditDiff;
  if (!diff || typeof diff !== "object") return [];
  const files = Array.isArray(diff.files) ? diff.files : [];
  const changed = Array.isArray(diff.changedFiles) ? diff.changedFiles : [];
  const cwd = eventCwd(record);
  return [...files.map((f) => f?.filePath), ...changed]
    .filter((p) => typeof p === "string" && p)
    .map((p) => canonicalPath(p, cwd));
}

function writePaths(record) {
  const filePath = hookPayload(record).file_path;
  return {
    direct: [
      ...writeToolPaths(record),
      ...(eventName(record) === "afterFileEdit" && filePath ? [filePath] : []),
    ],
    shell: bashEditDiffPaths(record),
  };
}

/** When the tool call started, from its duration; null if unknown. */
function commandStartMs(record) {
  const duration = hookPayload(record).duration_ms;
  const end = record.timestamp_ms;
  if (!Number.isFinite(duration) || !Number.isFinite(end)) return null;
  // Reflog times are whole seconds: round down so the start second counts.
  return Math.floor((end - duration) / 1000) * 1000;
}

function realDir(dir) {
  try {
    return fs.realpathSync.native(dir);
  } catch {
    return dir;
  }
}

/**
 * What binding needs for a written path: the repository, the checkout, the
 * repo-relative path and whether the checkout has a HEAD. One
 * `rev-parse --show-toplevel` per directory and one repoInfo per checkout,
 * cached for the event. fileInfo also runs ls-files, status and log per
 * path, which binding never reads (about 150 ms per file on a big repo).
 */
export function bindInfo(filePath, cache, git = gitmeta) {
  if (!filePath) return { resolved: false, reason: "no path" };
  cache.dirs ||= new Map();
  cache.repos ||= {};
  const dir = path.dirname(filePath);
  if (!cache.dirs.has(dir)) cache.dirs.set(dir, git.repoRoot(filePath));
  const checkout = cache.dirs.get(dir);
  if (!checkout) {
    return {
      resolved: false,
      reason: fs.existsSync(filePath) ? "not in a git repo" : "path not found",
      path: filePath,
    };
  }
  if (!cache.repos[checkout]) cache.repos[checkout] = git.repoInfo(checkout);
  // git prints a symlink-free toplevel; resolve the dir the same way.
  const rel = path
    .relative(checkout, path.join(realDir(dir), path.basename(filePath)))
    .split(path.sep)
    .join("/");
  return {
    ...cache.repos[checkout],
    path: filePath,
    rel_path: rel,
    resolved: true,
  };
}

/**
 * Shell-changed paths that still differ from HEAD (modified, staged,
 * deleted or untracked) in their own checkout, or that match it because a
 * commit made since `sinceMs` touched them. One `git status` per checkout,
 * plus one reflog read when a path matches HEAD and the start is known.
 * Paths outside a repo are kept so bind logs them as unresolved; a failed
 * status keeps the checkout's paths (the old behaviour).
 */
function changedSinceHead(
  paths,
  repoRoot,
  dirtyPaths,
  committedPaths,
  sinceMs,
) {
  const byCheckout = new Map();
  const dirCache = new Map();
  const kept = new Set();
  for (const p of paths) {
    const dir = path.dirname(p);
    if (!dirCache.has(dir)) dirCache.set(dir, repoRoot(p));
    const checkout = dirCache.get(dir);
    if (!checkout) {
      kept.add(p);
      continue;
    }
    // git prints a symlink-free toplevel; resolve the dir the same way.
    const rel = path
      .relative(checkout, path.join(realDir(dir), path.basename(p)))
      .replace(/\\/g, "/");
    if (!byCheckout.has(checkout)) byCheckout.set(checkout, []);
    byCheckout.get(checkout).push({ p, rel });
  }
  for (const [checkout, entries] of byCheckout) {
    const dirty = dirtyPaths(
      checkout,
      entries.map((e) => e.rel),
    );
    if (!dirty) log.debug("bind status failed; keeping paths", { checkout });
    const clean = dirty ? entries.filter((e) => !dirty.has(e.rel)) : [];
    for (const e of entries) if (!dirty || dirty.has(e.rel)) kept.add(e.p);
    if (!clean.length || sinceMs == null) continue;
    const committed = committedPaths(checkout, sinceMs);
    if (!committed) continue;
    const rescued = clean.filter((e) => committed.has(e.rel));
    for (const e of rescued) kept.add(e.p);
    if (rescued.length) {
      log.debug("bind kept committed paths", { checkout, n: rescued.length });
    }
  }
  return paths.filter((p) => kept.has(p));
}

export class GitCoordinateHandler extends Handler {
  constructor(opts) {
    super();
    opts = opts || {};
    this._fileInfo = opts.fileInfo || bindInfo;
    this._watched = opts.watched || null;
    this._fileEdits = opts.fileEdits || null;
    this._repoRoot = opts.repoRoot || gitmeta.repoRoot;
    this._dirtyPaths = opts.dirtyPaths || checkoutDirtyPaths;
    this._committedPaths = opts.committedPaths || checkoutCommittedPaths;
  }

  _getWatched() {
    if (!this._watched) this._watched = new WatchedRepos();
    return this._watched;
  }

  _getFileEdits() {
    if (!this._fileEdits) this._fileEdits = new FileEdits();
    return this._fileEdits;
  }

  handle(record, ctx) {
    try {
      // Only written paths are indexed: a read must not tie a session to a
      // later commit of that file.
      const { direct, shell } = writePaths(record);
      const debug = log.isDebug();
      const shellPaths = [...new Set(shell)];
      const shellKept = shellPaths.length
        ? changedSinceHead(
            shellPaths,
            this._repoRoot,
            this._dirtyPaths,
            this._committedPaths,
            commandStartMs(record),
          )
        : [];
      if (debug && shellPaths.length) {
        const kept = new Set(shellKept);
        const dropped = shellPaths.filter((p) => !kept.has(p));
        log.debug("bind shell paths", {
          tool: toolName(record),
          cmd: shellCommand(record),
          changed: shellPaths.length,
          kept: shellKept.length,
          dropped: dropped.length,
          droppedPaths: dropped.slice(0, MAX_LOGGED_PATHS).join(","),
        });
      }
      const paths = [...new Set([...direct, ...shellKept])];
      if (!paths.length) return null;
      if (debug) {
        log.debug("bind", {
          eventName: eventName(record),
          tool: toolName(record),
          cmd: shellCommand(record),
          n: paths.length,
          paths: paths.slice(0, MAX_LOGGED_PATHS).join(","),
        });
      }
      const cache = {};
      const cid = sessionId(record) || "";
      const fileEdits = this._getFileEdits();
      const watched = this._getWatched();
      // One watch per repository per event, however many files it wrote.
      const noted = new Set();
      for (const [i, p] of paths.entries()) {
        const g = this._fileInfo(p, cache);
        const logPath = debug && i < MAX_LOGGED_PATHS;
        if (!g || !g.resolved || !g.root) {
          if (logPath) {
            log.debug("bind unresolved", {
              path: p,
              reason: g?.reason || "no git info",
            });
          }
          continue;
        }
        const rel = g.rel_path;
        // g.root is the repository, so a worktree's edits match a push made
        // from any checkout of it.
        const inserted = rel ? fileEdits.noteEdit(g.root, rel, cid) : false;
        if (logPath) {
          log.debug("bind path", {
            root: g.root,
            checkout: g.checkout,
            rel,
            head: !!g.head,
            inserted: Boolean(inserted),
          });
        }
        if (g.head && !noted.has(g.root)) {
          noted.add(g.root);
          watched.noteRepo(g);
        }
      }
    } catch (exc) {
      ctx.warn("git coordinate bind failed: " + exc);
    }
    return null;
  }
}

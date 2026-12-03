// Last process-evidence handler: pid check plus a detached watch.mjs --watch.
// Fail-open. Does not wait on git or on the upload.

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { Handler } from "../pipeline.mjs";
import { dataDir } from "../data-paths.mjs";
import { withoutAgentSessionEnv } from "./git-env.mjs";
import {
  isLiveWatcher,
  readWatchHeartbeat,
  readWatchPid,
  watchScriptPath,
} from "./watch.mjs";

export const gitWatchRuntime = {
  spawn,
};

export function gitWatchLogPath() {
  return path.join(dataDir(), "git_watch.log");
}

// A heartbeat older than this many polls (and at least the floor) is stale.
const HEARTBEAT_POLLS = 3;
const HEARTBEAT_FLOOR_MS = 10_000;

function heartbeatMaxAgeMs() {
  const pollSec = Number(process.env.GIT_WATCH_POLL_SEC || 2);
  const pollMs = Number.isFinite(pollSec) && pollSec > 0 ? pollSec * 1000 : 0;
  return Math.max(HEARTBEAT_POLLS * pollMs, HEARTBEAT_FLOOR_MS);
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

/**
 * Fork-free check run on every hook event: the recorded watcher is alive and
 * wrote a heartbeat with its own pid within the last few polls. Only when
 * that fails does the caller fall back to reading the process command, which
 * forks `ps` on macOS.
 */
function freshWatcher(holder, now = Date.now()) {
  if (holder == null || !pidAlive(holder)) return false;
  const beat = readWatchHeartbeat();
  return Boolean(
    beat && beat.pid === holder && now - beat.atMs < heartbeatMaxAgeMs(),
  );
}

export function ensureGitWatcher(opts = {}) {
  const holder = readWatchPid();
  if (freshWatcher(holder)) return false;
  if (holder != null && isLiveWatcher(holder)) return false;
  const spawnFn = opts.spawn || gitWatchRuntime.spawn;
  const logPath = gitWatchLogPath();
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  const logFd = fs.openSync(logPath, "a");
  try {
    const child = spawnFn(process.execPath, [watchScriptPath(), "--watch"], {
      stdio: ["ignore", logFd, logFd],
      detached: true,
      // The watcher outlives this session; it must not report as the agent.
      env: withoutAgentSessionEnv(process.env),
      windowsHide: true,
    });
    if (child && typeof child.on === "function") child.on("error", () => {});
    if (child && typeof child.unref === "function") child.unref();
  } finally {
    fs.closeSync(logFd);
  }
  return true;
}

export class GitWatchHandler extends Handler {
  constructor(opts) {
    super();
    this._opts = opts || {};
  }

  handle(_record, ctx) {
    try {
      ensureGitWatcher(this._opts);
    } catch (exc) {
      if (ctx && typeof ctx.warn === "function") {
        ctx.warn("git watch supervisor failed: " + exc);
      }
    }
    return null;
  }
}

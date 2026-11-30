// Dev-mode self-update trigger (processEvidence.devMode.autoUpdate).
//
// The git watcher calls the check on every poll. When an update check is due
// it starts `<checkout>/dev/update-process-evidence-module.mjs --auto-update`
// detached and returns at once.
// Shipped plugins copy only modules/, so there the script is missing and the
// check does nothing.

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { dataDir } from "../data-paths.mjs";
import { createLogger } from "../../../core/logger.mjs";
import { loadAgentsConfig } from "../../../core/agents-config.mjs";
import { isLiveProcess, readPidFile } from "./pid-lock.mjs";

const CHECKOUT_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../..",
);
const STATE_NAME = "dev_update.json";
const PID_NAME = "dev_update.pid";
const LOG_NAME = "dev_update.log";
// How often the watcher looks at the config and state; the update interval
// itself is devMode.checkIntervalMin.
const POLL_MS = 60 * 1000;
const REPEAT_LOG_MS = 5 * 60 * 1000;

const log = createLogger("pe-dev-update", { scope: "processEvidence" });

const AUTO_UPDATE_ARG = "--auto-update";

export function devUpdateScriptPath(root = CHECKOUT_ROOT) {
  return path.join(root, "dev", "update-process-evidence-module.mjs");
}

export function devUpdateStatePath() {
  return path.join(dataDir(), STATE_NAME);
}

export function devUpdatePidPath() {
  return path.join(dataDir(), PID_NAME);
}

export function devUpdateLogPath() {
  return path.join(dataDir(), LOG_NAME);
}

/** @returns {object | null} the last update result, or null when none */
export function readDevUpdateState(file = devUpdateStatePath()) {
  try {
    const state = JSON.parse(fs.readFileSync(file, "utf8"));
    return state && typeof state === "object" && !Array.isArray(state)
      ? state
      : null;
  } catch {
    return null;
  }
}

export function writeDevUpdateState(state, file = devUpdateStatePath()) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n");
  fs.renameSync(tmp, file);
}

/** Due when never checked, checked in the future (clock change), or older than the interval. */
export function isDevUpdateDue(state, intervalMin, now = Date.now()) {
  const last = Number(state?.checkedAtMs);
  if (!Number.isFinite(last) || last > now) return true;
  return now - last >= intervalMin * 60 * 1000;
}

/** Short sha of the checkout as of the last update check, for log lines. */
export function devUpdateSha(state = readDevUpdateState()) {
  return typeof state?.sha === "string" ? state.sha.slice(0, 12) : undefined;
}

/**
 * Start the updater when its pid is not already live.
 * @returns {boolean} true when a process was spawned
 */
export function spawnDevUpdate(opts = {}) {
  const scriptPath = opts.scriptPath || devUpdateScriptPath();
  const pidPath = opts.pidPath || devUpdatePidPath();
  if (isLiveProcess(readPidFile(pidPath), scriptPath)) return false;
  const spawnFn = opts.spawn || spawn;
  const logPath = opts.logPath || devUpdateLogPath();
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  const logFd = fs.openSync(logPath, "a");
  try {
    // Progress goes to the shared hook log; this file only catches crashes.
    const child = spawnFn(process.execPath, [scriptPath, AUTO_UPDATE_ARG], {
      cwd: path.dirname(path.dirname(scriptPath)),
      stdio: ["ignore", "ignore", logFd],
      detached: true,
      env: process.env,
      windowsHide: true,
    });
    if (child && typeof child.on === "function") {
      child.on("error", (exc) =>
        log.warn("dev update spawn failed", {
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

/**
 * Watch-loop check: at most once per pollMs, start the updater when dev mode
 * is on, the updater exists, and the last check is older than
 * devMode.checkIntervalMin. Never throws.
 * @returns {() => "spawned" | "already_running" | null}
 */
export function createDevUpdateCheck(opts = {}) {
  const pollMs = opts.pollMs ?? POLL_MS;
  const now = opts.now || Date.now;
  const devMode =
    opts.devMode || (() => loadAgentsConfig().processEvidence.devMode);
  const scriptPath = opts.scriptPath || devUpdateScriptPath();
  const readState = opts.readState || (() => readDevUpdateState());
  const start = opts.spawn || ((o) => spawnDevUpdate(o));
  let lastPollMs = -Infinity;
  // A run that dies before writing its state is not retried every poll.
  let lastSpawnMs = -Infinity;
  let lastWarnMs = -Infinity;
  return () => {
    const t = now();
    if (t - lastPollMs < pollMs) return null;
    lastPollMs = t;
    try {
      const dm = devMode();
      if (!dm.autoUpdate || !fs.existsSync(scriptPath)) return null;
      if (!isDevUpdateDue({ checkedAtMs: lastSpawnMs }, dm.checkIntervalMin, t))
        return null;
      if (!isDevUpdateDue(readState(), dm.checkIntervalMin, t)) return null;
      lastSpawnMs = t;
      return start({ scriptPath }) ? "spawned" : "already_running";
    } catch (exc) {
      if (t - lastWarnMs >= REPEAT_LOG_MS) {
        lastWarnMs = t;
        log.warn("dev update check failed", { error: String(exc) });
      }
      return null;
    }
  };
}

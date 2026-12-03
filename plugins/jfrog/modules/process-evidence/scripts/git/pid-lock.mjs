// Link-based singleton pid file. `link` publishes a complete pid file in one
// step, so two overlapping starts leave one owner. A dead pid, or a live pid
// that is not this script, is renamed aside and replaced.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { createLogger } from "../../../core/logger.mjs";

// Shared by every singleton (watcher, publisher, ...); `lock` names which one.
const log = createLogger("pe-lock", { scope: "processEvidence" });

const heldInodes = new Map();

export function readPidFile(pidPath) {
  try {
    const pid = Number(fs.readFileSync(pidPath, "utf8").trim());
    if (!Number.isInteger(pid) || pid <= 0) return null;
    return pid;
  } catch {
    return null;
  }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

// null = could not read the command (treat the live pid as the owner).
// "" = the process is gone.
function processCommand(pid) {
  const safePid = Number(pid);
  if (!Number.isInteger(safePid) || safePid <= 0) return "";
  if (process.platform !== "win32") {
    try {
      return fs
        .readFileSync(`/proc/${safePid}/cmdline`)
        .toString("utf8")
        .replaceAll("\0", " ")
        .trim();
    } catch {
      // macOS has no /proc; fall through to ps.
    }
  }
  try {
    if (process.platform === "win32") {
      const out = execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `(Get-CimInstance Win32_Process -Filter "ProcessId=${safePid}").CommandLine`,
        ],
        { encoding: "utf8", timeout: 5000, windowsHide: true },
      );
      return out.trim();
    }
    return execFileSync("ps", ["-ww", "-p", String(safePid), "-o", "args="], {
      encoding: "utf8",
      timeout: 2000,
    }).trim();
  } catch (err) {
    // ps exits 1 when the pid is gone. A missing ps/powershell binary is
    // unknown, not proof the process isn't the owner.
    if (err && err.status === 1) return "";
    return null;
  }
}

export function isLiveProcess(pid, scriptPath) {
  if (!pidAlive(pid)) return false;
  const cmd = processCommand(pid);
  if (cmd == null) return true;
  if (!cmd) return false;
  const script = String(scriptPath || "").replaceAll("\\", "/");
  if (!script) return false;
  const moduleRole = "modules/process-evidence/scripts/git/";
  const roleAt = script.lastIndexOf(moduleRole);
  const identity =
    roleAt >= 0 && (roleAt === 0 || script[roleAt - 1] === "/")
      ? script.slice(roleAt)
      : script;
  return cmd.replaceAll("\\", "/").includes(identity);
}

function claimPath(pidPath) {
  return `${pidPath}.${process.pid}.claim`;
}

/**
 * @returns {boolean} true when this process owns the pid file
 */
export function acquirePidLock(pidPath, scriptPath) {
  fs.mkdirSync(path.dirname(pidPath), { recursive: true });
  const claim = claimPath(pidPath);
  const lock = path.basename(pidPath);
  fs.writeFileSync(claim, String(process.pid) + "\n");
  try {
    const claimStat = fs.statSync(claim);
    let stalePid;
    for (let attempt = 0; attempt < 10; attempt++) {
      try {
        fs.linkSync(claim, pidPath);
        heldInodes.set(pidPath, { dev: claimStat.dev, ino: claimStat.ino });
        log.debug("pid lock", {
          lock,
          result: stalePid === undefined ? "won" : "replaced-stale",
          stalePid,
        });
        return true;
      } catch (err) {
        if (err.code !== "EEXIST") throw err;
      }
      const holder = readPidFile(pidPath);
      if (holder && isLiveProcess(holder, scriptPath)) {
        log.debug("pid lock", { lock, result: "held", holder });
        return false;
      }
      const stale = `${pidPath}.${process.pid}.${attempt}.stale`;
      try {
        fs.renameSync(pidPath, stale);
        stalePid = holder;
      } catch {
        continue;
      }
      try {
        fs.unlinkSync(stale);
      } catch {
        // The stale name is already gone; the next link tries again.
      }
    }
    log.debug("pid lock", { lock, result: "gave-up" });
    return false;
  } finally {
    try {
      fs.unlinkSync(claim);
    } catch {
      // Claim is only a temporary hard-link source.
    }
  }
}

export function ownsPidLock(pidPath) {
  const held = heldInodes.get(pidPath);
  if (!held) return false;
  let fd;
  try {
    fd = fs.openSync(pidPath, "r");
    const opened = fs.fstatSync(fd);
    if (opened.dev !== held.dev || opened.ino !== held.ino) return false;
    const pid = Number(fs.readFileSync(fd, "utf8").trim());
    if (pid !== process.pid) return false;
    const linked = fs.statSync(pidPath);
    return linked.dev === held.dev && linked.ino === held.ino;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export function releasePidLock(pidPath) {
  try {
    const held = heldInodes.get(pidPath);
    if (held && !ownsPidLock(pidPath)) return;
    if (readPidFile(pidPath) !== process.pid) return;
    fs.unlinkSync(pidPath);
  } catch {
    // Already removed, or a replacement owns the path.
  } finally {
    heldInodes.delete(pidPath);
  }
}

function processState(pid) {
  if (process.platform === "win32") return "";
  try {
    return execFileSync("ps", ["-p", String(pid), "-o", "state="], {
      encoding: "utf8",
      timeout: 2000,
    }).trim();
  } catch {
    return "";
  }
}

export function stopRecordedProcess(pidPath, scriptPath) {
  const pid = readPidFile(pidPath);
  if (!pid || pid === process.pid || !isLiveProcess(pid, scriptPath)) return;
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return;
  }
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    if (!pidAlive(pid)) return;
    // A zombie still passes kill -0 until the parent reaps it. It is not running.
    const state = processState(pid);
    if (!state || state.startsWith("Z")) return;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
}

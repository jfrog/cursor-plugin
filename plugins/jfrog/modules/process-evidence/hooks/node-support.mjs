// Process evidence stores events with node:sqlite, which loads without a flag
// from Node 22.13. The plugins run whatever node is on PATH, so the hook
// checks the version before it loads the capability.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const MIN_MAJOR = 22;
const MIN_MINOR = 13;
const DAY_MS = 24 * 60 * 60 * 1000;
const STAMP_FILE = ".unsupported-node-warned";

/** True when this Node can load node:sqlite (22.13 or newer). */
export function nodeSupportsSqlite(version = process.versions.node) {
  const [major, minor] = String(version).split(".").map(Number);
  if (!Number.isFinite(major) || !Number.isFinite(minor)) return false;
  return major > MIN_MAJOR || (major === MIN_MAJOR && minor >= MIN_MINOR);
}

/**
 * Warn about an old Node at most once a day, using a stamp file in the data
 * dir. Never throws: a read-only or missing data dir only means the warning
 * may repeat.
 * @returns {boolean} true when the caller should log the warning now
 */
export function shouldWarnUnsupportedNode(dir, now = Date.now()) {
  const stamp = path.join(dir, STAMP_FILE);
  try {
    // lstat: a symbolic link at the stamp path is never followed.
    if (now - fs.lstatSync(stamp).mtimeMs < DAY_MS) return false;
  } catch {
    /* no stamp yet */
  }
  // The stamp entry is never opened for writing: a link planted there would
  // make the write land on its target. A new temp file is created
  // exclusively, stamped, and renamed over the entry, which replaces a link
  // instead of following it.
  const temp = path.join(
    dir,
    `${STAMP_FILE}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`,
  );
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(temp, "", { flag: "wx", mode: 0o600 });
    fs.utimesSync(temp, now / 1000, now / 1000);
    fs.renameSync(temp, stamp);
  } catch {
    // Warn anyway; drop the temp file if it was created.
    try {
      fs.unlinkSync(temp);
    } catch {
      /* never created, or already renamed */
    }
  }
  return true;
}

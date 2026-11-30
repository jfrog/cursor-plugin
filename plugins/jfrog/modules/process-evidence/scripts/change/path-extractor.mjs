import os from "node:os";
import path from "node:path";

import * as rec from "../storage/record.mjs";

function expandUser(p) {
  if (!p) return p;
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  return p;
}

function canonicalPath(p, cwd) {
  p = expandUser(p);
  if (!path.isAbsolute(p) && cwd) p = path.join(expandUser(cwd), p);
  return path.resolve(p);
}

// Paths named in the tool input. Shell commands aren't parsed: a text scan
// can't tell what a command wrote (see process-evidence-design.md §3).
function pathsTouched(record) {
  const out = [];
  const seen = new Set();
  const cwd = rec.eventCwd(record);
  function add(p) {
    if (typeof p !== "string" || !p) return;
    p = canonicalPath(p, cwd);
    if (seen.has(p)) return;
    seen.add(p);
    out.push(p);
  }
  const filePath = rec.hookPayload(record).file_path;
  add(filePath);
  const ti = rec.toolInput(record);
  add(ti.file_path);
  add(ti.notebook_path);
  add(ti.path);
  return out;
}

export { pathsTouched, canonicalPath };

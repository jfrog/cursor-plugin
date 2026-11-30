import path from "node:path";

import { defaultDbPath } from "../data-paths.mjs";
import { openDb } from "./db.mjs";

export function defaultFileEditsPath() {
  if (process.env.FILE_EDITS) return path.resolve(process.env.FILE_EDITS);
  return defaultDbPath();
}

function skipCid(cid) {
  if (!cid) return true;
  const s = String(cid);
  return s.endsWith("-probe") || s.startsWith("hook-") || s === "unknown";
}

function normRel(relPath) {
  return String(relPath).replace(/\\/g, "/");
}

/** Which sessions edited which repo-relative path (`file_edits` table). */
export class FileEdits {
  constructor(filePath) {
    this.path = filePath || defaultFileEditsPath();
    this.db = openDb(this.path);
  }

  /** True if a new row was added, false if it existed or the id is skipped. */
  noteEdit(repoRoot, relPath, sessionId) {
    if (!repoRoot || !relPath || skipCid(sessionId)) return false;
    const { changes } = this.db
      .prepare(
        "INSERT OR IGNORE INTO file_edits (repo_root, rel_path, session_id) VALUES (?, ?, ?)",
      )
      .run(path.resolve(repoRoot), normRel(relPath), String(sessionId));
    return changes > 0;
  }

  /**
   * Drop every session edit of these repo-relative paths. Returns the
   * session ids whose rows were deleted.
   */
  forget(repoRoot, relPaths) {
    const sessions = new Set();
    if (!repoRoot) return sessions;
    const root = path.resolve(repoRoot);
    const sel = this.db.prepare(
      "SELECT session_id FROM file_edits WHERE repo_root = ? AND rel_path = ?",
    );
    const del = this.db.prepare(
      "DELETE FROM file_edits WHERE repo_root = ? AND rel_path = ?",
    );
    for (const rel of relPaths || []) {
      for (const r of sel.all(root, normRel(rel))) sessions.add(r.session_id);
      del.run(root, normRel(rel));
    }
    return sessions;
  }

  sessionIdsFor(repoRoot, relPath) {
    if (!repoRoot || !relPath) return [];
    return this.db
      .prepare(
        "SELECT session_id FROM file_edits WHERE repo_root = ? AND rel_path = ? ORDER BY id",
      )
      .all(path.resolve(repoRoot), normRel(relPath))
      .map((r) => r.session_id);
  }

  sessionIdsForPaths(repoRoot, relPaths) {
    const out = new Set();
    for (const rel of relPaths || []) {
      for (const id of this.sessionIdsFor(repoRoot, rel)) out.add(id);
    }
    return out;
  }
}

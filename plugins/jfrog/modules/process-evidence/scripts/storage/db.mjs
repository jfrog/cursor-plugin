// SQLite storage for process-evidence state (node:sqlite, Node >= 22.13).
//
// One DB file per data dir holds every table. Hook processes, the git watcher
// and the publish worker open it concurrently: WAL + busy_timeout serialise
// writers, and withTx() gives each read-modify-write its own IMMEDIATE
// transaction so no update is lost.

import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

import { createLogger } from "../../../core/logger.mjs";

const log = createLogger("pe-db", { scope: "processEvidence" });

const require = createRequire(import.meta.url);

const BUSY_TIMEOUT_MS = 5000;

// The DB holds prompts and tool inputs. Owner-only, like evidence.key.
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

/**
 * Create the DB file owner-only, or make an existing one owner-only. SQLite
 * gives the -wal and -shm files the main file's mode. The parent dir is not
 * changed when it already exists: MONITORING_DB can point anywhere. POSIX
 * only; a chmod that fails (a file we do not own) is logged and skipped.
 */
function restrictDbFile(dbPath) {
  if (process.platform === "win32") return;
  try {
    fs.closeSync(fs.openSync(dbPath, "a", FILE_MODE));
  } catch {
    return;
  }
  for (const p of [dbPath, dbPath + "-wal", dbPath + "-shm"]) {
    try {
      if ((fs.statSync(p).mode & 0o077) !== 0) fs.chmodSync(p, FILE_MODE);
    } catch (exc) {
      if (exc?.code !== "ENOENT") {
        log.warn("db chmod failed", { path: p, error: exc?.code });
      }
    }
  }
}

// Hooks share stderr with the harness. Node 22.x prints an ExperimentalWarning
// when node:sqlite loads; drop that one warning and pass everything else on.
function loadSqlite() {
  const original = process.emitWarning;
  process.emitWarning = function (warning, ...args) {
    const msg = typeof warning === "string" ? warning : warning?.message;
    if (/sqlite/i.test(msg || "")) return;
    return original.call(this, warning, ...args);
  };
  try {
    return require("node:sqlite");
  } finally {
    process.emitWarning = original;
  }
}

const { DatabaseSync } = loadSqlite();

// Append-only once released: never edit a shipped entry, add a new one
// instead. Nothing has shipped yet, so the schema is one baseline.
const MIGRATIONS = [
  `
  CREATE TABLE hooks_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT,
    received_at_ms INTEGER,
    payload TEXT NOT NULL
  );
  CREATE INDEX hooks_events_session_received
    ON hooks_events (session_id, received_at_ms, id);

  CREATE TABLE file_edits (
    id INTEGER PRIMARY KEY,
    repo_root TEXT NOT NULL,
    rel_path TEXT NOT NULL,
    session_id TEXT NOT NULL,
    UNIQUE (repo_root, rel_path, session_id)
  );
  CREATE INDEX file_edits_session ON file_edits (session_id);

  CREATE TABLE watched_repos (
    repo_root TEXT PRIMARY KEY
  );
  CREATE TABLE remote_ref_tips (
    repo_root TEXT NOT NULL,
    remote_ref TEXT NOT NULL,
    sha TEXT,
    PRIMARY KEY (repo_root, remote_ref)
  );
  CREATE TABLE acked_commits (
    repo_root TEXT NOT NULL,
    commit_sha TEXT NOT NULL,
    acked_at_ms INTEGER NOT NULL,
    outcome TEXT NOT NULL,
    -- Signed commit evidence (evidence/queue.mjs). NULL status: none expected.
    commit_sessions_evidence_status TEXT,
    commit_sessions_evidence_next_attempt_ms INTEGER,
    commit_sessions_evidence_json TEXT,
    PRIMARY KEY (repo_root, commit_sha)
  );
  CREATE INDEX acked_commits_sessions_evidence_due
    ON acked_commits (commit_sessions_evidence_next_attempt_ms)
    WHERE commit_sessions_evidence_status = 'pending';

  -- Sessions of a not yet acked commit that already uploaded, so a retry
  -- does not PUT them again (a repo without Overwrite refuses it with 403).
  CREATE TABLE commit_session_uploads (
    repo_root TEXT NOT NULL,
    commit_sha TEXT NOT NULL,
    session_id TEXT NOT NULL,
    target TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    uploaded_at_ms INTEGER NOT NULL,
    PRIMARY KEY (repo_root, commit_sha, session_id)
  );

  CREATE TABLE kv (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at_ms INTEGER NOT NULL
  );
  `,
];

export const SCHEMA_VERSION = MIGRATIONS.length;

const cache = new Map();
const txDepth = new WeakMap();

/**
 * Run fn inside a BEGIN IMMEDIATE transaction. A nested call joins the outer
 * transaction. Throwing rolls everything back and rethrows.
 */
export function withTx(db, fn) {
  const depth = txDepth.get(db) || 0;
  if (depth > 0) {
    txDepth.set(db, depth + 1);
    try {
      return fn(db);
    } finally {
      txDepth.set(db, depth);
    }
  }
  db.exec("BEGIN IMMEDIATE");
  txDepth.set(db, 1);
  try {
    const out = fn(db);
    db.exec("COMMIT");
    return out;
  } catch (exc) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* already rolled back */
    }
    throw exc;
  } finally {
    txDepth.set(db, 0);
  }
}

function migrate(db) {
  withTx(db, () => {
    const current = db.prepare("PRAGMA user_version").get().user_version;
    for (let v = current; v < MIGRATIONS.length; v++) db.exec(MIGRATIONS[v]);
    if (current < MIGRATIONS.length) {
      db.exec(`PRAGMA user_version = ${MIGRATIONS.length}`);
    }
  });
}

/**
 * Open (or reuse) the process-wide connection for dbPath, creating the file,
 * its parent dir and the schema as needed.
 * @param {string} dbPath
 * @returns {import("node:sqlite").DatabaseSync}
 */
export function openDb(dbPath) {
  const key = path.resolve(dbPath);
  const hit = cache.get(key);
  if (hit && hit.isOpen !== false) return hit;
  const t0 = performance.now();
  fs.mkdirSync(path.dirname(key), { recursive: true, mode: DIR_MODE });
  restrictDbFile(key);
  const db = new DatabaseSync(key);
  db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = NORMAL");
  migrate(db);
  cache.set(key, db);
  log.debug("db opened", {
    path: key,
    ms: Math.round(performance.now() - t0),
  });
  return db;
}

/** Close the cached connection for dbPath (tests; Windows needs it to delete the file). */
export function closeDb(dbPath) {
  const key = path.resolve(dbPath);
  const db = cache.get(key);
  if (!db) return;
  cache.delete(key);
  try {
    db.close();
  } catch {
    /* already closed */
  }
}

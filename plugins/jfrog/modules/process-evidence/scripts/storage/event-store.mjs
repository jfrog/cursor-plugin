import { Handler } from "../pipeline.mjs";
import { defaultDbPath } from "../data-paths.mjs";
import { openDb } from "./db.mjs";
import { sessionId } from "./record.mjs";
export { defaultDbPath };

function toRecord(row) {
  const record = JSON.parse(row.payload);
  // In-memory only: the DB row id, never part of the stored JSON.
  Object.defineProperty(record, "_id", { value: row.id, enumerable: false });
  return record;
}

export class EventStore {
  constructor(filePath) {
    this.path = filePath || defaultDbPath();
    this._db = null;
    this._stmts = new Map();
    openDb(this.path); // create the file and schema up front
  }

  // openDb() hands back the cached connection; re-prepare if it was replaced
  // (closeDb() in tests, or a long-lived handler outliving a close).
  _stmt(sql) {
    const db = openDb(this.path);
    if (db !== this._db) {
      this._db = db;
      this._stmts.clear();
    }
    let stmt = this._stmts.get(sql);
    if (!stmt) {
      stmt = db.prepare(sql);
      this._stmts.set(sql, stmt);
    }
    return stmt;
  }

  append(record) {
    this._stmt(
      "INSERT INTO hooks_events (session_id, received_at_ms, payload) VALUES (?, ?, ?)",
    ).run(
      sessionId(record),
      Number.isFinite(record.timestamp_ms) ? record.timestamp_ms : null,
      JSON.stringify(record),
    );
  }

  eventsFor(cid) {
    return this._stmt(
      "SELECT id, payload FROM hooks_events WHERE session_id = ? ORDER BY received_at_ms, id",
    )
      .all(cid)
      .map(toRecord);
  }
}

export class StoreHandler extends Handler {
  constructor(dbPath) {
    super();
    this.dbPath = dbPath || defaultDbPath();
    this._store = null;
  }

  _get() {
    if (!this._store) this._store = new EventStore(this.dbPath);
    return this._store;
  }

  handle(record, ctx) {
    try {
      this._get().append(record);
    } catch (exc) {
      ctx.warn("event store append failed: " + exc);
    }
    return null;
  }
}

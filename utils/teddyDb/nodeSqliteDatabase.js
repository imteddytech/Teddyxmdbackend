'use strict';

/**
 * node:sqlite adapter — a better-sqlite3-compatible façade over Node's built-in
 * SQLite. Node compiles SQLite into the binary itself, so there is no native
 * addon to build, no ABI to match and no WASM snapshot to keep in memory.
 * Requires Node >= 22.13 (unflagged) — see SQLITE_MIN_NODE below.
 *
 * Why this exists: better-sqlite3 ships prebuilt binaries only for the ABIs
 * current at its release. On a newer Node the binary is either missing (npm 11
 * gates install scripts) or built for an older ABI, the probe fails, and the
 * bot drops to the sql.js WASM fallback — which holds the whole database in
 * RAM and rewrites the file on every write. On a 308 MB panel that is fatal.
 *
 * API parity that the callers rely on (verified against database.js):
 *   prepare(sql) -> { run(...args), get(...args), all(...args) }
 *   exec(sql)            multi-statement scripts
 *   pragma(text, opts)   setter form AND 'name' getter form, { simple: true }
 *   transaction(fn)      returns a CALLABLE wrapper (not executed on creation),
 *                        nestable, and rejects async callbacks
 *   backup(path)         returns a Promise, like better-sqlite3
 *   close()
 */

const fs = require('fs');

// Unflagged `node:sqlite` (no --experimental-sqlite) landed in 22.13 / 23.4.
const SQLITE_MIN_NODE = [22, 13, 0];

function nodeSupportsSqlite() {
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major > 22) return true;
  if (major === 22) return minor >= 13;
  if (major === 23) return minor >= 4;
  return false;
}

/** Returns the constructor (DatabaseSync / Database) or null when unavailable. */
function loadConnector() {
  if (!nodeSupportsSqlite()) return null;
  let mod;
  try {
    mod = require('node:sqlite');
  } catch (_) {
    return null;
  }
  // 26.x renamed DatabaseSync -> Database; keep a shim for both.
  const Connector = mod.DatabaseSync || mod.Database || null;
  if (!Connector) return null;
  return { Connector, version: mod.constants ? undefined : undefined };
}

// node:sqlite rejects booleans and undefined; normalise before binding.
function normalise(value) {
  if (value === undefined) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'bigint') return value;
  return value;
}

// Rows come back with a null prototype; hand callers ordinary objects.
function toPlainRow(row) {
  if (!row || typeof row !== 'object') return row;
  return Object.assign({}, row);
}

// node:sqlite returns BigInt for lastInsertRowid once values exceed 2^53;
// better-sqlite3 always returns a Number. Keep the caller-visible type stable.
function toNumberIfSafe(value) {
  return typeof value === 'bigint' && value <= BigInt(Number.MAX_SAFE_INTEGER)
    ? Number(value)
    : value;
}

class NodeSqliteStatement {
  constructor(statement) {
    this._statement = statement;
  }

  run(...args) {
    const result = this._statement.run(...args.map(normalise));
    return {
      changes: toNumberIfSafe(result.changes),
      lastInsertRowid: toNumberIfSafe(result.lastInsertRowid),
    };
  }

  get(...args) {
    return toPlainRow(this._statement.get(...args.map(normalise)));
  }

  all(...args) {
    return this._statement.all(...args.map(normalise)).map(toPlainRow);
  }

  /** better-sqlite3 chaining helpers that this codebase never uses, kept inert. */
  pluck() { return this; }
  raw() { return this; }
}

class NodeSqliteDatabase {
  constructor(filePath, options) {
    if (!NodeSqliteDatabase.Connector) {
      throw new Error('[DB] node:sqlite is not available on this Node build');
    }
    const openOptions = options && typeof options === 'object' ? options : {};
    this.filePath = filePath;
    this.name = filePath;
    this.open = true;
    this._depth = 0;
    this._db = new NodeSqliteDatabase.Connector(filePath, openOptions);
  }

  prepare(sql) {
    return new NodeSqliteStatement(this._db.prepare(sql));
  }

  exec(sql) {
    this._db.exec(sql);
    return this;
  }

  /**
   * better-sqlite3's pragma() takes both forms:
   *   pragma('journal_mode = WAL')            -> setter, result ignored
   *   pragma('integrity_check', {simple:true})-> first column of the first row
   * Everything else returns an array of row objects.
   */
  pragma(text, options = {}) {
    const statement = String(text).trim();
    if (!statement) return [];
    const isSetter = /^[A-Za-z_][A-Za-z0-9_]*\s*=/.test(statement);
    if (isSetter) {
      this._db.exec(`PRAGMA ${statement}`);
      return undefined;
    }
    let rows = [];
    let prepared = null;
    try {
      prepared = this._db.prepare(`PRAGMA ${statement}`);
      rows = prepared.all();
    } catch (_) {
      rows = [];
    } finally {
      try { prepared?.close?.(); } catch (_) {}
    }
    const plain = rows.map(toPlainRow);
    if (options && options.simple) {
      const first = plain[0];
      if (!first) return undefined;
      const keys = Object.keys(first);
      return keys.length ? first[keys[0]] : undefined;
    }
    return plain;
  }

  /**
   * Mirrors better-sqlite3: returns a CALLABLE wrapper. Callers build it first
   * and invoke it later — `db.transaction(fn)()`. Nested calls join the outer
   * transaction instead of issuing a second BEGIN.
   */
  transaction(callback) {
    if (typeof callback !== 'function') {
      throw new TypeError('[DB] transaction callback must be a function');
    }
    const runner = (...args) => {
      const result = callback(...args);
      if (result && typeof result.then === 'function') {
        throw new Error('[DB] async transaction callbacks are not supported');
      }
      return result;
    };
    return (...args) => {
      if (this._depth > 0) return runner(...args);
      this._db.exec('BEGIN');
      this._depth = 1;
      try {
        const result = runner(...args);
        this._db.exec('COMMIT');
        return result;
      } catch (error) {
        try { this._db.exec('ROLLBACK'); } catch (_) {}
        throw error;
      } finally {
        this._depth = 0;
      }
    };
  }

  /**
   * better-sqlite3's backup() is async and rejects if the target exists.
   * VACUUM INTO needs a non-existent path and runs outside a transaction.
   */
  backup(destination) {
    return Promise.resolve().then(() => {
      if (fs.existsSync(destination)) fs.rmSync(destination, { force: true });
      const escaped = String(destination).replace(/'/g, "''");
      this._db.exec(`VACUUM INTO '${escaped}'`);
      return { destination };
    });
  }

  close() {
    if (!this.open) return this;
    this.open = false;
    try { this._db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch (_) {}
    this._db.close();
    return this;
  }
}

NodeSqliteDatabase.Connector = null;

/** Bind the built-in connector once; returns true when usable. */
function init() {
  const loaded = loadConnector();
  if (!loaded) return false;
  NodeSqliteDatabase.Connector = loaded.Connector;
  return true;
}

function sqliteVersion() {
  try {
    const probe = new NodeSqliteDatabase(':memory:');
    const row = probe.prepare('select sqlite_version() as v').get();
    probe.close();
    return row ? row.v : null;
  } catch (_) {
    return null;
  }
}

module.exports = {
  NodeSqliteDatabase,
  isAvailable: () => Boolean(loadConnector()),
  init,
  sqliteVersion,
  SQLITE_MIN_NODE,
};

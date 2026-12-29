import { cleanAskedAt } from './asked-at.mjs';
// SQLite repository adapter — Node port of src/quest_service/sqlite_repository.py
// over node:sqlite (Node 22, builtins only). Opens quest databases
// written by the Python store in place: same tables, same migrations
// (schema_migrations versions 1-3), same record-JSON columns.
//
// Contract (behind MemoryRepository, see repository.mjs):
// - Synchronous API; every write runs in a transaction, atomic(fn)
//   groups writes and rolls back rows, events and the meta revision
//   on any exception or on the injected failNextCommit failure.
// - New writes follow the memory adapter's revision allocation (one
//   monotonic revision per write). Rows written by the Python store —
//   which groups one revision per atomic() block — are read back
//   verbatim; event seq is guarded by max(seq)+1 so grouped Python
//   events (seq ahead of the meta revision) can never collide.
// - Results keep the SQLite writer's record shape (no synthesized
//   version field; the results table has no version column). This is
//   the one known record divergence from InMemoryRepository, and it
//   already existed between the two Python implementations.
// - backup(destination) is an online, consistent copy (VACUUM INTO,
//   which reads committed WAL state) returning the copy's revision.
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import {
  lstatSync, mkdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { freezeRecord, objectEntries, parsePythonJson, stringifyPreservingPythonFloats } from './python-json.mjs';

// Record columns are Python-store JSON: writing with the
// preserving serializer keeps big ints exact and integral floats
// float-typed (plain JSON.stringify throws on BigInt and renders
// a PythonFloat as an int), and reading back through the typed
// parser restores those types. A record the typed parser refuses
// (e.g. a Python-written Infinity literal) falls back to plain
// JSON.parse, never a new refusal.
const serializeRecord = (rec) => stringifyPreservingPythonFloats(rec);

// The typed parser returns PythonObject trees (wire-order entry
// lists); store records are plain objects, exactly as the memory
// repository holds them, so convert the object nodes (leaves —
// PythonFloat, BigInt, plain scalars — keep their types).
function toPlainRecord(value) {
  if (value instanceof Number && !Number.isFinite(value.valueOf())) return value.valueOf();
  if (Array.isArray(value)) return value.map(toPlainRecord);
  if (value !== null && typeof value === 'object' && !(value instanceof Number)) {
    const out = {};
    for (const [key, item] of objectEntries(value)) {
      if (key === '__proto__') {
        Object.defineProperty(out, key, {
          value: toPlainRecord(item), writable: true, enumerable: true, configurable: true,
        });
      } else {
        out[key] = toPlainRecord(item);
      }
    }
    return out;
  }
  return value;
}

function parseRecord(text) {
  // Ignore digits in strings (especially ISO timestamps). Native JSON
  // preserves every small integer; route floats and large ints through
  // the typed decoder so a replay never rounds them.
  const tokens = /"(?:[^"\\]|\\.)*"|(-?\d{16}|-?\d+[.eE]|-0|NaN|Infinity)/g;
  let match;
  while ((match = tokens.exec(text)) && !match[1]) { /* quoted string */ }
  if (!match) return JSON.parse(text);
  try {
    return toPlainRecord(parsePythonJson(text));
  } catch {
    return JSON.parse(text);
  }
}

// Migrations mirror MIGRATIONS in src/quest_service/sqlite_repository.py
// statement for statement. Do not edit applied migrations; append only.
export const MIGRATIONS = [
  {
    version: 1,
    sql: `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE goals (id TEXT PRIMARY KEY, leader TEXT, state TEXT, version INTEGER NOT NULL, revision INTEGER NOT NULL, record TEXT NOT NULL);
CREATE TABLE quests (id TEXT PRIMARY KEY, leader TEXT, goal_id TEXT, state TEXT, version INTEGER NOT NULL, revision INTEGER NOT NULL, record TEXT NOT NULL);
CREATE TABLE objectives (id TEXT PRIMARY KEY, leader TEXT, status TEXT, goal_id TEXT, quest TEXT, parent TEXT, version INTEGER NOT NULL, revision INTEGER NOT NULL, record TEXT NOT NULL);
CREATE TABLE focus (leader TEXT PRIMARY KEY, version INTEGER NOT NULL, revision INTEGER NOT NULL, record TEXT NOT NULL);
CREATE TABLE events (seq INTEGER PRIMARY KEY, revision INTEGER NOT NULL, type TEXT, leader TEXT, entity_id TEXT, record TEXT NOT NULL);
CREATE TABLE objective_events (rowid INTEGER PRIMARY KEY AUTOINCREMENT, objective_id TEXT, kind TEXT, record TEXT NOT NULL);
CREATE TABLE claims (key TEXT PRIMARY KEY, leader TEXT, objective_id TEXT, version INTEGER NOT NULL, revision INTEGER NOT NULL, record TEXT NOT NULL);
CREATE TABLE attempts (id TEXT PRIMARY KEY, leader TEXT, objective_id TEXT, state TEXT, version INTEGER NOT NULL, revision INTEGER NOT NULL, record TEXT NOT NULL);
CREATE TABLE signals (kind TEXT NOT NULL, key TEXT NOT NULL, leader TEXT, version INTEGER NOT NULL, revision INTEGER NOT NULL, record TEXT NOT NULL, PRIMARY KEY (kind, key));
CREATE TABLE results (run TEXT PRIMARY KEY, leader TEXT, revision INTEGER NOT NULL, record TEXT NOT NULL);
CREATE TABLE tokens (id TEXT PRIMARY KEY, leader TEXT, secret TEXT, revoked INTEGER NOT NULL DEFAULT 0, version INTEGER NOT NULL, revision INTEGER NOT NULL, record TEXT NOT NULL);
CREATE TABLE idempotency (scope_key TEXT PRIMARY KEY, record TEXT NOT NULL);
CREATE TABLE imports (id TEXT PRIMARY KEY, leader TEXT, state TEXT, version INTEGER NOT NULL, revision INTEGER NOT NULL, record TEXT NOT NULL);
CREATE TABLE settings (name TEXT NOT NULL, key TEXT NOT NULL, version INTEGER NOT NULL, revision INTEGER NOT NULL, record TEXT NOT NULL, PRIMARY KEY (name, key));
INSERT INTO meta (key, value) VALUES ('revision', '0');
`,
  },
  {
    version: 2,
    sql: `
CREATE INDEX idx_objectives_leader ON objectives (leader);
CREATE INDEX idx_objectives_quest ON objectives (quest);
CREATE INDEX idx_objectives_goal ON objectives (goal_id);
CREATE INDEX idx_quests_leader ON quests (leader);
CREATE INDEX idx_goals_leader ON goals (leader);
CREATE INDEX idx_events_leader ON events (leader);
CREATE INDEX idx_objective_events_objective ON objective_events (objective_id, kind);
CREATE INDEX idx_attempts_objective ON attempts (objective_id);
CREATE INDEX idx_claims_leader ON claims (leader);
CREATE INDEX idx_tokens_secret ON tokens (secret);
CREATE INDEX idx_imports_leader ON imports (leader);
`,
  },
  {
    version: 3,
    sql: `
CREATE TABLE routines (leader TEXT NOT NULL, routine_id TEXT NOT NULL, version INTEGER NOT NULL, revision INTEGER NOT NULL, record TEXT NOT NULL, PRIMARY KEY (leader, routine_id));
CREATE TABLE routine_firings (key TEXT PRIMARY KEY, leader TEXT, routine_id TEXT, version INTEGER NOT NULL, revision INTEGER NOT NULL, record TEXT NOT NULL);
CREATE INDEX idx_routines_leader ON routines (leader);
CREATE INDEX idx_routine_firings_leader ON routine_firings (leader, routine_id);
`,
  },
];

export const STORE_TABLES = Object.freeze([
  'goals', 'quests', 'objectives', 'focus', 'events', 'objective_events',
  'claims', 'attempts', 'signals', 'results', 'tokens', 'idempotency',
  'imports', 'settings', 'routines', 'routine_firings',
]);

export class StoreUnavailable extends Error {
  constructor(message) {
    super(message);
    this.name = 'StoreUnavailable';
  }
}

// A database whose applied schema versions are not a prefix of the
// known migrations. Refused before any migration write so rows and
// the meta revision are left exactly as found.
export class UnsupportedSchemaError extends StoreUnavailable {
  constructor(message) {
    super(message);
    this.name = 'UnsupportedSchemaError';
  }
}

const clone = (v) => (v == null ? v : structuredClone(v));
const KNOWN_VERSIONS = new Set(MIGRATIONS.map((m) => m.version));

const SIDECAR_SUFFIXES = ['', '-wal', '-shm', '-journal'];

// Lexical existence (a dangling symlink counts), unlike existsSync
// which follows links and reports false for one.
function lexists(path) {
  try {
    lstatSync(path);
    return true;
  } catch (err) {
    if (err && err.code === 'ENOENT') return false;
    throw err;
  }
}

// True when two paths name the same file, however spelled: identical
// resolved strings, same device+inode (hardlinks, symlink or
// symlinked-directory aliases, case-only differences on
// case-insensitive filesystems), or the same realpath. A dangling
// symlink at `b` naming `a` also counts (stat/realpath fail on `b`).
function sameFile(a, b) {
  const ra = resolve(a);
  const rb = resolve(b);
  if (ra === rb) return true;
  try {
    const sa = statSync(ra);
    const sb = statSync(rb);
    if (sa.dev === sb.dev && sa.ino === sb.ino) return true;
  } catch { /* one side may not exist yet */ }
  try {
    if (realpathSync(ra) === realpathSync(rb)) return true;
  } catch { /* one side may not exist yet */ }
  try {
    if (lstatSync(rb).isSymbolicLink()) {
      const target = resolve(dirname(rb), readlinkSync(rb));
      if (target === ra) return true;
      try {
        if (realpathSync(target) === realpathSync(ra)) return true;
      } catch { /* dangling chain */ }
      try {
        const st = statSync(target);
        const ss = statSync(ra);
        if (st.dev === ss.dev && st.ino === ss.ino) return true;
      } catch { /* dangling chain */ }
    }
  } catch { /* no link at b */ }
  return false;
}

function removeFileAndSidecars(path) {
  for (const suffix of SIDECAR_SUFFIXES) {
    rmSync(`${path}${suffix}`, { force: true });
  }
}

const validatedTables = new Map(Object.entries({
  goal: 'goals', quest: 'quests', objective: 'objectives', claim: 'claims',
  attempt: 'attempts', signal: 'signals', import: 'imports', routine: 'routines',
  routineFiring: 'routine_firings',
}));

export class SqliteRepository {
  constructor(path) {
    this.path = String(path);
    this._conn = null;
    this._txnDepth = 0;
    this._txnSavedRevision = null;
    this.failNextCommit = false;
    this.revision = 0;
    this._open();
  }

  // ---------- lifecycle ----------
  _open() {
    if (this.path !== ':memory:') {
      mkdirSync(dirname(resolve(this.path)), { recursive: true });
    }
    let conn;
    try {
      conn = new DatabaseSync(this.path);
      conn.exec('PRAGMA journal_mode=WAL');
      conn.exec('PRAGMA synchronous=FULL');
      conn.exec('PRAGMA foreign_keys=ON');
      conn.exec('PRAGMA busy_timeout=5000');
    } catch (err) {
      try { conn?.close(); } catch { /* best effort */ }
      throw new StoreUnavailable(`cannot open sqlite store at ${this.path}: ${err.message}`);
    }
    this._conn = conn;
    this._generation = (this._generation ?? 0) + 1;
    this._views = new Map();
    this._dataVersion = conn.prepare('PRAGMA data_version').get().data_version;
    try {
      this._migrate();
      const row = conn.prepare("SELECT value FROM meta WHERE key = 'revision'").get();
      const revision = row ? Number(row.value) : NaN;
      if (!Number.isInteger(revision) || revision < 0) {
        throw new UnsupportedSchemaError(
          `unsupported schema in ${this.path}: meta revision is missing or not an integer`,
        );
      }
      this.revision = revision;
      this._initReplayExpiry();
      for (const table of validatedTables.values()) {
        conn.exec(`CREATE INDEX IF NOT EXISTS idx_${table}_revision ON ${table}(revision)`);
      }
    } catch (err) {
      try { conn.close(); } catch { /* best effort */ }
      this._conn = null;
      if (err instanceof StoreUnavailable) throw err;
      throw new StoreUnavailable(`cannot open sqlite store at ${this.path}: ${err.message}`);
    }
  }

  _tableNames() {
    return new Set(
      this._conn.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name),
    );
  }

  _migrate() {
    const conn = this._conn;
    const tables = this._tableNames();
    let applied = [];
    if (tables.has('schema_migrations')) {
      applied = conn.prepare('SELECT version FROM schema_migrations ORDER BY version')
        .all().map((r) => Number(r.version));
    } else if (STORE_TABLES.some((t) => tables.has(t)) || tables.has('meta')) {
      // Quest tables without a migration ledger: not a schema this
      // adapter (or the old writer) produced. Refuse untouched.
      throw new UnsupportedSchemaError(
        `unsupported schema in ${this.path}: quest tables present without schema_migrations`,
      );
    } else {
      conn.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
    }
    const unknown = applied.filter((v) => !KNOWN_VERSIONS.has(v));
    if (unknown.length) {
      throw new UnsupportedSchemaError(
        `unsupported schema version(s) ${unknown.join(', ')} in ${this.path}: `
        + `this build knows migrations up to ${MIGRATIONS.length}`,
      );
    }
    // Applied versions must be a contiguous prefix (1..k), as the old
    // writer records them; a gap means the file was not produced by
    // sequential migration and is refused rather than guessed at.
    for (let i = 0; i < applied.length; i += 1) {
      if (applied[i] !== i + 1) {
        throw new UnsupportedSchemaError(
          `unsupported schema in ${this.path}: migration versions ${applied.join(', ')} are not a contiguous prefix`,
        );
      }
    }
    for (const { version, sql } of MIGRATIONS) {
      if (applied.includes(version)) continue;
      conn.exec('BEGIN IMMEDIATE');
      try {
        for (const stmt of sql.split(';')) {
          const trimmed = stmt.trim();
          if (trimmed) conn.exec(trimmed);
        }
        conn.prepare("INSERT INTO schema_migrations VALUES (?, datetime('now'))").run(version);
        conn.exec('COMMIT');
      } catch (err) {
        try { conn.exec('ROLLBACK'); } catch { /* already rolled back */ }
        throw err;
      }
    }
    const after = this._tableNames();
    const missing = STORE_TABLES.filter((t) => !after.has(t));
    if (missing.length || !after.has('meta')) {
      throw new UnsupportedSchemaError(
        `unsupported schema in ${this.path}: missing table(s) ${missing.join(', ') || 'meta'}`,
      );
    }
  }

  close() {
    if (this._conn != null) {
      this._conn.close();
      this._conn = null;
    }
    this._txnDepth = 0;
    this._txnSavedRevision = null;
  }

  reopen() {
    this.close();
    this._open();
  }

  _ensure() {
    if (this._conn == null) throw new StoreUnavailable('sqlite store is closed');
    return this._conn;
  }

  // ---------- transactions ----------
  atomic(fn) {
    this._ensure();
    if (this._txnDepth > 0) {
      this._txnDepth += 1;
      try {
        return fn(this);
      } finally {
        this._txnDepth -= 1;
      }
    }
    this._conn.exec('BEGIN IMMEDIATE');
    this._txnDepth = 1;
    this._txnSavedRevision = this.revision;
    let result;
    try {
      this._syncExternalWrites();
      this._txnSavedRevision = this.revision;
      result = fn(this);
    } catch (err) {
      this._txnDepth = 0;
      const saved = this._txnSavedRevision;
      this._txnSavedRevision = null;
      this._views.clear();
      try { this._conn.exec('ROLLBACK'); } finally { this.revision = saved; }
      throw err;
    }
    if (this.failNextCommit) {
      this.failNextCommit = false;
      this._txnDepth = 0;
      const saved = this._txnSavedRevision;
      this._txnSavedRevision = null;
      this._views.clear();
      try { this._conn.exec('ROLLBACK'); } finally { this.revision = saved; }
      throw new StoreUnavailable('injected commit failure');
    }
    try {
      this._conn.exec('COMMIT');
    } catch (err) {
      this._txnDepth = 0;
      const saved = this._txnSavedRevision;
      this._txnSavedRevision = null;
      this._views.clear();
      try { this._conn.exec('ROLLBACK'); } catch { /* already rolled back */ }
      this.revision = saved;
      throw err;
    }
    this._txnDepth = 0;
    this._txnSavedRevision = null;
    return result;
  }

  _bump() {
    this.revision += 1;
    this._conn.prepare("UPDATE meta SET value = ? WHERE key = 'revision'")
      .run(String(this.revision));
    return this.revision;
  }

  clear() {
    this.atomic(() => {
      this._views.clear();
      for (const table of STORE_TABLES) this._conn.exec(`DELETE FROM ${table}`);
      this._conn.prepare("UPDATE meta SET value = '0' WHERE key = 'revision'").run();
      this.revision = 0;
    });
  }

  // ---------- generic helpers ----------
  _requireKeys(keyCols, keyVals) {
    keyVals.forEach((v, i) => {
      if (v == null) throw new Error(`record missing key field: ${keyCols[i]}`);
    });
  }

  _upsert(table, keyCols, keyVals, record, indexed = {}) {
    return this.atomic(() => {
      this._requireKeys(keyCols, keyVals);
      const conn = this._ensure();
      const rec = clone(record);
      const where = keyCols.map((c) => `${c} = ?`).join(' AND ');
      const old = conn.prepare(`SELECT * FROM ${table} WHERE ${where}`).get(...keyVals);
      const indexedCols = Object.keys(indexed);
      if (old == null) {
        rec.version ??= 1;
        rec.revision = this._bump();
        const cols = [...keyCols, ...indexedCols, 'version', 'revision', 'record'];
        const vals = [
          ...keyVals, ...indexedCols.map((c) => indexed[c]),
          rec.version, rec.revision, serializeRecord(rec),
        ];
        const placeholders = cols.map(() => '?').join(', ');
        conn.prepare(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${placeholders})`).run(...vals);
      } else {
        rec.version = Number(old.version ?? 1) + 1;
        rec.revision = this._bump();
        const cols = [...indexedCols, 'version', 'revision', 'record'];
        const vals = [
          ...indexedCols.map((c) => indexed[c]),
          rec.version, rec.revision, serializeRecord(rec),
        ];
        const sets = cols.map((c) => `${c} = ?`).join(', ');
        conn.prepare(`UPDATE ${table} SET ${sets} WHERE ${where}`).run(...vals, ...keyVals);
      }
      // Preserve rowid order and reuse unchanged rows (including their
      // validated encodings) through frequent signal and objective writes.
      const prior = this._views.get(table);
      if (prior) {
        const index = old == null ? prior.length
          : prior.findIndex((row) => keyCols.every((key, i) => row[key] === keyVals[i]));
        if (index < 0) this._views.delete(table);
        else {
          const next = prior.slice();
          const stored = this._get(table, keyCols, keyVals);
          next[index] = freezeRecord(table === 'objectives' ? cleanAskedAt(stored) : stored);
          this._views.set(table, Object.freeze(next));
        }
      }
      return clone(rec);
    });
  }

  _get(table, keyCols, keyVals) {
    const conn = this._ensure();
    const where = keyCols.map((c) => `${c} = ?`).join(' AND ');
    const row = conn.prepare(`SELECT record FROM ${table} WHERE ${where}`).get(...keyVals);
    return row ? parseRecord(row.record) : null;
  }

  largestLeader() {
    return this._ensure().prepare(
      'SELECT leader FROM objectives GROUP BY leader ORDER BY count(*) DESC, leader LIMIT 1',
    ).get()?.leader;
  }

  // Also catches non-revision writes (objective events), other connections
  // and a reopen at the same revision.
  readStamp() {
    const conn = this._ensure();
    return [this._generation, conn.prepare('SELECT total_changes() AS n').get().n,
      conn.prepare('PRAGMA data_version').get().data_version];
  }

  // Each Node upsert stamps a new revision inside BEGIN IMMEDIATE.
  // Validate the final state of every changed row, including side effects.
  changedRows(kind, since) {
    const table = validatedTables.get(kind);
    if (!table || !this._txnDepth) throw new Error('invalid change query');
    const rows = this._list(table, { where: 'revision > ?', params: [since] });
    return table === 'objectives' ? rows.map(cleanAskedAt) : rows;
  }

  _syncExternalWrites() {
    const conn = this._ensure();
    const version = conn.prepare('PRAGMA data_version').get().data_version;
    if (version !== this._dataVersion) {
      this._views.clear();
      this._dataVersion = version;
      this.revision = Number(conn.prepare("SELECT value FROM meta WHERE key = 'revision'").get().value);
    }
  }

  // Internal, read-only rows for projections. Keep one snapshot per
  // collection so a signal PUT does not evict thousands of objectives.
  // Ordinary repository list methods still return independent values.
  projectionRows(table) {
    if (!this._txnDepth) this._syncExternalWrites();
    if (!this._views.has(table)) {
      if (!['objectives', 'attempts', 'claims', 'results', 'signals', 'objective_events'].includes(table)) {
        throw new Error('unsupported read projection');
      }
      let rows = this._list(table);
      if (table === 'objectives') rows = rows.map(cleanAskedAt);
      this._views.set(table, Object.freeze(rows.map(freezeRecord)));
    }
    return this._views.get(table);
  }

  _list(table, { where = null, params = [], order = 'rowid' } = {}) {
    const conn = this._ensure();
    const sql = `SELECT record FROM ${table}`
      + (where ? ` WHERE ${where}` : '')
      + ` ORDER BY ${order}`;
    return conn.prepare(sql).all(...params).map((r) => parseRecord(r.record));
  }

  _filterList(table, clauses) {
    // clauses: [[column, value|null], ...]; null means "no filter".
    const active = clauses.filter(([, v]) => v != null);
    return this._list(table, {
      where: active.length ? active.map(([c]) => `${c} = ?`).join(' AND ') : null,
      params: active.map(([, v]) => v),
    });
  }

  // goals / quests / objectives
  upsertGoal(record) {
    return this._upsert('goals', ['id'], [record.id], record, { leader: record.leader ?? null, state: record.state ?? null });
  }
  getGoal(id) { return this._get('goals', ['id'], [id]); }
  listGoals(leader = null) { return this._filterList('goals', [['leader', leader]]); }

  upsertQuest(record) {
    return this._upsert('quests', ['id'], [record.id], record, {
      leader: record.leader ?? null, goal_id: record.goal_id ?? null, state: record.state ?? null,
    });
  }
  // NOT-1689: single conditional write per full Quest ID — one
  // UPDATE ... WHERE id = ? AND version = ? against the quests table.
  // Zero matched rows (missing Quest or stale expected version)
  // writes nothing, bumps no revision and returns null; the last
  // successful conditional write wins.
  conditionalUpsertQuest(record, expectedVersion) {
    return this.atomic(() => {
      this._requireKeys(['id'], [record.id]);
      const conn = this._ensure();
      const rec = clone(record);
      const expected = Number(expectedVersion);
      if (!Number.isInteger(expected)) return null;
      const newVersion = expected + 1;
      const newRevision = this.revision + 1;
      rec.version = newVersion;
      rec.revision = newRevision;
      const { changes } = conn.prepare(
        'UPDATE quests SET leader = ?, goal_id = ?, state = ?, version = ?, revision = ?, record = ? '
        + 'WHERE id = ? AND version = ?',
      ).run(
        rec.leader ?? null, rec.goal_id ?? null, rec.state ?? null,
        newVersion, newRevision, serializeRecord(rec), record.id, expected,
      );
      if (changes === 0) return null;
      this.revision = newRevision;
      conn.prepare("UPDATE meta SET value = ? WHERE key = 'revision'").run(String(newRevision));
      return clone(rec);
    });
  }
  getQuest(id) { return this._get('quests', ['id'], [id]); }
  listQuests(leader = null) { return this._filterList('quests', [['leader', leader]]); }

  upsertObjective(record) {
    record = cleanAskedAt(record);
    return this._upsert('objectives', ['id'], [record.id], record, {
      leader: record.leader ?? null, status: record.status ?? null,
      goal_id: record.goal_id ?? null, quest: record.quest ?? null, parent: record.parent ?? null,
    });
  }
  getObjective(id) { return cleanAskedAt(this._get('objectives', ['id'], [id])); }
  listObjectives(leader = null) { return this._filterList('objectives', [['leader', leader]]).map(cleanAskedAt); }

  getFocus(leader) { return this._get('focus', ['leader'], [leader]); }
  setFocus(leader, focus) {
    return this.atomic(() => {
      const old = this.getFocus(leader);
      const rec = {
        leader,
        focus: [...focus],
        version: old ? Number(old.version ?? 1) + 1 : 1,
      };
      // Preserve any extra fields on the existing record (the old
      // writer does the same); fresh records carry only the contract
      // fields, matching the memory adapter.
      if (old) {
        for (const [k, v] of Object.entries(old)) {
          if (!(k in rec) && k !== 'revision') rec[k] = clone(v);
        }
      }
      rec.revision = this._bump();
      this._ensure().prepare(
        'INSERT INTO focus (leader, version, revision, record) VALUES (?, ?, ?, ?) '
        + 'ON CONFLICT(leader) DO UPDATE SET version = excluded.version, '
        + 'revision = excluded.revision, record = excluded.record',
      ).run(leader, rec.version, rec.revision, serializeRecord(rec));
      return clone(rec);
    });
  }

  appendEvent(record) {
    return this.atomic(() => {
      const rec = clone(record);
      rec.revision = this._bump();
      // A single commit can emit several events; keep their cursors
      // distinct and ahead of every seq the old writer left behind.
      const last = this._conn.prepare('SELECT MAX(seq) AS m FROM events').get().m;
      rec.seq = Math.max(rec.revision, Number(last ?? 0) + 1);
      this._conn.prepare(
        'INSERT INTO events (seq, revision, type, leader, entity_id, record) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(rec.seq, rec.revision, rec.type ?? null, rec.leader ?? null, rec.entity_id ?? null, serializeRecord(rec));
      return clone(rec);
    });
  }
  listEvents(after = 0) {
    return this._list('events', { where: 'seq > ?', params: [after], order: 'seq' });
  }
  journalEvents(after = 0) { return this.listEvents(after); }

  upsertClaim(record) {
    return this._upsert('claims', ['key'], [record.key], record, {
      leader: record.leader ?? null, objective_id: record.objective_id ?? null,
    });
  }
  getClaim(key) { return this._get('claims', ['key'], [key]); }
  listClaims(leader = null, key = null) {
    return this._filterList('claims', [['leader', leader], ['key', key]]);
  }
  deleteClaim(key) {
    return this.atomic(() => {
      this._views.delete('claims');
      const { changes } = this._ensure().prepare('DELETE FROM claims WHERE key = ?').run(key);
      if (changes === 0) return false;
      this._bump();
      return true;
    });
  }

  upsertAttempt(record) {
    return this._upsert('attempts', ['id'], [record.id], record, {
      leader: record.leader ?? null, objective_id: record.objective_id ?? null, state: record.state ?? null,
    });
  }
  getAttempt(id) { return this._get('attempts', ['id'], [id]); }
  listAttempts(objectiveId = null) {
    return this._filterList('attempts', [['objective_id', objectiveId]]);
  }

  putObjectiveEvent(record) {
    return this.atomic(() => {
      const rec = clone(record);
      this._ensure().prepare(
        'INSERT INTO objective_events (objective_id, kind, record) VALUES (?, ?, ?)',
      ).run(rec.objective_id ?? null, rec.kind ?? null, serializeRecord(rec));
      const events = this._views.get('objective_events');
      if (events) this._views.set('objective_events',
        Object.freeze([...events, freezeRecord(parseRecord(serializeRecord(rec)))]));
      return clone(rec);
    });
  }
  listObjectiveEvents(objectiveId, kind = null) {
    return this._filterList('objective_events', [['objective_id', objectiveId], ['kind', kind]]);
  }

  putSignal(record) {
    return this._upsert('signals', ['kind', 'key'], [record.kind, record.key], record, {
      leader: record.leader ?? null,
    });
  }
  getSignal(kind, key) { return this._get('signals', ['kind', 'key'], [kind, key]); }
  listSignals(kind = null) { return this._filterList('signals', [['kind', kind]]); }

  putResult(record) {
    return this.atomic(() => {
      this._views.delete('results');
      this._requireKeys(['run'], [record.run]);
      const rec = clone(record);
      rec.revision = this._bump();
      // Record shape mirrors the old writer: revision stamped, no
      // synthesized version (the results table has no version column).
      this._ensure().prepare(
        'INSERT INTO results (run, leader, revision, record) VALUES (?, ?, ?, ?) '
        + 'ON CONFLICT(run) DO UPDATE SET leader = excluded.leader, '
        + 'revision = excluded.revision, record = excluded.record',
      ).run(rec.run, rec.leader ?? null, rec.revision, serializeRecord(rec));
      return clone(rec);
    });
  }
  getResult(run) { return this._get('results', ['run'], [run]); }
  listResults() { return this._list('results'); }

  putToken(record) {
    return this._upsert('tokens', ['id'], [record.id], record, {
      leader: record.leader ?? null, secret: record._secret ?? null, revoked: record.revoked ? 1 : 0,
    });
  }
  getToken(id) { return this._get('tokens', ['id'], [id]); }
  getTokenBySecret(secret) {
    if (!secret) return null;
    const row = this._ensure().prepare(
      'SELECT record FROM tokens WHERE secret = ? AND revoked = 0',
    ).get(secret);
    return row ? parseRecord(row.record) : null;
  }
  listTokens() { return this._list('tokens'); }

  // Auxiliary index, independent of the shared v3 record format. Triggers
  // also cover older writers. Undated legacy keys get a full first window.
  _initReplayExpiry() {
    this.atomic(() => {
      const first = !this._tableNames().has('replay_expiry');
      this._conn.exec(`
        CREATE TABLE IF NOT EXISTS replay_expiry (
          scope_key TEXT PRIMARY KEY, expires INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS replay_deadline ON replay_expiry(expires);
        CREATE TRIGGER IF NOT EXISTS replay_insert AFTER INSERT ON idempotency BEGIN
          INSERT OR REPLACE INTO replay_expiry VALUES (new.scope_key, unixepoch()+86400);
        END;
        CREATE TRIGGER IF NOT EXISTS replay_update AFTER UPDATE OF record ON idempotency BEGIN
          UPDATE replay_expiry SET expires=unixepoch()+86400 WHERE scope_key=new.scope_key;
        END;
        CREATE TRIGGER IF NOT EXISTS replay_delete AFTER DELETE ON idempotency BEGIN
          DELETE FROM replay_expiry WHERE scope_key=old.scope_key;
        END;
      `);
      if (first) this._conn.exec(
        'INSERT INTO replay_expiry SELECT scope_key, unixepoch()+86400 FROM idempotency',
      );
    });
  }

  _pruneReplays(limit) {
    return this._conn.prepare(`
      DELETE FROM idempotency WHERE scope_key IN (
        SELECT scope_key FROM replay_expiry WHERE expires <= unixepoch()
        ORDER BY expires LIMIT ?
      )
    `).run(limit).changes;
  }

  compactReplays() {
    // Startup only, before listening. Normal operation reuses freed pages
    // and drains even a synchronized legacy expiry in small write batches.
    while (this._pruneReplays(1024) === 1024) { /* more expired keys */ }
    const free = this._conn.prepare('PRAGMA freelist_count').get().freelist_count;
    const pages = this._conn.prepare('PRAGMA page_count').get().page_count;
    if (free > 1024 && free > pages / 4) this._conn.exec('VACUUM');
  }

  putIdempotency(scopeKey, record) {
    return this.atomic(() => {
      this._pruneReplays(64);
      this._requireKeys(['scope_key'], [scopeKey]);
      const rec = clone(record);
      this._ensure().prepare(
        'INSERT INTO idempotency (scope_key, record) VALUES (?, ?) '
        + 'ON CONFLICT(scope_key) DO UPDATE SET record = excluded.record',
      ).run(scopeKey, serializeRecord(rec));
      return clone(rec);
    });
  }
  getIdempotency(scopeKey) {
    const row = this._ensure().prepare(
      'SELECT record FROM idempotency JOIN replay_expiry USING(scope_key) '
      + 'WHERE scope_key = ? AND expires > unixepoch()',
    ).get(scopeKey);
    return row ? parseRecord(row.record) : null;
  }

  upsertImport(record) {
    return this._upsert('imports', ['id'], [record.id], record, {
      leader: record.leader ?? null, state: record.state ?? null,
    });
  }
  getImport(id) { return this._get('imports', ['id'], [id]); }
  listImports(leader = null) { return this._filterList('imports', [['leader', leader]]); }

  putSetting(name, key, record) {
    return this._upsert('settings', ['name', 'key'], [name, key], record);
  }
  getSetting(name, key) { return this._get('settings', ['name', 'key'], [name, key]); }

  upsertRoutine(record) {
    return this._upsert('routines', ['leader', 'routine_id'], [record.leader, record.id], record);
  }
  getRoutine(leader, routineId) {
    return this._get('routines', ['leader', 'routine_id'], [leader, routineId]);
  }
  listRoutines(leader = null) { return this._filterList('routines', [['leader', leader]]); }

  putRoutineFiring(record) {
    return this._upsert('routine_firings', ['key'], [record.key], record, {
      leader: record.leader ?? null, routine_id: record.routine_id ?? null,
    });
  }
  getRoutineFiring(key) { return this._get('routine_firings', ['key'], [key]); }
  listRoutineFirings(leader = null, routineId = null) {
    return this._filterList('routine_firings', [['leader', leader], ['routine_id', routineId]]);
  }

  // ---------- backup ----------
  backup(destination) {
    // Online backup: VACUUM INTO reads a consistent committed
    // snapshot (WAL frames included) without stopping the writer.
    // node:sqlite has no backup() API in Node 22.14; VACUUM INTO is
    // the SQL-level equivalent.
    //
    // The destination is never removed up front. The copy is built
    // and verified at a temporary path in the destination directory;
    // only then is the old destination moved aside and the copy
    // renamed into place, so a failed backup leaves the previous
    // backup intact (and a failed rename restores it). The source
    // itself is protected by file identity (device+inode / realpath),
    // not by comparing path strings, so a backup opened through a
    // symlink cannot unlink the live database via its real path.
    this._ensure();
    if (this._txnDepth > 0) {
      throw new StoreUnavailable('sqlite store: backup cannot run inside a transaction');
    }
    const dest = String(destination);
    if (!dest || dest === ':memory:') {
      throw new StoreUnavailable('sqlite store: backup destination must be a file path');
    }
    const destPath = resolve(dest);
    if (this.path !== ':memory:' && sameFile(resolve(this.path), destPath)) {
      throw new StoreUnavailable('sqlite store: backup destination must not be the store itself');
    }
    const destDir = dirname(destPath);
    mkdirSync(destDir, { recursive: true });
    if (lexists(destPath)) {
      let followed = null;
      try {
        followed = statSync(destPath);
      } catch (err) {
        if (!err || err.code !== 'ENOENT') throw err;
      }
      // A dangling symlink has no follower: renaming over it replaces
      // the link itself below, never its (missing) target.
      if (followed && !followed.isFile()) {
        throw new StoreUnavailable(`sqlite store: backup destination is not a file: ${dest}`);
      }
    }
    const stamp = `${process.pid}-${randomUUID()}`;
    const base = basename(destPath);
    const tmpPath = join(destDir, `.${base}.backup-tmp-${stamp}`);
    let revision;
    try {
      const literal = tmpPath.replaceAll("'", "''");
      this._conn.exec(`VACUUM INTO '${literal}'`);
      this._conn.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      // Verify the copy before it may replace the destination. Open
      // read-write (not read-only) so any WAL sidecar of the copy is
      // checkpointed into its main file on close.
      const check = new DatabaseSync(tmpPath);
      try {
        check.exec('PRAGMA wal_checkpoint(TRUNCATE)');
        const integ = check.prepare('PRAGMA integrity_check').get();
        const integValue = integ ? Object.values(integ)[0] : null;
        if (integValue !== 'ok') {
          throw new StoreUnavailable(
            `sqlite store: backup verification failed integrity_check: ${integValue}`,
          );
        }
        const row = check.prepare("SELECT value FROM meta WHERE key = 'revision'").get();
        if (!row) {
          throw new StoreUnavailable('sqlite store: backup verification failed: missing revision');
        }
        revision = Number(row.value);
      } finally {
        check.close();
      }
    } catch (err) {
      removeFileAndSidecars(tmpPath);
      throw err;
    }
    // Replace the destination: move the old file (and its sidecars)
    // aside first so a failed rename can restore it, then rename the
    // verified copy into place (same directory, so the rename is
    // atomic) and only then discard the old file.
    const trashPath = join(destDir, `.${base}.backup-old-${stamp}`);
    const moved = [];
    const moveAside = (from, to) => {
      if (lexists(from)) {
        renameSync(from, to);
        moved.push([from, to]);
      }
    };
    try {
      for (const suffix of SIDECAR_SUFFIXES) {
        moveAside(`${destPath}${suffix}`, `${trashPath}${suffix}`);
      }
      renameSync(tmpPath, destPath);
    } catch (err) {
      for (const [from, to] of moved.reverse()) {
        try {
          if (lexists(to) && !lexists(from)) renameSync(to, from);
        } catch { /* best-effort restore */ }
      }
      removeFileAndSidecars(tmpPath);
      throw err;
    }
    try {
      removeFileAndSidecars(trashPath);
      for (const suffix of SIDECAR_SUFFIXES.slice(1)) {
        rmSync(`${tmpPath}${suffix}`, { force: true });
      }
    } catch { /* the verified copy is in place; stale temps are harmless */ }
    return revision;
  }
}

"""SQLite Repository implementation (NOT-1608).

The quest-service repo is Python (NOT-1600 shipped the contract, typed
client and fake server in Python), so the durable store uses the stdlib
``sqlite3`` module rather than Node's ``node:sqlite``: same guarantees
(WAL, one writer, ordered migrations, typed tables) with no new
dependency and no second runtime in the deployment.

One writer process owns the database file. Every write runs in a
transaction; ``atomic()`` groups several writes into one commit with a
single global monotonic revision. A failure inside the block (or an
injected commit failure) rolls state, events and revision back.
"""
import copy
import json
import sqlite3
import threading
from contextlib import contextmanager
from pathlib import Path

from .repository import Repository

MIGRATIONS = [
    (1, """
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
"""),
    (2, """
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
"""),
    (3, """
CREATE TABLE routines (leader TEXT NOT NULL, routine_id TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, scheduler TEXT, version INTEGER NOT NULL, revision INTEGER NOT NULL, record TEXT NOT NULL, PRIMARY KEY (leader, routine_id));
CREATE TABLE routine_firings (leader TEXT NOT NULL, routine_id TEXT NOT NULL, due_at TEXT NOT NULL, objective_id TEXT, firing_id TEXT, revision INTEGER NOT NULL, record TEXT NOT NULL, PRIMARY KEY (leader, routine_id, due_at));
CREATE INDEX idx_routines_leader ON routines (leader);
CREATE INDEX idx_routine_firings_leader ON routine_firings (leader);
"""),
]

_TABLES = ["goals", "quests", "objectives", "focus", "events", "objective_events",
           "claims", "attempts", "signals", "results", "tokens", "idempotency",
           "imports", "settings", "routines", "routine_firings"]


class StoreUnavailable(RuntimeError):
    pass


class SQLiteRepository(Repository):
    def __init__(self, path):
        self.path = str(path)
        self._lock = threading.RLock()
        self._conn = None
        self._txn_depth = 0
        self._txn_revision = None
        self._txn_saved_revision = None
        self.fail_next_commit = False
        self.revision = 0
        self._open()

    # ---------- lifecycle ----------
    def _open(self):
        if self.path != ":memory:":
            Path(self.path).parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(self.path, check_same_thread=False, isolation_level=None)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA synchronous=FULL")
        conn.execute("PRAGMA foreign_keys=ON")
        conn.execute("PRAGMA busy_timeout=5000")
        self._conn = conn
        self._migrate()
        row = conn.execute("SELECT value FROM meta WHERE key='revision'").fetchone()
        self.revision = int(row["value"]) if row else 0

    def _migrate(self):
        conn = self._conn
        conn.execute("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)")
        applied = {r[0] for r in conn.execute("SELECT version FROM schema_migrations")}
        for version, sql in MIGRATIONS:
            if version in applied:
                continue
            conn.execute("BEGIN IMMEDIATE")
            try:
                for stmt in sql.split(";"):
                    stmt = stmt.strip()
                    if stmt:
                        conn.execute(stmt)
                conn.execute("INSERT INTO schema_migrations VALUES (?, datetime('now'))", (version,))
                conn.execute("COMMIT")
            except Exception:
                conn.execute("ROLLBACK")
                raise

    def close(self):
        with self._lock:
            if self._conn is not None:
                self._conn.close()
                self._conn = None

    def reopen(self):
        with self._lock:
            self.close()
            self._txn_depth = 0
            self._open()

    def _ensure(self):
        if self._conn is None:
            raise StoreUnavailable("sqlite store is closed")
        return self._conn

    # ---------- transactions ----------
    @contextmanager
    def atomic(self):
        with self._lock:
            self._ensure()
            if self._txn_depth > 0:
                self._txn_depth += 1
                try:
                    yield self
                finally:
                    self._txn_depth -= 1
                return
            self._conn.execute("BEGIN IMMEDIATE")
            self._txn_depth = 1
            self._txn_revision = None
            self._txn_saved_revision = self.revision
            try:
                yield self
            except Exception:
                self._txn_depth = 0
                try:
                    self._conn.execute("ROLLBACK")
                finally:
                    self.revision = self._txn_saved_revision
                    self._txn_revision = None
                raise
            if self.fail_next_commit:
                self.fail_next_commit = False
                self._txn_depth = 0
                try:
                    self._conn.execute("ROLLBACK")
                finally:
                    self.revision = self._txn_saved_revision
                    self._txn_revision = None
                raise StoreUnavailable("injected commit failure")
            self._conn.execute("COMMIT")
            self._txn_depth = 0
            self._txn_revision = None

    def _bump(self):
        if self._txn_revision is None:
            self.revision += 1
            self._txn_revision = self.revision
            self._conn.execute("UPDATE meta SET value=? WHERE key='revision'", (str(self.revision),))
        return self._txn_revision

    def clear(self):
        with self.atomic():
            for t in _TABLES:
                self._conn.execute(f"DELETE FROM {t}")
            self._conn.execute("UPDATE meta SET value='0' WHERE key='revision'")
            self.revision = 0
            self._txn_revision = None

    # ---------- generic helpers ----------
    def _upsert(self, table, key_cols, key_vals, record, indexed=None):
        # key_cols aligns with key_vals; `indexed` maps column->value
        with self.atomic():
            conn = self._ensure()
            rec = copy.deepcopy(record)
            where = " AND ".join(f"{c}=?" for c in key_cols)
            old = conn.execute(f"SELECT * FROM {table} WHERE {where}", list(key_vals)).fetchone()
            if old is None:
                rec.setdefault("version", 1)
                cols = list(key_cols) + list((indexed or {}).keys()) + ["version", "revision", "record"]
                vals = list(key_vals) + list((indexed or {}).values())
            else:
                rec["version"] = int(old["version"]) + 1
                cols = list((indexed or {}).keys()) + ["version", "revision", "record"]
                vals = list((indexed or {}).values())
            rec["revision"] = self._bump()
            vals += [rec.get("version", 1), rec["revision"], json.dumps(rec)]
            if old is None:
                ph = ",".join("?" * len(cols))
                conn.execute(f"INSERT INTO {table} ({','.join(cols)}) VALUES ({ph})", vals)
            else:
                sets = ", ".join(f"{c}=?" for c in cols)
                conn.execute(f"UPDATE {table} SET {sets} WHERE {where}", vals + list(key_vals))
            return copy.deepcopy(rec)

    def _get(self, table, key_cols, key_vals):
        with self._lock:
            conn = self._ensure()
            where = " AND ".join(f"{c}=?" for c in key_cols)
            row = conn.execute(f"SELECT record FROM {table} WHERE {where}", list(key_vals)).fetchone()
            return json.loads(row["record"]) if row else None

    def _list(self, table, where=None, params=(), order="rowid"):
        with self._lock:
            conn = self._ensure()
            sql = f"SELECT record FROM {table}"
            if where:
                sql += f" WHERE {where}"
            sql += f" ORDER BY {order}"
            return [json.loads(r["record"]) for r in conn.execute(sql, list(params))]

    # goals / quests / objectives
    def upsert_goal(self, record):
        return self._upsert("goals", ["id"], [record["id"]], record,
                            {"leader": record.get("leader"), "state": record.get("state")})

    def get_goal(self, goal_id):
        return self._get("goals", ["id"], [goal_id])

    def list_goals(self, leader=None):
        return self._list("goals", "leader=?" if leader else None, (leader,) if leader else ())

    def upsert_quest(self, record):
        return self._upsert("quests", ["id"], [record["id"]], record,
                            {"leader": record.get("leader"), "goal_id": record.get("goal_id"),
                             "state": record.get("state")})

    def get_quest(self, quest_id):
        return self._get("quests", ["id"], [quest_id])

    def list_quests(self, leader=None):
        return self._list("quests", "leader=?" if leader else None, (leader,) if leader else ())

    def upsert_objective(self, record):
        return self._upsert("objectives", ["id"], [record["id"]], record,
                            {"leader": record.get("leader"), "status": record.get("status"),
                             "goal_id": record.get("goal_id"), "quest": record.get("quest"),
                             "parent": record.get("parent")})

    def get_objective(self, objective_id):
        return self._get("objectives", ["id"], [objective_id])

    def list_objectives(self, leader=None):
        return self._list("objectives", "leader=?" if leader else None, (leader,) if leader else ())

    def get_focus(self, leader):
        return self._get("focus", ["leader"], [leader])

    def set_focus(self, leader, focus):
        with self.atomic():
            old = self.get_focus(leader)
            rec = {"leader": leader, "focus": list(focus),
                   "version": (int(old.get("version", 1)) + 1) if old else 1}
            rec["revision"] = self._bump()
            # preserve any extra fields (history/diagnostics set by handlers via record)
            if old:
                for k, v in old.items():
                    if k not in rec and k != "revision":
                        rec[k] = copy.deepcopy(v)
            self._conn.execute(
                "INSERT INTO focus (leader, version, revision, record) VALUES (?,?,?,?) "
                "ON CONFLICT(leader) DO UPDATE SET version=excluded.version, revision=excluded.revision, record=excluded.record",
                (leader, rec["version"], rec["revision"], json.dumps(rec)))
            return copy.deepcopy(rec)

    def append_event(self, record):
        with self.atomic():
            rec = copy.deepcopy(record)
            rec["revision"] = self._bump()
            # A single record transaction can emit child and parent events
            # at the same revision. Keep their pagination cursors distinct.
            last = self._conn.execute("SELECT MAX(seq) FROM events").fetchone()[0]
            rec["seq"] = max(rec["revision"], (last or 0) + 1)
            self._conn.execute(
                "INSERT INTO events (seq, revision, type, leader, entity_id, record) VALUES (?,?,?,?,?,?)",
                (rec["seq"], rec["revision"], rec.get("type"), rec.get("leader"),
                 rec.get("entity_id"), json.dumps(rec)))
            return copy.deepcopy(rec)

    def list_events(self, after=0):
        return self._list("events", "seq>?", (after,), order="seq")

    def upsert_claim(self, record):
        return self._upsert("claims", ["key"], [record["key"]], record,
                            {"leader": record.get("leader"), "objective_id": record.get("objective_id")})

    def get_claim(self, key):
        return self._get("claims", ["key"], [key])

    def list_claims(self, leader=None, key=None):
        clauses, params = [], []
        if leader is not None:
            clauses.append("leader=?"); params.append(leader)
        if key is not None:
            clauses.append("key=?"); params.append(key)
        return self._list("claims", " AND ".join(clauses) if clauses else None, tuple(params))

    def upsert_attempt(self, record):
        return self._upsert("attempts", ["id"], [record["id"]], record,
                            {"leader": record.get("leader"), "objective_id": record.get("objective_id"),
                             "state": record.get("state")})

    def get_attempt(self, attempt_id):
        return self._get("attempts", ["id"], [attempt_id])

    def list_attempts(self, objective_id=None):
        return self._list("attempts", "objective_id=?" if objective_id else None,
                          (objective_id,) if objective_id else ())

    def delete_claim(self, key):
        with self.atomic():
            conn = self._ensure()
            cur = conn.execute("DELETE FROM claims WHERE key=?", (key,))
            if cur.rowcount == 0:
                return False
            self._bump()
            return True

    def list_results(self):
        return self._list("results")

    # routines / routine firings (NOT-1629)
    def upsert_routine(self, record):
        return self._upsert("routines", ["leader", "routine_id"],
                            [record["leader"], record["id"]], record,
                            {"enabled": 1 if record.get("enabled") else 0,
                             "scheduler": record.get("scheduler")})

    def get_routine(self, leader, routine_id):
        return self._get("routines", ["leader", "routine_id"], [leader, routine_id])

    def list_routines(self, leader=None):
        return self._list("routines", "leader=?" if leader else None,
                          (leader,) if leader else ())

    def put_routine_firing(self, record):
        with self.atomic():
            rec = copy.deepcopy(record)
            rec["revision"] = self._bump()
            self._conn.execute(
                "INSERT INTO routine_firings (leader, routine_id, due_at, objective_id, firing_id, revision, record) "
                "VALUES (?,?,?,?,?,?,?) "
                "ON CONFLICT(leader, routine_id, due_at) DO UPDATE SET objective_id=excluded.objective_id, "
                "firing_id=excluded.firing_id, revision=excluded.revision, record=excluded.record",
                (rec.get("leader"), rec.get("routine_id"), rec.get("due_at"),
                 rec.get("objective_id"), rec.get("firing_id"), rec["revision"], json.dumps(rec)))
            return copy.deepcopy(rec)

    def get_routine_firing(self, leader, routine_id, due_at):
        return self._get("routine_firings", ["leader", "routine_id", "due_at"],
                         [leader, routine_id, due_at])

    def list_routine_firings(self, leader=None):
        return self._list("routine_firings", "leader=?" if leader else None,
                          (leader,) if leader else ())

    def put_objective_event(self, record):
        with self.atomic():
            rec = copy.deepcopy(record)
            self._conn.execute("INSERT INTO objective_events (objective_id, kind, record) VALUES (?,?,?)",
                               (rec.get("objective_id"), rec.get("kind"), json.dumps(rec)))
            return copy.deepcopy(rec)

    def list_objective_events(self, objective_id, kind=None):
        if kind:
            return self._list("objective_events", "objective_id=? AND kind=?", (objective_id, kind))
        return self._list("objective_events", "objective_id=?", (objective_id,))

    def put_signal(self, record):
        return self._upsert("signals", ["kind", "key"], [record["kind"], record["key"]], record,
                            {"leader": record.get("leader")})

    def get_signal(self, kind, key):
        return self._get("signals", ["kind", "key"], [kind, key])

    def list_signals(self, kind=None):
        return self._list("signals", "kind=?" if kind else None, (kind,) if kind else ())

    def put_result(self, record):
        with self.atomic():
            rec = copy.deepcopy(record)
            rec["revision"] = self._bump()
            self._conn.execute(
                "INSERT INTO results (run, leader, revision, record) VALUES (?,?,?,?) "
                "ON CONFLICT(run) DO UPDATE SET leader=excluded.leader, revision=excluded.revision, record=excluded.record",
                (rec.get("run"), rec.get("leader"), rec["revision"], json.dumps(rec)))
            return copy.deepcopy(rec)

    def get_result(self, run):
        return self._get("results", ["run"], [run])

    def put_token(self, record):
        return self._upsert("tokens", ["id"], [record["id"]], record,
                            {"leader": record.get("leader"), "secret": record.get("_secret"),
                             "revoked": 1 if record.get("revoked") else 0})

    def get_token(self, token_id):
        return self._get("tokens", ["id"], [token_id])

    def get_token_by_secret(self, secret):
        if not secret:
            return None
        with self._lock:
            conn = self._ensure()
            row = conn.execute("SELECT record FROM tokens WHERE secret=? AND revoked=0", (secret,)).fetchone()
            return json.loads(row["record"]) if row else None

    def list_tokens(self):
        return self._list("tokens")

    def put_idempotency(self, scope_key, record):
        with self.atomic():
            rec = copy.deepcopy(record)
            self._conn.execute(
                "INSERT INTO idempotency (scope_key, record) VALUES (?,?) "
                "ON CONFLICT(scope_key) DO UPDATE SET record=excluded.record",
                (scope_key, json.dumps(rec)))
            return copy.deepcopy(rec)

    def get_idempotency(self, scope_key):
        return self._get("idempotency", ["scope_key"], [scope_key])

    def upsert_import(self, record):
        return self._upsert("imports", ["id"], [record["id"]], record,
                            {"leader": record.get("leader"), "state": record.get("state")})

    def get_import(self, import_id):
        return self._get("imports", ["id"], [import_id])

    def list_imports(self, leader=None):
        return self._list("imports", "leader=?" if leader else None, (leader,) if leader else ())

    def put_setting(self, name, key, record):
        # settings records may lack version/revision handling identical to in-memory:
        # _upsert bumps version by old+1 (record has no key column named id)
        with self.atomic():
            return self._upsert("settings", ["name", "key"], [name, key], record)

    def get_setting(self, name, key):
        return self._get("settings", ["name", "key"], [name, key])

    # ---------- backup ----------
    def backup(self, destination):
        """Daily backup: a consistent copy of the WAL database at the
        current revision (events/journal included)."""
        with self._lock:
            self._ensure()
            dest = sqlite3.connect(str(destination))
            try:
                with dest:
                    self._conn.backup(dest)
            finally:
                dest.close()
            self._conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        # revision of the copy, read back from the destination
        check = sqlite3.connect(str(destination))
        try:
            row = check.execute("SELECT value FROM meta WHERE key='revision'").fetchone()
            return int(row[0]) if row else 0
        finally:
            check.close()

    def journal_events(self, after=0):
        return self.list_events(after)

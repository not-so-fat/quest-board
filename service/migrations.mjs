// Ordered SQL migrations for the quest-service store.
// Applied once, in a transaction per migration, tracked in
// schema_migrations and PRAGMA user_version. Reopening a migrated
// database is a no-op.

export const MIGRATIONS = [
  {
    version: 1,
    name: "core-tables",
    sql: `
      CREATE TABLE leaders (
        leader TEXT PRIMARY KEY,
        revision INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE entities (
        leader TEXT NOT NULL,
        kind TEXT NOT NULL,
        id TEXT NOT NULL,
        parent_id TEXT,
        goal_id TEXT,
        quest_id TEXT,
        ask_id TEXT,
        status TEXT,
        waiting_on TEXT,
        rank INTEGER,
        ext_key TEXT,
        data_json TEXT NOT NULL,
        deleted INTEGER NOT NULL DEFAULT 0,
        version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (leader, kind, id)
      );
      CREATE TABLE audit_log (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        leader TEXT NOT NULL,
        kind TEXT,
        entity_id TEXT,
        action TEXT NOT NULL,
        idempotency_key TEXT,
        detail_json TEXT NOT NULL,
        revision_after INTEGER,
        created_at TEXT NOT NULL
      );
      CREATE TABLE idempotency (
        leader TEXT NOT NULL,
        idem_key TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        status INTEGER NOT NULL,
        response_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (leader, idem_key)
      );
      CREATE TABLE graded_evidence (
        leader TEXT NOT NULL,
        source TEXT NOT NULL,
        evidence_key TEXT NOT NULL,
        outcome TEXT NOT NULL,
        entity_kind TEXT,
        entity_id TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (leader, source, evidence_key)
      );
      CREATE TABLE board_snapshots (
        leader TEXT PRIMARY KEY,
        revision INTEGER NOT NULL,
        snapshot_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE imports (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        manifest_json TEXT NOT NULL,
        raw_blob BLOB NOT NULL,
        raw_sha256 TEXT NOT NULL,
        result_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 2,
    name: "indexed-relations",
    sql: `
      CREATE INDEX idx_entities_leader_kind ON entities(leader, kind, deleted);
      CREATE INDEX idx_entities_parent ON entities(leader, parent_id);
      CREATE INDEX idx_entities_goal ON entities(leader, goal_id, deleted);
      CREATE INDEX idx_entities_quest ON entities(leader, quest_id, deleted);
      CREATE INDEX idx_entities_ask ON entities(leader, ask_id, deleted);
      CREATE INDEX idx_entities_status ON entities(leader, kind, status, deleted);
      CREATE INDEX idx_audit_leader ON audit_log(leader, seq);
      CREATE UNIQUE INDEX idx_entities_ext_key
        ON entities(leader, ext_key) WHERE ext_key IS NOT NULL AND deleted = 0;
    `,
  },
];

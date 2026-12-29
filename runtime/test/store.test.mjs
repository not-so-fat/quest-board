// NOT-1651: node:sqlite store adapter (runtime/src/sqlite_repository.mjs)
// behind the MemoryRepository contract, opening databases written by
// the Python sqlite_repository (the old writer) in place.
//
// Budget: 10 focused scenarios. Ported regressions from
// tests/test_quest_service_store.py (TestSQLiteRepository +
// TestCommittedTransitionRestart store-level halves) are folded into
// scenarios 2, 4, 5, 9 and 10; the repository conformance op script
// is ported as scenario 3 and also run against memory for comparison.
//
// Run: node --test runtime/test/store.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync, linkSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MemoryRepository, assertRepositoryAdapter } from '../src/repository.mjs';
import {
  SqliteRepository, StoreUnavailable, UnsupportedSchemaError, STORE_TABLES,
} from '../src/sqlite_repository.mjs';
import { startService, seedTwoLeaders, RUNTIME_ROOT, REPO_ROOT } from '../src/harness.mjs';

const PYTHON_SRC = resolve(REPO_ROOT, 'src');
const CLOCK = '2026-01-15T12:00:00-08:00';

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'quest-store-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// ---------------------------------------------------------------------------
// The old writer, in tests only: generate a synthetic pre-port database
// with the Python SQLiteRepository, then dump its full snapshot as JSON
// (stdout) so the Node side can compare every table verbatim.
// ---------------------------------------------------------------------------
const OLD_WRITER = String.raw`
import json, sqlite3, sys
sys.path.insert(0, sys.argv[1])
from quest_service.sqlite_repository import SQLiteRepository, MIGRATIONS

db_path, mode = sys.argv[2], sys.argv[3]
CLOCK = "2026-01-15T12:00:00-08:00"

def full_objective(oid, leader="mara", **over):
    rec = {
        "id": oid, "leader": leader, "title": "Title for " + oid, "label": None,
        "owner": "leader:" + leader, "session": "claude:s1", "raised_in": "claude:s1",
        "status": "active", "waiting_on": "none", "check_by": None,
        "goal_id": leader + "/G1", "quest": leader + "/G1/Q1", "no_goal_reason": None,
        "parent": None, "depends_on": [], "keys": [], "skip": False,
        "action_class": None, "done_tier": None, "done_check": None, "client": None,
        "wake": False, "handed_over": False, "reported": False, "ask": None,
        "asked_at": None, "proposal_ids": [], "recommendations": None,
        "dealer_issue": None, "routine_id": None, "routine_firing_id": None,
        "form": "new", "version": 1, "extra": {},
    }
    rec.update(over)
    return rec

if mode == "v1":
    conn = sqlite3.connect(db_path)
    for stmt in MIGRATIONS[0][1].split(";"):
        stmt = stmt.strip()
        if stmt:
            conn.execute(stmt)
    conn.execute("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)")
    conn.execute("INSERT INTO schema_migrations VALUES (1, datetime('now'))")
    goal = {"id": "mara/G1", "leader": "mara", "title": "V1 goal", "state": "done", "version": 1, "revision": 1}
    conn.execute("INSERT INTO goals (id, leader, state, version, revision, record) VALUES (?,?,?,?,?,?)",
                 (goal["id"], goal["leader"], goal["state"], 1, 1, json.dumps(goal)))
    conn.execute("UPDATE meta SET value='1' WHERE key='revision'")
    conn.commit(); conn.close()
    print(json.dumps({"mode": "v1", "revision": 1}))
    raise SystemExit(0)

repo = SQLiteRepository(db_path)
repo.put_token({"id": "tok-admin", "leader": None, "label": "admin", "scopes": ["admin"], "_secret": "adm-secret", "revoked": False})
repo.put_token({"id": "tok-write", "leader": "mara", "label": "write", "scopes": ["write:mara", "read:mara"], "session": "claude:s1", "_secret": "write-secret", "revoked": False})
repo.put_token({"id": "tok-dead", "leader": "mara", "label": "dead", "scopes": ["read:mara"], "_secret": "dead-secret", "revoked": True})
repo.upsert_goal({"id": "mara/G1", "leader": "mara", "title": "Goal one", "state": "active", "why": "w", "priority": 1})
repo.upsert_goal({"id": "mara/G2", "leader": "mara", "title": "Goal two", "state": "inactive"})
repo.upsert_goal({"id": "mara/G3", "leader": "mara", "title": "Goal parked", "state": "inactive"})
repo.upsert_goal({"id": "jin/G1", "leader": "jin", "title": "Jin goal", "state": "active"})
repo.upsert_quest({"id": "mara/G1/Q1", "leader": "mara", "goal_id": "mara/G1", "title": "Quest one", "state": "active"})
repo.upsert_quest({"id": "mara/G1/Q2", "leader": "mara", "goal_id": "mara/G1", "title": "Quest closed", "state": "done", "done": "2026-01-10"})
repo.upsert_quest({"id": "jin/G1/Q1", "leader": "jin", "goal_id": "jin/G1", "title": "Jin quest", "state": "active"})
repo.upsert_objective(full_objective("mara/O1", dealer_issue="dealer:ISSUE-7"))
repo.upsert_objective(full_objective("mara/O1", title="Versioned", dealer_issue="dealer:ISSUE-7", extra={"mystery": 7}))
repo.upsert_objective(full_objective("mara/O2", status="waiting", waiting_on="owner", ask="Which colour?", asked_at=CLOCK, check_by="2026-01-20"))
repo.upsert_objective(full_objective("mara/O3", status="done"))
repo.upsert_objective(full_objective("mara/O4", status="canceled"))
repo.upsert_objective(full_objective("jin/O1", leader="jin"))
repo.set_focus("mara", ["mara/G1/Q1"])
repo.set_focus("jin", [])
# grouped atomic: old writer stamps one revision for both writes, the
# event seq must still be distinct (seq guard on the Node side).
with repo.atomic():
    repo.upsert_goal({"id": "mara/G9", "leader": "mara", "title": "Grouped", "state": "active"})
    repo.append_event({"type": "goal.created", "leader": "mara", "entity_id": "mara/G9", "at": CLOCK, "body": {"grouped": True}})
repo.append_event({"type": "objective.created", "leader": "mara", "entity_id": "mara/O1", "at": CLOCK, "body": {}})
repo.append_event({"type": "objective.updated", "leader": "mara", "entity_id": "mara/O1", "at": CLOCK, "body": {"n": 2}})
repo.put_objective_event({"id": "mara/O1/E1", "objective_id": "mara/O1", "leader": "mara", "kind": "evidence", "body": "bench log", "at": CLOCK})
repo.put_objective_event({"id": "mara/O2/E1", "objective_id": "mara/O2", "leader": "mara", "kind": "answer", "body": "Matte.", "at": CLOCK})
repo.upsert_claim({"key": "k1", "leader": "mara", "objective_id": "mara/O1", "attempt_id": "mara/O1/A1", "run": "r1"})
repo.upsert_claim({"key": "k-closed", "leader": "mara", "objective_id": "mara/O3", "attempt_id": "mara/O3/A9", "run": "r9"})
repo.upsert_claim({"key": "k-temp", "leader": "mara", "objective_id": "mara/O2", "attempt_id": "mara/O2/A1", "run": "r2"})
assert repo.delete_claim("k-temp") is True
repo.upsert_attempt({"id": "mara/O1/A1", "leader": "mara", "objective_id": "mara/O1", "kind": "manual", "state": "pending", "run": "r1"})
repo.upsert_attempt({"id": "mara/O3/A9", "leader": "mara", "objective_id": "mara/O3", "kind": "manual", "state": "done", "run": "r9"})
repo.put_signal({"kind": "run", "key": "r1", "leader": "mara", "body": {"state": "running"}, "observed_at": CLOCK})
repo.put_signal({"kind": "dealer-issue", "key": "dealer:ISSUE-7", "leader": "mara", "body": {"state": "open"}, "observed_at": CLOCK})
repo.put_result({"run": "r1", "leader": "mara", "result": {"schema": "agent-result/1", "run": "r1", "status": "complete", "summary": "ok"}, "received_at": CLOCK})
repo.put_idempotency("mara:POST:/objectives:key-1", {"hash": "abc", "status": 201, "body": {"id": "mara/O1"}})
repo.upsert_import({"id": "imp-draft", "leader": "mara", "state": "draft", "payload": {"leaders": {}}})
repo.upsert_import({"id": "imp-aborted", "leader": "jin", "state": "aborted", "payload": {}})
repo.put_setting("auto_start", "mara", {"leader": "mara", "enabled": True})
repo.put_setting("auto_start", "jin", {"leader": "jin", "enabled": False})
repo.upsert_routine({"id": "nightly", "leader": "mara", "title": "Nightly", "schedule": "daily 09:00", "timezone": "America/Los_Angeles", "instructions": "run it", "enabled": True})
repo.upsert_routine({"id": "weekly", "leader": "jin", "title": "Weekly", "schedule": "weekly", "enabled": False})
repo.put_routine_firing({"key": "mara/nightly@2026-01-15", "leader": "mara", "routine_id": "nightly", "firing_id": "f-1", "objective_id": "mara/O1", "kind": "scheduled"})
repo.put_routine_firing({"key": "jin/weekly@2026-01-12", "leader": "jin", "routine_id": "weekly", "firing_id": "f-9", "objective_id": "jin/O1", "kind": "manual"})

dump = {
    "revision": repo.revision,
    "goals": repo.list_goals(),
    "quests": repo.list_quests(),
    "objectives": repo.list_objectives(),
    "focus": {"mara": repo.get_focus("mara"), "jin": repo.get_focus("jin")},
    "events": repo.list_events(),
    "objective_events": {
        "mara/O1": repo.list_objective_events("mara/O1"),
        "mara/O2": repo.list_objective_events("mara/O2"),
    },
    "claims": repo.list_claims(),
    "attempts": repo.list_attempts(),
    "signals": repo.list_signals(),
    "results": repo.list_results(),
    "tokens": repo.list_tokens(),
    "idempotency": {"mara:POST:/objectives:key-1": repo.get_idempotency("mara:POST:/objectives:key-1")},
    "imports": repo.list_imports(),
    "settings": {
        "auto_start/mara": repo.get_setting("auto_start", "mara"),
        "auto_start/jin": repo.get_setting("auto_start", "jin"),
    },
    "routines": repo.list_routines(),
    "routine_firings": repo.list_routine_firings(),
}
print(json.dumps(dump))
repo.close()
`;

function runOldWriter(dbPath, mode = 'full') {
  const res = spawnSync('python3', ['-I', '-', PYTHON_SRC, dbPath, mode], {
    input: OLD_WRITER, encoding: 'utf8', timeout: 60000,
  });
  assert.equal(res.error, undefined, `python3 unavailable: ${res.error}`);
  assert.equal(res.status, 0, `old writer failed (${mode}): ${res.stderr}`);
  return JSON.parse(res.stdout);
}

// Full-table snapshot through the repository contract. Idempotency and
// settings have no list method, so the known keys are read explicitly.
function snapshotAll(repo) {
  const objectiveIds = repo.listObjectives().map((o) => o.id);
  const objectiveEvents = {};
  for (const id of objectiveIds) objectiveEvents[id] = repo.listObjectiveEvents(id);
  return {
    revision: repo.revision,
    goals: repo.listGoals(),
    quests: repo.listQuests(),
    objectives: repo.listObjectives(),
    focus: { mara: repo.getFocus('mara'), jin: repo.getFocus('jin') },
    events: repo.listEvents(0),
    objective_events: objectiveEvents,
    claims: repo.listClaims(),
    attempts: repo.listAttempts(),
    signals: repo.listSignals(),
    results: repo.listResults(),
    tokens: repo.listTokens(),
    idempotency: {
      'mara:POST:/objectives:key-1': repo.getIdempotency('mara:POST:/objectives:key-1'),
      scope: repo.getIdempotency('scope'),
    },
    imports: repo.listImports(),
    settings: {
      'auto_start/mara': repo.getSetting('auto_start', 'mara'),
      'auto_start/jin': repo.getSetting('auto_start', 'jin'),
      auto_start_mara_alias: repo.getSetting('auto_start', 'mara'),
    },
    routines: repo.listRoutines(),
    routine_firings: repo.listRoutineFirings(),
  };
}

function rawCounts(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const counts = {};
    for (const table of STORE_TABLES) {
      counts[table] = Number(db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get().c);
    }
    const meta = db.prepare("SELECT value FROM meta WHERE key = 'revision'").get();
    return { counts, metaRevision: Number(meta.value) };
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------
test('1 opens a pre-port Python DB and reads every table verbatim (closed rows included)', (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, 'preport.db');
  const expected = runOldWriter(dbPath);
  const repo = new SqliteRepository(dbPath);
  try {
    assertRepositoryAdapter(repo);
    assert.equal(repo.revision, expected.revision);
    const snap = snapshotAll(repo);
    // objective_events for objectives without events reads as [] on both
    // sides; the Python dump only lists the two seeded event owners.
    assert.deepEqual(snap.objective_events['mara/O1'], expected.objective_events['mara/O1']);
    assert.deepEqual(snap.objective_events['mara/O2'], expected.objective_events['mara/O2']);
    for (const id of Object.keys(snap.objective_events)) {
      if (!(id in expected.objective_events)) {
        assert.deepEqual(snap.objective_events[id], [], id);
      }
    }
    delete snap.objective_events;
    const want = { ...expected };
    delete want.objective_events;
    // snapshotAll additionally probes keys that are absent here (null on
    // both sides); drop the extra probe entries before comparing.
    delete snap.idempotency.scope;
    delete want.settings.auto_start_mara_alias;
    delete snap.settings.auto_start_mara_alias;
    assert.deepEqual(snap, want);
    // Closed records survive verbatim.
    assert.equal(repo.getGoal('mara/G3').state, 'inactive');
    assert.equal(repo.getQuest('mara/G1/Q2').state, 'done');
    assert.equal(repo.getObjective('mara/O3').status, 'done');
    assert.equal(repo.getObjective('mara/O4').status, 'canceled');
    assert.equal(repo.getObjective('mara/O1').extra.mystery, 7);
    assert.ok(repo.getObjective('mara/O1').version > 1);
    // Token contract: revoked secrets never resolve.
    assert.equal(repo.getTokenBySecret('write-secret').id, 'tok-write');
    assert.equal(repo.getTokenBySecret('dead-secret'), null);
    assert.equal(repo.getToken('tok-dead').revoked, true);
    // Event cursors survive, including the grouped-atomic seq guard.
    const seqs = repo.listEvents(0).map((e) => e.seq);
    assert.equal(new Set(seqs).size, seqs.length, `distinct seqs: ${seqs}`);
    assert.ok(seqs.every((s, i) => i === 0 || s > seqs[i - 1]), 'seqs increasing');
    // Raw tables (not just the record JSON) agree with the snapshot.
    const { counts, metaRevision } = rawCounts(dbPath);
    assert.equal(metaRevision, expected.revision);
    assert.equal(counts.goals, expected.goals.length);
    assert.equal(counts.quests, expected.quests.length);
    assert.equal(counts.objectives, expected.objectives.length);
    assert.equal(counts.events, expected.events.length);
    assert.equal(counts.objective_events, 2);
    assert.equal(counts.claims, expected.claims.length);
    assert.equal(counts.attempts, expected.attempts.length);
    assert.equal(counts.signals, expected.signals.length);
    assert.equal(counts.results, expected.results.length);
    assert.equal(counts.tokens, expected.tokens.length);
    assert.equal(counts.idempotency, 1);
    assert.equal(counts.imports, expected.imports.length);
    assert.equal(counts.settings, 2);
    assert.equal(counts.routines, expected.routines.length);
    assert.equal(counts.routine_firings, expected.routine_firings.length);
    assert.equal(counts.focus, 2);
  } finally {
    repo.close();
  }
});

test('2 Node writes, restart, and full-table comparison (revisions and versions preserved)', (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, 'preport.db');
  const expected = runOldWriter(dbPath);
  const repo = new SqliteRepository(dbPath);
  const o1Before = repo.getObjective('mara/O1');
  const revBefore = repo.revision;
  // Append an event first: the pre-port DB has a grouped event whose
  // seq is ahead of the meta revision, so seq must not collide.
  const ev = repo.appendEvent({ type: 'objective.updated', leader: 'mara', entity_id: 'mara/O1', at: CLOCK, body: { via: 'node' } });
  assert.ok(ev.seq > Math.max(...expected.events.map((e) => e.seq)), 'seq ahead of every pre-port seq');
  const updated = repo.upsertObjective({ ...o1Before, title: 'Written by Node' });
  assert.equal(updated.version, o1Before.version + 1);
  assert.ok(updated.revision > revBefore);
  repo.upsertClaim({ key: 'k-node', leader: 'mara', objective_id: 'mara/O1', attempt_id: 'mara/O1/A1', run: 'r-node' });
  repo.putRoutineFiring({ key: 'mara/nightly@2026-01-16', leader: 'mara', routine_id: 'nightly', firing_id: 'f-2', objective_id: 'mara/O1', kind: 'scheduled' });
  repo.putIdempotency('scope', { hash: 'node', status: 200, body: { ok: true } });
  const snapBeforeClose = snapshotAll(repo);
  const revBeforeClose = repo.revision;
  repo.close();

  const reopened = new SqliteRepository(dbPath);
  try {
    assert.equal(reopened.revision, revBeforeClose);
    assert.deepEqual(snapshotAll(reopened), snapBeforeClose);
    assert.equal(reopened.getObjective('mara/O1').title, 'Written by Node');
    assert.equal(reopened.getObjective('mara/O3').status, 'done', 'closed rows still there');
    // Event cursor beyond the pre-port events returns only the Node event.
    const tail = reopened.listEvents(expected.events.at(-1).seq);
    assert.deepEqual(tail.map((e) => e.body), [{ via: 'node' }]);
  } finally {
    reopened.close();
  }
  // The old writer can also reopen the Node-written DB in place.
  const check = spawnSync('python3', ['-I', '-', PYTHON_SRC, dbPath], {
    input: `
import json, sys
sys.path.insert(0, sys.argv[1])
from quest_service.sqlite_repository import SQLiteRepository
repo = SQLiteRepository(sys.argv[2])
print(json.dumps({"revision": repo.revision, "title": repo.get_objective("mara/O1")["title"],
                  "seqs": [e["seq"] for e in repo.list_events()]}))
repo.close()
`, encoding: 'utf8', timeout: 60000,
  });
  assert.equal(check.status, 0, check.stderr);
  const parsed = JSON.parse(check.stdout);
  assert.equal(parsed.revision, revBeforeClose);
  assert.equal(parsed.title, 'Written by Node');
  assert.equal(new Set(parsed.seqs).size, parsed.seqs.length);
});

test('3 ported conformance op script: SQLite matches memory (results.version normalized)', (t) => {
  const dir = tempDir(t);
  // Port of conformance.py run_repository_conformance assertions, run
  // against both adapters; scenario 3's snapshot comparison is the
  // "compare with memory" half of the exit predicate. One known
  // pre-existing divergence between the Python implementations is
  // normalized: InMemoryRepository.put_result stamps a version while
  // the SQLite writer does not (record JSON only; table unchanged).
  function applyOps(repo) {
    const g = repo.upsertGoal({ id: 'mara/G1', leader: 'mara', title: 'G', state: 'active' });
    assert.equal(g.version, 1);
    assert.equal(g.revision, 1);
    const g2 = repo.upsertGoal({ ...g, title: 'G2' });
    assert.equal(g2.version, 2);
    repo.upsertQuest({ id: 'mara/G1/Q1', leader: 'mara', goal_id: 'mara/G1', title: 'Q', state: 'active' });
    assert.equal(repo.setFocus('mara', ['mara/G1/Q1']).version, 1);
    assert.equal(repo.setFocus('mara', []).version, 2);
    const base = {
      id: 'mara/O1', leader: 'mara', title: 'First', owner: 'leader:mara',
      session: 'claude:s1', raised_in: 'claude:s1', status: 'active',
      waiting_on: 'none', quest: 'misc', keys: ['k1'], depends_on: [],
    };
    assert.equal(repo.upsertObjective({ ...base }).version, 1);
    assert.equal(repo.upsertObjective({ ...base, title: 'First v2', extra: { mystery: 7 } }).version, 2);
    const e1 = repo.appendEvent({ type: 'objective.created', leader: 'mara', entity_id: 'mara/O1', at: CLOCK, body: {} });
    const e2 = repo.appendEvent({ type: 'objective.updated', leader: 'mara', entity_id: 'mara/O1', at: CLOCK, body: {} });
    assert.ok(e1.seq < e2.seq);
    assert.deepEqual(repo.listEvents(e1.seq).map((e) => e.seq), [e2.seq]);
    repo.upsertClaim({ key: 'k1', leader: 'mara', objective_id: 'mara/O1', attempt_id: 'mara/O1/A1', run: 'r1' });
    repo.upsertAttempt({ id: 'mara/O1/A1', objective_id: 'mara/O1', leader: 'mara', kind: 'manual', state: 'pending' });
    repo.putObjectiveEvent({ id: 'mara/O1/E1', objective_id: 'mara/O1', leader: 'mara', kind: 'evidence', body: 'log', at: CLOCK });
    assert.equal(repo.listObjectiveEvents('mara/O1', 'answer').length, 0);
    const s = repo.putSignal({ kind: 'run', key: 'r1', leader: 'mara', body: { state: 'running' }, observed_at: CLOCK });
    assert.equal(s.version, 1);
    assert.equal(repo.putSignal({ ...s, body: { state: 'done' } }).version, 2);
    repo.putResult({ run: 'r1', leader: 'mara', result: { schema: 'agent-result/1', run: 'r1', status: 'complete', summary: 'ok' }, received_at: CLOCK });
    repo.putToken({ id: 't1', leader: 'mara', label: 'x', scopes: ['read:mara'], _secret: 's3cr3t', revoked: false });
    const tok = repo.getToken('t1');
    repo.putToken({ ...tok, revoked: true });
    assert.equal(repo.getTokenBySecret('s3cr3t'), null);
    // Retry of the same revoke is a no-op in effect (still revoked).
    repo.putToken({ ...repo.getToken('t1'), revoked: true });
    assert.equal(repo.getTokenBySecret('s3cr3t'), null);
    repo.putIdempotency('scope', { hash: 'abc', status: 201, body: { id: 1 } });
    repo.putIdempotency('scope', { hash: 'abc', status: 201, body: { id: 1 } });
    repo.upsertImport({ id: 'imp1', leader: 'mara', state: 'draft', payload: {} });
    repo.putSetting('auto_start', 'mara', { leader: 'mara', enabled: true });
    assert.equal(repo.deleteClaim('k1'), true);
    assert.equal(repo.deleteClaim('k1'), false, 'delete retry does not move revision');
    repo.upsertRoutine({ id: 'nightly', leader: 'mara', title: 'Nightly', schedule: 'daily 09:00', timezone: 'America/Los_Angeles', instructions: 'run it', enabled: true });
    repo.putRoutineFiring({ key: 'mara/nightly@x', leader: 'mara', routine_id: 'nightly', firing_id: 'f1', objective_id: 'mara/O9', kind: 'manual' });
    repo.putRoutineFiring({ key: 'mara/nightly@x', leader: 'mara', routine_id: 'nightly', firing_id: 'f1', objective_id: 'mara/O9', kind: 'manual' });
    // Grouped atomic behaves the same on both adapters.
    repo.atomic(() => {
      repo.upsertGoal({ id: 'mara/G2', leader: 'mara', title: 'later', state: 'active' });
      repo.appendEvent({ type: 'goal.created', leader: 'mara', entity_id: 'mara/G2', at: CLOCK, body: {} });
    });
    return repo;
  }

  const normalize = (snap) => {
    const copy = structuredClone(snap);
    for (const r of copy.results) delete r.version;
    return copy;
  };
  const memory = applyOps(new MemoryRepository());
  const sqlite = applyOps(new SqliteRepository(join(dir, 'store.db')));
  try {
    assert.deepEqual(normalize(snapshotAll(sqlite)), normalize(snapshotAll(memory)));
  } finally {
    sqlite.close();
  }
});

test('4 mid-transaction failure rolls back rows, events and revision; retry commits once', (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, 'store.db');
  const repo = new SqliteRepository(dbPath);
  try {
    repo.upsertGoal({ id: 'mara/G1', leader: 'mara', title: 'Stable', state: 'active' });
    const rev = repo.revision;
    assert.throws(() => repo.atomic(() => {
      repo.upsertGoal({ id: 'mara/G1', leader: 'mara', title: 'Broken', state: 'active' });
      repo.appendEvent({ type: 'objective.updated', leader: 'mara', entity_id: 'mara/O1', at: CLOCK, body: {} });
      throw new Error('boom mid-transaction');
    }), /boom mid-transaction/);
    assert.equal(repo.revision, rev);
    assert.equal(repo.getGoal('mara/G1').title, 'Stable');
    assert.equal(repo.getGoal('mara/G1').version, 1);
    assert.deepEqual(repo.listEvents(0), []);
    repo.atomic(() => {
      repo.upsertGoal({ id: 'mara/G1', leader: 'mara', title: 'Committed', state: 'active' });
    });
    assert.equal(repo.getGoal('mara/G1').title, 'Committed');
    assert.equal(repo.getGoal('mara/G1').version, 2, 'retry commits exactly once');
  } finally {
    repo.close();
  }
  const reopened = new SqliteRepository(dbPath);
  try {
    assert.equal(reopened.getGoal('mara/G1').title, 'Committed');
    assert.equal(reopened.getGoal('mara/G1').version, 2);
  } finally {
    reopened.close();
  }
});

test('5 injected commit failure loses nothing and does not advance revision; retry commits once', (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, 'store.db');
  const repo = new SqliteRepository(dbPath);
  try {
    repo.upsertGoal({ id: 'mara/G1', leader: 'mara', title: 'Stable', state: 'active' });
    const rev = repo.revision;
    repo.failNextCommit = true;
    assert.throws(
      () => repo.atomic(() => {
        repo.upsertGoal({ id: 'mara/G1', leader: 'mara', title: 'Broken2', state: 'active' });
        repo.appendEvent({ type: 'objective.created', leader: 'mara', entity_id: 'mara/O1', at: CLOCK, body: {} });
      }),
      (err) => err instanceof StoreUnavailable && /injected commit failure/.test(err.message),
    );
    assert.equal(repo.failNextCommit, false);
    assert.equal(repo.revision, rev);
    assert.equal(repo.getGoal('mara/G1').title, 'Stable');
    assert.equal(repo.getGoal('mara/G1').version, 1);
    assert.deepEqual(repo.listEvents(0), []);
    repo.atomic(() => {
      repo.upsertGoal({ id: 'mara/G1', leader: 'mara', title: 'Committed', state: 'active' });
    });
    assert.equal(repo.getGoal('mara/G1').version, 2);
  } finally {
    repo.close();
  }
});

test('6 unsupported schema (future migration or non-database file) loses no rows and advances nothing', (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, 'preport.db');
  const expected = runOldWriter(dbPath);
  // Force a future schema version the way a newer writer would leave it.
  const tamper = new DatabaseSync(dbPath);
  tamper.prepare("INSERT INTO schema_migrations VALUES (99, datetime('now'))").run();
  tamper.close();
  assert.throws(
    () => new SqliteRepository(dbPath),
    (err) => err instanceof UnsupportedSchemaError && /unsupported schema/.test(err.message) && err.message.includes('99'),
  );
  // Rows and revision are intact and readable without the store adapter.
  const raw = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.equal(Number(raw.prepare("SELECT value FROM meta WHERE key='revision'").get().value), expected.revision);
    assert.equal(Number(raw.prepare('SELECT COUNT(*) AS c FROM goals').get().c), expected.goals.length);
    const goal = JSON.parse(raw.prepare("SELECT record FROM goals WHERE id='mara/G1'").get().record);
    assert.equal(goal.title, 'Goal one');
    assert.equal(goal.version, expected.goals.find((g) => g.id === 'mara/G1').version);
  } finally {
    raw.close();
  }
  // Removing the future version lets the same file open again unchanged.
  const fix = new DatabaseSync(dbPath);
  fix.prepare('DELETE FROM schema_migrations WHERE version=99').run();
  fix.close();
  const repo = new SqliteRepository(dbPath);
  try {
    assert.equal(repo.revision, expected.revision);
    assert.equal(repo.getGoal('mara/G1').title, 'Goal one');
  } finally {
    repo.close();
  }
  // A non-database file is refused and its bytes are unchanged.
  const garbagePath = join(dir, 'garbage.db');
  const garbage = Buffer.from('this is not a sqlite database at all, not one bit');
  writeFileSync(garbagePath, garbage);
  assert.throws(() => new SqliteRepository(garbagePath), /store|sqlite|schema/i);
  assert.deepEqual(readFileSync(garbagePath), garbage);
});

test('7 v1-only database migrates in place to the routines schema without losing rows', (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, 'v1.db');
  runOldWriter(dbPath, 'v1');
  const repo = new SqliteRepository(dbPath);
  try {
    assert.equal(repo.revision, 1, 'meta revision preserved, not reset');
    assert.equal(repo.getGoal('mara/G1').title, 'V1 goal');
    assert.equal(repo.getGoal('mara/G1').state, 'done');
    assert.deepEqual(repo.listRoutines(), [], 'migration 3 tables now exist');
    repo.upsertRoutine({ id: 'nightly', leader: 'mara', title: 'Nightly', enabled: true });
    assert.equal(repo.revision, 2);
  } finally {
    repo.close();
  }
  const raw = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const versions = raw.prepare('SELECT version FROM schema_migrations ORDER BY version').all().map((r) => Number(r.version));
    assert.deepEqual(versions, [1, 2, 3]);
  } finally {
    raw.close();
  }
});

test('8 online backup includes uncheckpointed WAL writes at a consistent revision', (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, 'store.db');
  const backupPath = join(dir, 'backup.db');
  const repo = new SqliteRepository(dbPath);
  repo.upsertGoal({ id: 'mara/G1', leader: 'mara', title: 'Backed up', state: 'active' });
  repo.appendEvent({ type: 'goal.created', leader: 'mara', entity_id: 'mara/G1', at: CLOCK, body: {} });
  const walPath = `${dbPath}-wal`;
  assert.ok(existsSync(walPath) && statSync(walPath).size > 0, 'writes are still in the WAL (no checkpoint yet)');
  const rev = repo.revision;
  const returned = repo.backup(backupPath);
  assert.equal(returned, rev);
  const snapSource = snapshotAll(repo);
  // The source stays writable after the backup.
  repo.upsertGoal({ id: 'mara/G2', leader: 'mara', title: 'After backup', state: 'active' });
  repo.close();
  const restored = new SqliteRepository(backupPath);
  try {
    assert.equal(restored.revision, rev);
    assert.deepEqual(snapshotAll(restored), snapSource);
    assert.equal(restored.getGoal('mara/G2'), null, 'backup is the revision it was taken at');
  } finally {
    restored.close();
  }
  // Backing up onto the source path itself is refused.
  const again = new SqliteRepository(dbPath);
  try {
    assert.throws(() => again.backup(dbPath), /itself|same/);
  } finally {
    again.close();
  }
  // Alias refusal: the source opened through a symlink (or reached
  // through a hardlink / symlink destination) is the same file, so
  // backing up onto the underlying path must refuse — never unlink
  // the live source — and leave every row readable afterwards.
  const linkPath = join(dir, 'store-link.db');
  symlinkSync(dbPath, linkPath);
  const hardPath = join(dir, 'store-hard.db');
  linkSync(dbPath, hardPath);
  const viaLink = new SqliteRepository(linkPath);
  try {
    assert.throws(() => viaLink.backup(dbPath), /itself|same/, 'backup via symlink onto the real path');
    assert.throws(() => viaLink.backup(linkPath), /itself|same/, 'backup onto the symlink path itself');
    assert.throws(() => viaLink.backup(hardPath), /itself|same/, 'backup onto a hardlink of the source');
  } finally {
    viaLink.close();
  }
  const viaReal = new SqliteRepository(dbPath);
  try {
    assert.throws(() => viaReal.backup(linkPath), /itself|same/, 'backup onto a symlink naming the source');
    assert.equal(viaReal.getGoal('mara/G1').title, 'Backed up', 'source intact after alias refusals');
    assert.equal(viaReal.getGoal('mara/G2').title, 'After backup');
    assert.ok(viaReal.listEvents().length >= 1, 'source events intact after alias refusals');
  } finally {
    viaReal.close();
  }
  // A backup that fails after the copy is built (here: the source's
  // meta table is dropped externally, so the copy cannot verify)
  // must not destroy the previous backup at the destination.
  const doomedPath = join(dir, 'doomed.db');
  const preservedPath = join(dir, 'preserved.db');
  const doomed = new SqliteRepository(doomedPath);
  doomed.upsertGoal({ id: 'mara/G1', leader: 'mara', title: 'Preserved goal', state: 'active' });
  const preservedRev = doomed.backup(preservedPath);
  const before = new SqliteRepository(preservedPath);
  const beforeSnap = snapshotAll(before);
  before.close();
  const saboteur = new DatabaseSync(doomedPath);
  try {
    saboteur.exec('DROP TABLE meta');
  } finally {
    saboteur.close();
  }
  assert.throws(() => doomed.backup(preservedPath));
  doomed.close();
  const preserved = new SqliteRepository(preservedPath);
  try {
    assert.equal(preserved.revision, preservedRev, 'previous backup revision survives a failed backup');
    assert.deepEqual(snapshotAll(preserved), beforeSnap, 'previous backup rows survive a failed backup');
  } finally {
    preserved.close();
  }
});

test('9 CLI backup and serve --db: the real bin restarts on the existing database', async (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, 'preport.db');
  const expected = runOldWriter(dbPath);
  const bin = resolve(RUNTIME_ROOT, 'bin/quest-service.mjs');

  // serve --db boots over the pre-port file and answers at its revision.
  const server = spawn(process.execPath, [bin, 'serve', '--host', '127.0.0.1', '--port', '0', '--db', dbPath], {
    cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { server.kill('SIGKILL'); });
  const port = await new Promise((resolvePort, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error(`serve did not start: ${buf}`)), 15000);
    server.stderr.on('data', (chunk) => {
      buf += chunk;
      const m = buf.match(/127\.0\.0\.1:(\d+)/);
      if (m) { clearTimeout(timer); resolvePort(Number(m[1])); }
    });
    server.on('exit', (code) => { clearTimeout(timer); reject(new Error(`serve exited early ${code}: ${buf}`)); });
  });
  const goalsRes = await fetch(`http://127.0.0.1:${port}/v1/leaders/mara/goals`, {
    headers: { Authorization: 'Bearer write-secret' },
  });
  const goalsBody = await goalsRes.json();
  assert.equal(goalsRes.status, 200, JSON.stringify(goalsBody));
  assert.equal(goalsBody.revision, expected.revision);
  assert.ok(goalsBody.items.some((g) => g.id === 'mara/G3'), 'parked goal served');
  const boardRes = await fetch(`http://127.0.0.1:${port}/v1/leaders/mara/board`, {
    headers: { Authorization: 'Bearer write-secret' },
  });
  const board = await boardRes.json();
  assert.equal(boardRes.status, 200, JSON.stringify(board));
  assert.equal(board.revision, expected.revision);
  assert.equal(boardRes.headers.get('etag'), `"${expected.revision}"`);
  server.kill('SIGTERM');
  await new Promise((r) => server.on('exit', r));

  // backup CLI prints the same JSON shape as the Python command.
  const outPath = join(dir, 'cli-backup.db');
  const backupRun = spawnSync(process.execPath, [bin, 'backup', '--db', dbPath, '--out', outPath], {
    cwd: REPO_ROOT, encoding: 'utf8', timeout: 30000,
  });
  assert.equal(backupRun.status, 0, backupRun.stderr);
  const printed = JSON.parse(backupRun.stdout.trim());
  assert.deepEqual(printed, { out: outPath, revision: expected.revision });
  const restored = new SqliteRepository(outPath);
  try {
    assert.equal(restored.revision, expected.revision);
    assert.equal(restored.getObjective('mara/O3').status, 'done');
  } finally {
    restored.close();
  }
});

test('10 closed store surfaces 503 store_unavailable and reopen() recovers the same revision', async (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, 'store.db');
  const repo = new SqliteRepository(dbPath);
  seedTwoLeaders(repo);
  const rev = repo.revision;
  const svc = await startService({ repo, mode: 'serve' });
  t.after(async () => { await svc.close(); });
  try {
    const ok = await svc.request('GET', '/v1/leaders/mara/goals', { token: 'qs-fixture-mara-read' });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    repo.close();
    assert.throws(() => repo.listGoals('mara'), (err) => err instanceof StoreUnavailable);
    const down = await svc.request('GET', '/v1/leaders/mara/goals', { token: 'qs-fixture-mara-read' });
    assert.equal(down.status, 503, JSON.stringify(down.body));
    assert.equal(down.body.code, 'store_unavailable');
    repo.reopen();
    assert.equal(repo.revision, rev);
    const back = await svc.request('GET', '/v1/leaders/mara/goals', { token: 'qs-fixture-mara-read' });
    assert.equal(back.status, 200, JSON.stringify(back.body));
    assert.equal(back.body.revision, rev);
  } finally {
    repo.close();
  }
});

test('SQLite replay window survives restart and prunes expired keys without changing revisions', (t) => {
  const file = join(tempDir(t), 'expiry.sqlite');
  const repo = new SqliteRepository(file);
  t.after(() => repo.close());
  const record = { hash: 'h', status: 201, body: { id: 1 } };
  repo.putIdempotency('old', record);
  repo.putIdempotency('live', record);
  const db = repo._conn;
  const ttl = db.prepare("SELECT expires-unixepoch() AS ttl FROM replay_expiry WHERE scope_key='live'").get().ttl;
  assert.ok(ttl > 86300 && ttl <= 86400);
  db.exec("UPDATE replay_expiry SET expires=unixepoch() WHERE scope_key='old'");
  assert.equal(repo.getIdempotency('old'), null);
  repo.reopen();
  repo.compactReplays();
  assert.equal(repo._conn.prepare('SELECT count(*) AS n FROM idempotency').get().n, 1);
  assert.deepEqual(repo.getIdempotency('live'), record);
  repo._conn.exec('UPDATE replay_expiry SET expires=0');
  repo.putIdempotency('new', record);
  assert.equal(repo._conn.prepare('SELECT count(*) AS n FROM idempotency').get().n, 1);
  assert.equal(repo.revision, 0);
});

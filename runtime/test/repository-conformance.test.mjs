// Ported regression: run_repository_conformance (conformance.py)
// against the Node memory adapter. Assertions mirror the Python
// suite exactly, including per-write revision stamps.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryRepository, assertRepositoryAdapter } from '../src/repository.mjs';

const OBJECTIVE = {
  id: 'mara/O1', leader: 'mara', title: 'First', owner: 'leader:mara',
  session: 'claude:s1', raised_in: 'claude:s1', status: 'active',
  waiting_on: 'none', quest: 'misc', keys: ['k1'], depends_on: [],
};

test('repository conformance: memory adapter', () => {
  assertRepositoryAdapter(new MemoryRepository());
  const repo = new MemoryRepository();
  assert.equal(repo.revision, 0);

  const g = repo.upsertGoal({ id: 'mara/G1', leader: 'mara', title: 'G', state: 'active' });
  assert.equal(g.version, 1);
  assert.equal(g.revision, 1);
  assert.deepEqual(repo.listGoals('mara').map((x) => x.id), [g.id]);
  assert.deepEqual(repo.listGoals('jin'), []);
  const g2 = repo.upsertGoal({ ...g, title: 'G2' });
  assert.equal(g2.version, 2);
  assert.ok(g2.revision > g.revision);

  const q = repo.upsertQuest({ id: 'mara/G1/Q1', leader: 'mara', goal_id: 'mara/G1', title: 'Q', state: 'active' });
  assert.equal(q.version, 1);
  assert.equal(repo.getQuest('mara/G1/Q1').title, 'Q');
  assert.equal(repo.getQuest('mara/G1/Q9'), null);

  const f = repo.setFocus('mara', ['mara/G1/Q1']);
  assert.equal(f.version, 1);
  const f2 = repo.setFocus('mara', []);
  assert.equal(f2.version, 2);
  assert.deepEqual(repo.getFocus('mara').focus, []);
  assert.equal(repo.getFocus('jin'), null);

  const o = repo.upsertObjective({ ...OBJECTIVE });
  assert.equal(o.version, 1);
  const o2 = repo.upsertObjective({ ...OBJECTIVE, title: 'First v2', extra: { mystery: 7 } });
  assert.equal(o2.version, 2);
  assert.deepEqual(repo.getObjective('mara/O1').extra, { mystery: 7 });
  assert.deepEqual(repo.listObjectives('mara').map((x) => x.id), ['mara/O1']);

  const e1 = repo.appendEvent({ type: 'objective.created', leader: 'mara', entity_id: 'mara/O1', at: '2026-01-15T00:00:00-08:00', body: {} });
  const e2 = repo.appendEvent({ type: 'objective.updated', leader: 'mara', entity_id: 'mara/O1', at: '2026-01-15T00:01:00-08:00', body: {} });
  assert.ok(e1.seq < e2.seq);
  assert.deepEqual(repo.listEvents(e1.seq).map((e) => e.seq), [e2.seq]);

  const c = repo.upsertClaim({ key: 'k1', leader: 'mara', objective_id: 'mara/O1', attempt_id: 'mara/O1/A1', run: 'r1' });
  assert.equal(c.version, 1);
  assert.equal(repo.getClaim('k1').objective_id, 'mara/O1');
  assert.equal(repo.listClaims(null, 'k1').length, 1);
  const a = repo.upsertAttempt({ id: 'mara/O1/A1', objective_id: 'mara/O1', leader: 'mara', kind: 'manual', state: 'pending' });
  assert.equal(a.version, 1);
  assert.equal(repo.getAttempt('mara/O1/A1').state, 'pending');
  assert.equal(repo.listAttempts('mara/O1').length, 1);
  repo.putObjectiveEvent({ id: 'mara/O1/E1', objective_id: 'mara/O1', leader: 'mara', kind: 'evidence', body: 'log', at: '2026-01-15T00:02:00-08:00' });
  assert.equal(repo.listObjectiveEvents('mara/O1').length, 1);
  assert.equal(repo.listObjectiveEvents('mara/O1', 'answer').length, 0);

  const s = repo.putSignal({ kind: 'run', key: 'r1', leader: 'mara', body: { state: 'running' }, observed_at: '2026-01-15T00:00:00-08:00' });
  assert.equal(s.version, 1);
  const s2 = repo.putSignal({ ...s, body: { state: 'done' } });
  assert.equal(s2.version, 2);
  assert.equal(repo.getSignal('run', 'r1').body.state, 'done');

  const r = repo.putResult({ run: 'r1', leader: 'mara', result: { schema: 'agent-result/1', run: 'r1', status: 'complete', summary: 'ok' }, received_at: '2026-01-15T00:03:00-08:00' });
  assert.equal(r.version, 1);
  assert.equal(repo.getResult('r1').run, 'r1');
  assert.equal(repo.getResult('nope'), null);
  assert.equal(repo.listResults().length, 1);

  repo.putToken({ id: 't1', leader: 'mara', label: 'x', scopes: ['read:mara'], _secret: 's3cr3t', revoked: false });
  assert.equal(repo.getTokenBySecret('s3cr3t').id, 't1');
  const tok = repo.getToken('t1');
  repo.putToken({ ...tok, revoked: true });
  assert.equal(repo.getTokenBySecret('s3cr3t'), null);
  assert.equal(repo.getToken('t1').revoked, true);
  assert.equal(repo.getTokenBySecret(''), null);

  repo.putIdempotency('scope', { hash: 'abc', status: 201, body: { id: 1 } });
  assert.equal(repo.getIdempotency('scope').status, 201);
  assert.equal(repo.getIdempotency('other'), null);

  const imp = repo.upsertImport({ id: 'imp1', leader: 'mara', state: 'draft', payload: {} });
  assert.equal(imp.version, 1);
  assert.equal(repo.getImport('imp1').id, 'imp1');
  assert.equal(repo.listImports('mara').length, 1);

  repo.putSetting('auto_start', 'mara', { leader: 'mara', enabled: true });
  assert.equal(repo.getSetting('auto_start', 'mara').enabled, true);

  // Additive surface (NOT-1601 / NOT-1629 in Python).
  assert.equal(repo.deleteClaim('k1'), true);
  assert.equal(repo.deleteClaim('k1'), false);
  repo.upsertRoutine({ id: 'nightly', leader: 'mara', title: 'Nightly', schedule: 'daily 09:00', timezone: 'America/Los_Angeles', instructions: 'run it', enabled: true });
  assert.equal(repo.getRoutine('mara', 'nightly').id, 'nightly');
  assert.equal(repo.listRoutines('mara').length, 1);
  repo.putRoutineFiring({ key: 'mara/nightly@x', leader: 'mara', routine_id: 'nightly', firing_id: 'f1', objective_id: 'mara/O9', kind: 'manual' });
  assert.equal(repo.getRoutineFiring('mara/nightly@x').firing_id, 'f1');
  assert.equal(repo.listRoutineFirings('mara', 'nightly').length, 1);

  const rev = repo.revision;
  repo.upsertGoal({ id: 'mara/G2', leader: 'mara', title: 'later', state: 'active' });
  assert.ok(repo.revision > rev);
});

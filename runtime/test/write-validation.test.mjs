// NOT-1709 (P-05): every write is validated as the object it would
// store BEFORE commit — a poisoned update is refused 422 and stores
// nothing (the objective version does not move) — and one invalid
// stored row cannot break a list: GET /work leaves the row out,
// names it in `diagnostics`, and still returns 200. An unknown
// signal kind is refused 422 before anything is stored.
// Run: node --test runtime/test/write-validation.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startService } from '../src/harness.mjs';

const WRITE = 'wr-secret'; // mara write/read, claude:s1
const ADMIN = 'adm-secret';

function fullObjective(oid, leader = 'mara', over = {}) {
  return {
    id: oid, leader, title: `Title for ${oid}`, label: null,
    owner: `leader:${leader}`, session: 'claude:s1', raised_in: 'claude:s1',
    status: 'active', waiting_on: 'none', check_by: null,
    goal_id: `${leader}/G1`, quest: `${leader}/G1/Q1`, no_goal_reason: null,
    parent: null, depends_on: [], keys: [], skip: false,
    action_class: null, done_tier: null, done_check: null, client: null,
    wake: false, handed_over: false, reported: false, ask: null,
    asked_at: null, proposal_ids: [], recommendations: null,
    dealer_issue: null, routine_id: null, routine_firing_id: null,
    form: 'new', version: 1, extra: {},
    ...over,
  };
}

async function setup() {
  const svc = await startService({ mode: 'serve' });
  const repo = svc.repo;
  const tok = (id, secret, leader, scopes, session = null) =>
    repo.putToken({ id, _secret: secret, leader, scopes, session, run: null, revoked: false, version: 1, label: id });
  tok('tok-admin', ADMIN, null, ['admin']);
  tok('tok-write', WRITE, 'mara', ['write:mara', 'read:mara'], 'claude:s1');
  repo.upsertGoal({ id: 'mara/G1', leader: 'mara', title: 'Goal one', state: 'active', why: 'w', priority: 1 });
  repo.upsertQuest({ id: 'mara/G1/Q1', leader: 'mara', goal_id: 'mara/G1', title: 'Quest one', state: 'active', summary: 's', done_when: 'dw', by: '2026-02-01' });
  repo.upsertObjective(fullObjective('mara/O1'));
  let k = 0;
  const update = (body) => {
    k += 1;
    return svc.request('POST', '/v1/leaders/mara/objectives/mara/O1/update', {
      body, token: WRITE,
      headers: {
        'Idempotency-Key': `poison-${k}`,
        'If-Match': String(repo.getObjective('mara/O1').version),
      },
    });
  };
  return { svc, repo, update };
}

test('poison updates are refused 422 before commit and store nothing', async () => {
  const { svc, repo, update } = await setup();
  try {
    const versionBefore = repo.getObjective('mara/O1').version;

    const reported = await update({ reported: 'true' });
    assert.equal(reported.status, 422, JSON.stringify(reported.body));
    assert.equal(reported.body.code, 'validation_failed');
    assert.equal(reported.body.field, '/reported');
    assert.equal(repo.getObjective('mara/O1').version, versionBefore,
      'version unchanged after refused reported update');
    assert.equal(repo.getObjective('mara/O1').reported, false);

    const ask = await update({ ask: 123 });
    assert.equal(ask.status, 422, JSON.stringify(ask.body));
    assert.equal(ask.body.code, 'validation_failed');
    assert.equal(ask.body.field, '/ask');
    assert.equal(repo.getObjective('mara/O1').version, versionBefore,
      'version unchanged after refused ask update');
    assert.equal(repo.getObjective('mara/O1').ask, null);

    const title = await update({ title: '' });
    assert.equal(title.status, 422, JSON.stringify(title.body));
    assert.equal(title.body.code, 'validation_failed');
    assert.equal(title.body.field, '/title');
    assert.equal(repo.getObjective('mara/O1').version, versionBefore,
      'version unchanged after refused title update');
    assert.equal(repo.getObjective('mara/O1').title, 'Title for mara/O1');

    // A valid update still lands afterwards (the refusals committed
    // nothing, so the same If-Match version still applies).
    const ok = await update({ title: 'A real title' });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(repo.getObjective('mara/O1').title, 'A real title');
    assert.equal(repo.getObjective('mara/O1').version, versionBefore + 1);
  } finally { await svc.close(); }
});

test('a stored invalid row does not break GET /work: omitted, named in diagnostics, 200', async () => {
  const { svc, repo } = await setup();
  try {
    // Insert the bad row directly, bypassing the write routes, the
    // way a pre-fix store would already hold one.
    repo.upsertObjective(fullObjective('mara/BAD', 'mara', { reported: 'true' }));

    const res = await svc.request('GET', '/v1/leaders/mara/work', { token: WRITE });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const ids = res.body.objectives.map((o) => o.id);
    assert.ok(ids.includes('mara/O1'), 'valid row still listed');
    assert.ok(!ids.includes('mara/BAD'), 'invalid row omitted from the list');
    assert.ok(!res.body.candidates.some((c) => c.objective_id === 'mara/BAD'));
    assert.ok(Array.isArray(res.body.diagnostics), 'diagnostics field present');
    assert.ok(
      res.body.diagnostics.some((d) => JSON.stringify(d).includes('mara/BAD')),
      `diagnostics name the bad row: ${JSON.stringify(res.body.diagnostics)}`,
    );

    const list = await svc.request('GET', '/v1/leaders/mara/objectives', { token: WRITE });
    assert.equal(list.status, 200, JSON.stringify(list.body));
    assert.ok(!list.body.items.some((o) => o.id === 'mara/BAD'));
    assert.ok(
      (list.body.diagnostics ?? []).some((d) => JSON.stringify(d).includes('mara/BAD')),
      `list diagnostics name the bad row: ${JSON.stringify(list.body.diagnostics)}`,
    );
  } finally { await svc.close(); }
});

test('stored invalid goal and quest rows do not break GET /board (serve)', async () => {
  const { svc, repo } = await setup();
  try {
    repo.upsertQuest({
      id: 'mara/G1/QBAD', leader: 'mara', goal_id: 'mara/G1', title: 123,
      state: 'active', summary: 's', done_when: 'dw', by: '2026-02-01',
    });
    repo.upsertGoal({
      id: 'mara/G2', leader: 'mara', title: 456, state: 'active', why: 'w', priority: 1,
    });

    const res = await svc.request('GET', '/v1/leaders/mara/board', { token: WRITE });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const goalIds = res.body.goals.map((g) => g.id);
    assert.ok(goalIds.includes('mara/G1'), 'valid goal still listed');
    assert.ok(!goalIds.includes('mara/G2'), 'invalid goal omitted');
    const g1 = res.body.goals.find((g) => g.id === 'mara/G1');
    const questIds = (g1.quests ?? []).map((q) => q.id);
    assert.ok(questIds.includes('mara/G1/Q1'), 'valid quest still listed');
    assert.ok(!questIds.includes('mara/G1/QBAD'), 'invalid quest omitted');
    assert.ok(
      (res.body.diagnostics ?? []).some((d) => JSON.stringify(d).includes('mara/G1/QBAD')),
      `diagnostics name the bad quest: ${JSON.stringify(res.body.diagnostics)}`,
    );
    assert.ok(
      (res.body.diagnostics ?? []).some((d) => JSON.stringify(d).includes('mara/G2')),
      `diagnostics name the bad goal: ${JSON.stringify(res.body.diagnostics)}`,
    );
  } finally { await svc.close(); }
});

test('stored invalid goal and quest rows do not break GET /board (fake)', async () => {
  const svc = await startService({ mode: 'fake' });
  const repo = svc.repo;
  try {
    repo.putToken({
      id: 'tok-read', _secret: WRITE, leader: 'mara',
      scopes: ['read:mara'], session: 'claude:s1', run: null, revoked: false,
      version: 1, label: 'tok-read',
    });
    repo.upsertGoal({ id: 'mara/G1', leader: 'mara', title: 'Goal one', state: 'active', why: 'w', priority: 1 });
    repo.upsertGoal({ id: 'mara/G2', leader: 'mara', title: 456, state: 'active', why: 'w', priority: 1 });
    repo.upsertQuest({ id: 'mara/G1/Q1', leader: 'mara', goal_id: 'mara/G1', title: 'Quest one', state: 'active', summary: 's', done_when: 'dw', by: '2026-02-01' });
    repo.upsertQuest({ id: 'mara/G1/QBAD', leader: 'mara', goal_id: 'mara/G1', title: 123, state: 'active', summary: 's', done_when: 'dw', by: '2026-02-01' });
    repo.upsertObjective(fullObjective('mara/O1'));

    const res = await svc.request('GET', '/v1/leaders/mara/board', { token: WRITE });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const goalIds = res.body.goals.map((g) => g.id);
    assert.ok(goalIds.includes('mara/G1'), 'valid goal still listed');
    assert.ok(!goalIds.includes('mara/G2'), 'invalid goal omitted');
    const g1 = res.body.goals.find((g) => g.id === 'mara/G1');
    const questIds = (g1.quests ?? []).map((q) => q.id);
    assert.ok(questIds.includes('mara/G1/Q1'), 'valid quest still listed');
    assert.ok(!questIds.includes('mara/G1/QBAD'), 'invalid quest omitted');
    assert.ok(
      (res.body.diagnostics ?? []).some((d) => JSON.stringify(d).includes('mara/G1/QBAD')),
      `diagnostics name the bad quest: ${JSON.stringify(res.body.diagnostics)}`,
    );
    assert.ok(
      (res.body.diagnostics ?? []).some((d) => JSON.stringify(d).includes('mara/G2')),
      `diagnostics name the bad goal: ${JSON.stringify(res.body.diagnostics)}`,
    );
  } finally { await svc.close(); }
});

test('createAttempt with numeric claim keys is refused 422 and stores nothing', async () => {
  const { svc, repo } = await setup();
  try {
    // A pre-existing objective carrying numeric keys: the automatic
    // attempt path writes Claims that are not part of its Attempt
    // response body, so response-only validation would commit them.
    repo.upsertObjective(fullObjective('mara/OKEYS', 'mara', { keys: [123], action_class: 'internal' }));
    const version = repo.getObjective('mara/OKEYS').version;
    const res = await svc.request('POST', '/v1/leaders/mara/objectives/mara/OKEYS/attempts', {
      body: {}, token: WRITE,
      headers: { 'Idempotency-Key': 'att-numeric-key-1', 'If-Match': String(version) },
    });
    assert.equal(res.status, 422, JSON.stringify(res.body));
    assert.equal(res.body.code, 'validation_failed');
    assert.equal(repo.listAttempts('mara/OKEYS').length, 0, 'no attempt stored');
    assert.equal(
      repo.listClaims('mara').filter((c) => c.objective_id === 'mara/OKEYS').length, 0,
      'no claim stored',
    );
  } finally { await svc.close(); }
});

test('unknown signal kind is refused 422 and stores nothing', async () => {
  const { svc, repo } = await setup();
  try {
    const res = await svc.request('PUT', '/v1/signals/bogus-kind/some-key', {
      body: { body: { state: 'running' } },
      token: ADMIN,
      headers: { 'Idempotency-Key': 'sig-bogus-1' },
    });
    assert.equal(res.status, 422, JSON.stringify(res.body));
    assert.equal(res.body.code, 'validation_failed');
    assert.equal(res.body.field, 'kind');
    assert.equal(repo.getSignal('bogus-kind', 'some-key'), null,
      'unknown-kind signal was not stored');

    const ok = await svc.request('PUT', '/v1/signals/run/run-1', {
      body: { body: { state: 'running' } },
      token: ADMIN,
      headers: { 'Idempotency-Key': 'sig-run-1' },
    });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.kind, 'run');
  } finally { await svc.close(); }
});

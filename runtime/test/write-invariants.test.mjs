// NOT-1769: every objective write path passes through the single
// commit function, which applies the status write rules (ask_required,
// ask_needs_owner_wait, check_by_required, stale_ask,
// dependency_invalid) to the merged row and refuses 422 before
// anything is stored — no version move, no objective event, no
// journal event. Legacy rows that already violate a rule accept
// writes that touch no status field; a status-touching write must
// leave the row valid. Run:
//   node --test runtime/test/write-invariants.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startService } from '../src/harness.mjs';
import { FixedClock } from '../src/clock.mjs';
import { MemoryRepository } from '../src/repository.mjs';
import { SqliteRepository } from '../src/sqlite_repository.mjs';

const WRITE = 'wr-secret';
const ADMIN = 'adm-secret';
const NOW = '2026-12-29T12:00:00-08:00';
const FUTURE = '2026-12-30';

function fullObjective(oid, over = {}) {
  return {
    id: oid, leader: 'mara', title: `Title for ${oid}`, label: null,
    owner: 'leader:mara', session: 'claude:s1', raised_in: 'claude:s1',
    status: 'active', waiting_on: 'none', check_by: FUTURE,
    goal_id: 'mara/G1', quest: 'mara/G1/Q1', no_goal_reason: null,
    parent: null, depends_on: [], keys: [], skip: false,
    action_class: 'internal', done_tier: null, done_check: null, client: null,
    wake: false, handed_over: false, reported: false, ask: null,
    asked_at: null, proposal_ids: [], recommendations: null,
    dealer_issue: null, routine_id: null, routine_firing_id: null,
    form: 'new', version: 1, extra: {},
    ...over,
  };
}

async function setup(backend = 'memory') {
  const repo = backend === 'sqlite' ? new SqliteRepository(':memory:') : new MemoryRepository();
  const svc = await startService({ mode: 'serve', repo, clock: new FixedClock(NOW) });
  const tok = (id, secret, leader, scopes, session = null) =>
    repo.putToken({ id, _secret: secret, leader, scopes, session, run: null, revoked: false, version: 1, label: id });
  tok('tok-admin', ADMIN, null, ['admin']);
  tok('tok-write', WRITE, 'mara', ['write:mara', 'read:mara'], 'claude:s1');
  repo.upsertGoal({ id: 'mara/G1', leader: 'mara', title: 'Goal one', state: 'active', why: 'w', priority: 1, version: 1, extra: {} });
  repo.upsertQuest({ id: 'mara/G1/Q1', leader: 'mara', goal_id: 'mara/G1', title: 'Quest one', state: 'active', summary: 's', done_when: 'dw', by: '2027-01-01', version: 1, extra: {} });
  let k = 0;
  const post = (path, body, oid = null) => {
    const headers = { 'Idempotency-Key': `wi-${++k}` };
    if (oid) headers['If-Match'] = String(repo.getObjective(oid)?.version ?? 1);
    return svc.request('POST', path, { body, token: WRITE, headers });
  };
  const postObj = (oid, suffix, body) => post(
    `/v1/leaders/mara/objectives/${oid}/${suffix}`, body, oid,
  );
  const snapshot = (oid) => ({
    revision: repo.revision,
    version: repo.getObjective(oid)?.version ?? null,
    events: repo.listEvents(0).length,
    objEvents: repo.listObjectiveEvents(oid).length,
    row: structuredClone(repo.getObjective(oid) ?? null),
  });
  const assertRefused = (res, code, before, oid, label = '') => {
    assert.equal(res.status, 422, `${label} ${JSON.stringify(res.body)}`);
    assert.equal(res.body.code, code, `${label} ${JSON.stringify(res.body)}`);
    assert.deepEqual(snapshot(oid), before, `${label} store unchanged after ${code}`);
  };
  return { svc, repo, post, postObj, snapshot, assertRefused, backend };
}

async function withSetup(t, backend, fn) {
  const h = await setup(backend);
  t.after(async () => { await h.svc.close(); if (h.repo.close) h.repo.close(); });
  return fn(h);
}

for (const backend of ['memory', 'sqlite']) {
  test(`update clearing the ask under an owner wait is refused ask_required; an answer still clears ask+wait (${backend})`, async (t) => {
    await withSetup(t, backend, async (h) => {
      h.repo.upsertObjective(fullObjective('mara/O1', {
        waiting_on: 'owner', ask: 'Which colour?', asked_at: '2026-12-28T12:00:00-08:00',
      }));
      const before = h.snapshot('mara/O1');
      const res = await h.postObj('mara/O1', 'update', { ask: null });
      h.assertRefused(res, 'ask_required', before, 'mara/O1', 'update ask:null');

      const ans = await h.postObj('mara/O1', 'answer', { body: 'Use the matte finish' });
      assert.equal(ans.status, 200, JSON.stringify(ans.body));
      const stored = h.repo.getObjective('mara/O1');
      assert.equal(stored.ask, null);
      assert.equal(stored.waiting_on, 'none');
    });
  });

  test(`ask_needs_owner_wait on update/create; ask route sets owner wait and requires check_by (${backend})`, async (t) => {
    await withSetup(t, backend, async (h) => {
      h.repo.upsertObjective(fullObjective('mara/O1'));
      let before = h.snapshot('mara/O1');
      let res = await h.postObj('mara/O1', 'update', {
        ask: 'Pick one?', asked_at: NOW, waiting_on: 'none',
      });
      h.assertRefused(res, 'ask_needs_owner_wait', before, 'mara/O1', 'update ask+none');

      before = h.snapshot('mara/O1');
      res = await h.postObj('mara/O1', 'update', {
        ask: 'Pick one?', asked_at: NOW, waiting_on: 'other',
      });
      h.assertRefused(res, 'ask_needs_owner_wait', before, 'mara/O1', 'update ask+other');

      // Create with a concrete ask but no owner wait.
      const created = await h.post('/v1/leaders/mara/objectives', {
        title: 'Bad ask create', form: 'new', goal_id: 'mara/G1', quest: 'mara/G1/Q1',
        ask: 'Pick one?', asked_at: NOW, waiting_on: 'none',
      });
      assert.equal(created.status, 422, JSON.stringify(created.body));
      assert.equal(created.body.code, 'ask_needs_owner_wait');
      assert.equal(h.repo.listObjectives().some((o) => o.title === 'Bad ask create'), false);

      // The ask route alone yields waiting_on owner, and requires check_by.
      h.repo.upsertObjective(fullObjective('mara/O2', { check_by: null }));
      before = h.snapshot('mara/O2');
      res = await h.postObj('mara/O2', 'ask', { ask: 'Which colour?' });
      h.assertRefused(res, 'check_by_required', before, 'mara/O2', 'ask route no check_by');

      res = await h.postObj('mara/O2', 'ask', { ask: 'Which colour?', check_by: FUTURE });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.waiting_on, 'owner');
      assert.equal(res.body.ask, 'Which colour?');

      const ans = await h.postObj('mara/O2', 'answer', { body: 'Matte' });
      assert.equal(ans.status, 200, JSON.stringify(ans.body));
      assert.equal(h.repo.getObjective('mara/O2').ask, null);
      assert.equal(h.repo.getObjective('mara/O2').waiting_on, 'none');
    });
  });

  test(`every refusal leaves the store unchanged on both backends (${backend})`, async (t) => {
    await withSetup(t, backend, async (h) => {
      // ask_required
      h.repo.upsertObjective(fullObjective('mara/R1', {
        waiting_on: 'owner', ask: 'Q?', asked_at: '2026-12-28T12:00:00-08:00',
      }));
      let before = h.snapshot('mara/R1');
      h.assertRefused(await h.postObj('mara/R1', 'update', { ask: null }), 'ask_required', before, 'mara/R1', 'ask_required');

      // ask_needs_owner_wait
      h.repo.upsertObjective(fullObjective('mara/R2'));
      before = h.snapshot('mara/R2');
      h.assertRefused(
        await h.postObj('mara/R2', 'update', { ask: 'Q?', asked_at: NOW }),
        'ask_needs_owner_wait', before, 'mara/R2', 'ask_needs_owner_wait');

      // check_by_required
      h.repo.upsertObjective(fullObjective('mara/R3', { check_by: null }));
      before = h.snapshot('mara/R3');
      h.assertRefused(
        await h.postObj('mara/R3', 'update', { waiting_on: 'owner', ask: 'Q?', asked_at: NOW }),
        'check_by_required', before, 'mara/R3', 'check_by_required');

      // stale_ask: status-touching write keeping an ask older than an answer
      h.repo.upsertObjective(fullObjective('mara/R4', {
        waiting_on: 'owner', ask: 'Approve?', asked_at: '2026-12-27T12:00:00-08:00',
        extra: { answers: [{ date: '2026-12-28', text: 'already answered' }] },
      }));
      before = h.snapshot('mara/R4');
      h.assertRefused(
        await h.postObj('mara/R4', 'update', { check_by: '2027-01-05' }),
        'stale_ask', before, 'mara/R4', 'stale_ask');

      // dependency_invalid: missing edge target
      h.repo.upsertObjective(fullObjective('mara/R5'));
      before = h.snapshot('mara/R5');
      h.assertRefused(
        await h.postObj('mara/R5', 'update', { depends_on: ['mara/NOPE'] }),
        'dependency_invalid', before, 'mara/R5', 'dependency_invalid');
    });
  });
}

test('reported, handover and accept refuse a hold-violating row and store nothing', async (t) => {
  await withSetup(t, 'memory', async (h) => {
    const seedHoldBad = (oid, over = {}) => h.repo.upsertObjective(fullObjective(oid, {
      status: 'hold', waiting_on: 'run', check_by: '2026-12-30', ...over,
    }));
    seedHoldBad('mara/HB1');
    let before = h.snapshot('mara/HB1');
    h.assertRefused(
      await h.postObj('mara/HB1', 'reported', { reported: true }),
      'validation_failed', before, 'mara/HB1', 'reported');

    seedHoldBad('mara/HB2');
    before = h.snapshot('mara/HB2');
    h.assertRefused(
      await h.postObj('mara/HB2', 'handover', { to: 'leader:jin' }),
      'validation_failed', before, 'mara/HB2', 'handover');

    seedHoldBad('mara/HB3', { handed_over: true });
    before = h.snapshot('mara/HB3');
    h.assertRefused(
      await h.postObj('mara/HB3', 'accept', {}),
      'validation_failed', before, 'mara/HB3', 'accept');
  });
});

test('hold, resume and answer refuse rows a status-touching write would leave invalid', async (t) => {
  await withSetup(t, 'memory', async (h) => {
    h.repo.upsertObjective(fullObjective('mara/CX', { status: 'canceled' }));
    // hold touches status fields; the row depends on a canceled objective.
    h.repo.upsertObjective(fullObjective('mara/D1', {
      waiting_on: 'owner', ask: 'Q?', asked_at: '2026-12-28T12:00:00-08:00',
      depends_on: ['mara/CX'],
    }));
    let before = h.snapshot('mara/D1');
    h.assertRefused(await h.postObj('mara/D1', 'hold', {}), 'dependency_invalid', before, 'mara/D1', 'hold');

    // answer touches ask/waiting_on on the same broken-dependency row.
    before = h.snapshot('mara/D1');
    h.assertRefused(
      await h.postObj('mara/D1', 'answer', { body: 'An answer' }),
      'dependency_invalid', before, 'mara/D1', 'answer');

    // resume sets status active; a held row carrying an ask with no
    // owner wait would be left invalid.
    h.repo.upsertObjective(fullObjective('mara/D2', {
      status: 'hold', waiting_on: 'none', ask: 'Pending question?',
      asked_at: '2026-12-28T12:00:00-08:00',
    }));
    before = h.snapshot('mara/D2');
    h.assertRefused(
      await h.postObj('mara/D2', 'resume', { owner_quote: 'resume it', source: 'owner chat' }),
      'ask_needs_owner_wait', before, 'mara/D2', 'resume');
  });
});

test('settle paths refuse: run-end and interrupted grade keep ask under waiting none; record ask needs check_by', async (t) => {
  await withSetup(t, 'memory', async (h) => {
    const mkAttempt = (oid, over = {}) => h.repo.upsertAttempt({
      id: `${oid}/A1`, objective_id: oid, leader: 'mara', kind: 'automatic',
      state: 'pending', run: 'run-1', version: 1,
      created_at: '2026-12-29T11:00:00-08:00', updated_at: '2026-12-29T11:00:00-08:00',
      extra: {}, ...over,
    });
    // run-end sets waiting_on none but keeps the concrete ask.
    h.repo.upsertObjective(fullObjective('mara/S1', {
      waiting_on: 'owner', ask: 'Approve?', asked_at: '2026-12-28T12:00:00-08:00',
    }));
    mkAttempt('mara/S1');
    let before = h.snapshot('mara/S1');
    h.assertRefused(
      await h.postObj('mara/S1', 'run-end', { run: 'run-1', state: 'complete' }),
      'ask_needs_owner_wait', before, 'mara/S1', 'run-end');
    assert.equal(h.repo.getAttempt('mara/S1/A1').state, 'pending', 'attempt unchanged after refused run-end');

    // Interrupted grade lands in review with waiting_on none, ask kept.
    h.repo.upsertObjective(fullObjective('mara/S2', {
      waiting_on: 'owner', ask: 'Approve?', asked_at: '2026-12-28T12:00:00-08:00',
    }));
    mkAttempt('mara/S2', { state: 'accepted' });
    before = h.snapshot('mara/S2');
    h.assertRefused(
      await h.svc.request('POST', '/v1/leaders/mara/objectives/mara/S2/attempts/mara/S2/A1/grade-interrupted', {
        body: {}, token: WRITE,
        headers: { 'Idempotency-Key': 'wi-grade-1', 'If-Match': String(h.repo.getObjective('mara/S2').version) },
      }),
      'ask_needs_owner_wait', before, 'mara/S2', 'grade-interrupted');

    // Record with an ask sets waiting_on owner; without check_by it refuses.
    h.repo.upsertObjective(fullObjective('mara/S3', { waiting_on: 'run', check_by: null }));
    mkAttempt('mara/S3');
    h.repo.putResult({
      run: 'run-1', leader: 'mara',
      result: { schema: 'agent-result/1', run: 'run-1', status: 'failed', summary: 'blocked', ledger: 'mara/S3', outcome: 'blocked' },
      received_at: '2026-12-29T11:30:00-08:00',
    });
    before = h.snapshot('mara/S3');
    h.assertRefused(
      await h.postObj('mara/S3', 'record', { source: 'run-1', ask: 'Which colour wins?' }),
      'check_by_required', before, 'mara/S3', 'record ask');
  });
});

test('dependency_invalid: canceled, missing and cycle edges refused; valid edge and cancel-with-dependents succeed', async (t) => {
  await withSetup(t, 'memory', async (h) => {
    h.repo.upsertObjective(fullObjective('mara/DA'));
    h.repo.upsertObjective(fullObjective('mara/DB'));
    // Valid edge.
    const ok = await h.postObj('mara/DB', 'update', { depends_on: ['mara/DA'] });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));

    // Cycle: DA -> DB -> DA.
    let before = h.snapshot('mara/DA');
    h.assertRefused(
      await h.postObj('mara/DA', 'update', { depends_on: ['mara/DB'] }),
      'dependency_invalid', before, 'mara/DA', 'cycle');

    // Missing target.
    before = h.snapshot('mara/DB');
    h.assertRefused(
      await h.postObj('mara/DB', 'update', { depends_on: ['mara/GHOST'] }),
      'dependency_invalid', before, 'mara/DB', 'missing');

    // Cancel DA (record path, no ask) with DB depending on it.
    const depBefore = structuredClone(h.repo.getObjective('mara/DB'));
    const cancelled = await h.postObj('mara/DA', 'record', { source: 'manual-close', status: 'canceled' });
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
    assert.equal(h.repo.getObjective('mara/DA').status, 'canceled');
    assert.deepEqual(h.repo.getObjective('mara/DB'), depBefore, 'dependent row unchanged by the cancel');

    // Edge to the now-canceled DA is refused on a fresh objective.
    h.repo.upsertObjective(fullObjective('mara/DC'));
    before = h.snapshot('mara/DC');
    h.assertRefused(
      await h.postObj('mara/DC', 'update', { depends_on: ['mara/DA'] }),
      'dependency_invalid', before, 'mara/DC', 'canceled edge');
  });
});

test('legacy kite row: non-status writes succeed, check_by alone refuses ask_required, fixing writes succeed', async (t) => {
  await withSetup(t, 'memory', async (h) => {
    const KITE = 'mara/2026-12-27-kite-account-usage-leak-complete-exposure-and-nonpersistent-usage-assess';
    const seedKite = (oid) => {
      h.repo.upsertObjective(fullObjective(oid, {
        title: 'Kite account usage leak',
        waiting_on: 'owner', ask: null, asked_at: null, reported: false,
        extra: { ask_updated: '2026-12-27' },
      }));
      h.repo.putObjectiveEvent({
        id: `${oid}/ans1`, objective_id: oid, leader: 'mara', kind: 'answer',
        body: 'first answer', at: '2026-12-27T10:00:00-08:00', extra: { date: '2026-12-27' },
      });
      h.repo.putObjectiveEvent({
        id: `${oid}/ans2`, objective_id: oid, leader: 'mara', kind: 'answer',
        body: 'second answer', at: '2026-12-28T10:00:00-08:00', extra: { date: '2026-12-28' },
      });
    };
    seedKite(KITE);

    // Non-status write succeeds on the legacy row (update and reported).
    let res = await h.postObj(KITE, 'update', { title: 'Kite account usage leak assess' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    res = await h.postObj(KITE, 'reported', { reported: true });
    assert.equal(res.status, 200, JSON.stringify(res.body));

    // Setting check_by alone touches a status field but leaves the
    // owner wait without an ask: refused, store unchanged.
    const before = h.snapshot(KITE);
    h.assertRefused(
      await h.postObj(KITE, 'update', { check_by: '2027-01-05' }),
      'ask_required', before, KITE, 'legacy check_by only');

    // Setting waiting_on none fixes the row.
    res = await h.postObj(KITE, 'update', { waiting_on: 'none' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(h.repo.getObjective(KITE).waiting_on, 'none');

    // Setting a concrete ask (with a fresh asked_at) fixes a second copy.
    const KITE2 = `${KITE}-2`;
    seedKite(KITE2);
    res = await h.postObj(KITE2, 'update', {
      ask: 'Approve the kite fix?', asked_at: '2026-12-29T13:00:00-08:00', check_by: '2027-01-05',
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const fixed = h.repo.getObjective(KITE2);
    assert.equal(fixed.waiting_on, 'owner');
    assert.equal(fixed.ask, 'Approve the kite fix?');
  });
});

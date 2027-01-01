// NOT-1769: every objective write path passes through the single
// commit function, which applies the status write rules (ask_required,
// ask_needs_owner_wait, check_by_required, stale_ask,
// dependency_invalid) to the merged row.
// NOT-1927: the wait rules and the merged-link rule warn instead of
// refusing — the write stands and carries the named warning, and
// the work view recomputes the same codes. Only dependency_invalid
// (and, outside the commit, invalid bodies, scope and version
// conflicts) still refuses before anything is stored.
// Run:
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
  // A succeeding write that carries the named warning for `code`.
  const assertWarns = (res, code, label = '') => {
    assert.ok([200, 201].includes(res.status), `${label} ${JSON.stringify(res.body)}`);
    assert.ok(
      (res.body.warnings ?? []).some((w) => String(w).startsWith(`${code}:`)),
      `${label} warnings name ${code}: ${JSON.stringify(res.body.warnings)}`,
    );
  };
  const workWarningCodes = async (oid) => {
    const res = await svc.request('GET', '/v1/leaders/mara/work', { token: WRITE });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return (res.body.warnings ?? [])
      .filter((w) => w.objective_id === oid).map((w) => w.code);
  };
  return { svc, repo, post, postObj, snapshot, assertRefused, assertWarns, workWarningCodes, backend };
}

async function withSetup(t, backend, fn) {
  const h = await setup(backend);
  t.after(async () => { await h.svc.close(); if (h.repo.close) h.repo.close(); });
  return fn(h);
}

for (const backend of ['memory', 'sqlite']) {
  test(`update clearing the ask under an owner wait succeeds with an ask_required warning; an answer still clears ask+wait (${backend})`, async (t) => {
    await withSetup(t, backend, async (h) => {
      h.repo.upsertObjective(fullObjective('mara/O1', {
        waiting_on: 'owner', ask: 'Which colour?', asked_at: '2026-12-28T12:00:00-08:00',
      }));
      const res = await h.postObj('mara/O1', 'update', { ask: null });
      h.assertWarns(res, 'ask_required', 'update ask:null');
      const stored = h.repo.getObjective('mara/O1');
      assert.equal(stored.ask, null);
      assert.equal(stored.waiting_on, 'owner');
      assert.ok((await h.workWarningCodes('mara/O1')).includes('ask_required'),
        'work view names ask_required for the stored row');

      // Restoring a concrete ask (owner wait already set) succeeds,
      // and an answer then clears ask+wait as before.
      const restored = await h.postObj('mara/O1', 'update', {
        ask: 'Which colour?', asked_at: NOW,
      });
      assert.equal(restored.status, 200, JSON.stringify(restored.body));
      const ans = await h.postObj('mara/O1', 'answer', { body: 'Use the matte finish' });
      assert.equal(ans.status, 200, JSON.stringify(ans.body));
      const after = h.repo.getObjective('mara/O1');
      assert.equal(after.ask, null);
      assert.equal(after.waiting_on, 'none');
    });
  });

  test(`ask_needs_owner_wait warns on update/create; ask route sets owner wait and warns without check_by (${backend})`, async (t) => {
    await withSetup(t, backend, async (h) => {
      h.repo.upsertObjective(fullObjective('mara/O1'));
      h.assertWarns(await h.postObj('mara/O1', 'update', {
        ask: 'Pick one?', asked_at: NOW, waiting_on: 'none',
      }), 'ask_needs_owner_wait', 'update ask+none');
      assert.equal(h.repo.getObjective('mara/O1').ask, 'Pick one?');

      h.assertWarns(await h.postObj('mara/O1', 'update', {
        ask: 'Pick one?', asked_at: NOW, waiting_on: 'other',
      }), 'ask_needs_owner_wait', 'update ask+other');
      assert.ok((await h.workWarningCodes('mara/O1')).includes('ask_needs_owner_wait'));

      // Create with a concrete ask but no owner wait.
      const created = await h.post('/v1/leaders/mara/objectives', {
        title: 'Bad ask create', form: 'new', goal_id: 'mara/G1', quest: 'mara/G1/Q1',
        ask: 'Pick one?', asked_at: NOW, waiting_on: 'none',
      });
      h.assertWarns(created, 'ask_needs_owner_wait', 'create ask+none');
      assert.equal(created.status, 201, JSON.stringify(created.body));
      assert.equal(h.repo.listObjectives().some((o) => o.title === 'Bad ask create'), true);
      assert.ok((await h.workWarningCodes(created.body.id)).includes('ask_needs_owner_wait'));

      // The ask route alone yields waiting_on owner without check_by:
      // it warns check_by_required instead of refusing.
      h.repo.upsertObjective(fullObjective('mara/O2', { check_by: null }));
      const res = await h.postObj('mara/O2', 'ask', { ask: 'Which colour?' });
      h.assertWarns(res, 'check_by_required', 'ask route no check_by');
      assert.equal(res.body.waiting_on, 'owner');
      assert.equal(res.body.ask, 'Which colour?');
      assert.ok((await h.workWarningCodes('mara/O2')).includes('check_by_required'));

      const fixed = await h.postObj('mara/O2', 'ask', { ask: 'Which colour?', check_by: FUTURE });
      assert.equal(fixed.status, 200, JSON.stringify(fixed.body));
      assert.equal(fixed.body.waiting_on, 'owner');
      assert.equal(fixed.body.ask, 'Which colour?');
      assert.ok(!(fixed.body.warnings ?? []).some((w) => w.startsWith('check_by_required:')),
        'healthy ask carries no check_by_required warning');

      const ans = await h.postObj('mara/O2', 'answer', { body: 'Matte' });
      assert.equal(ans.status, 200, JSON.stringify(ans.body));
      assert.equal(h.repo.getObjective('mara/O2').ask, null);
      assert.equal(h.repo.getObjective('mara/O2').waiting_on, 'none');
    });
  });

  test(`every wait warning succeeds and stores; dependency_invalid still refuses unchanged (${backend})`, async (t) => {
    await withSetup(t, backend, async (h) => {
      // ask_required
      h.repo.upsertObjective(fullObjective('mara/R1', {
        waiting_on: 'owner', ask: 'Q?', asked_at: '2026-12-28T12:00:00-08:00',
      }));
      h.assertWarns(
        await h.postObj('mara/R1', 'update', { ask: null }),
        'ask_required', 'ask_required');
      assert.equal(h.repo.getObjective('mara/R1').ask, null);

      // ask_needs_owner_wait
      h.repo.upsertObjective(fullObjective('mara/R2'));
      h.assertWarns(
        await h.postObj('mara/R2', 'update', { ask: 'Q?', asked_at: NOW }),
        'ask_needs_owner_wait', 'ask_needs_owner_wait');
      assert.equal(h.repo.getObjective('mara/R2').ask, 'Q?');

      // check_by_required
      h.repo.upsertObjective(fullObjective('mara/R3', { check_by: null }));
      h.assertWarns(
        await h.postObj('mara/R3', 'update', { waiting_on: 'owner', ask: 'Q?', asked_at: NOW }),
        'check_by_required', 'check_by_required');
      assert.equal(h.repo.getObjective('mara/R3').waiting_on, 'owner');

      // stale_ask: status-touching write keeping an ask older than an answer
      h.repo.upsertObjective(fullObjective('mara/R4', {
        waiting_on: 'owner', ask: 'Approve?', asked_at: '2026-12-27T12:00:00-08:00',
        extra: { answers: [{ date: '2026-12-28', text: 'already answered' }] },
      }));
      h.assertWarns(
        await h.postObj('mara/R4', 'update', { check_by: '2027-01-05' }),
        'stale_ask', 'stale_ask');
      assert.equal(h.repo.getObjective('mara/R4').check_by, '2027-01-05');
      assert.ok((await h.workWarningCodes('mara/R4')).includes('stale_ask'),
        'work view names stale_ask for the stored row');

      // dependency_invalid: missing edge target still refuses, store unchanged
      h.repo.upsertObjective(fullObjective('mara/R5'));
      const before = h.snapshot('mara/R5');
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

test('hold and answer refuse a dependency-invalid row; resume warns ask_needs_owner_wait on a held ask row', async (t) => {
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
    // owner wait resumes with the named warning and the work view
    // names the same code (NOT-1927).
    h.repo.upsertObjective(fullObjective('mara/D2', {
      status: 'hold', waiting_on: 'none', ask: 'Pending question?',
      asked_at: '2026-12-28T12:00:00-08:00',
    }));
    h.assertWarns(
      await h.postObj('mara/D2', 'resume', { owner_quote: 'resume it', source: 'owner chat' }),
      'ask_needs_owner_wait', 'resume');
    assert.equal(h.repo.getObjective('mara/D2').status, 'active');
    assert.ok((await h.workWarningCodes('mara/D2')).includes('ask_needs_owner_wait'));
  });
});

test('settle paths warn: run-end and interrupted grade keep ask under waiting none; record ask warns without check_by', async (t) => {
  await withSetup(t, 'memory', async (h) => {
    const mkAttempt = (oid, over = {}) => h.repo.upsertAttempt({
      id: `${oid}/A1`, objective_id: oid, leader: 'mara', kind: 'automatic',
      state: 'pending', run: 'run-1', version: 1,
      created_at: '2026-12-29T11:00:00-08:00', updated_at: '2026-12-29T11:00:00-08:00',
      extra: {}, ...over,
    });
    // run-end sets waiting_on none but keeps the concrete ask: it
    // settles with a named warning, and the attempt moves.
    h.repo.upsertObjective(fullObjective('mara/S1', {
      waiting_on: 'owner', ask: 'Approve?', asked_at: '2026-12-28T12:00:00-08:00',
    }));
    mkAttempt('mara/S1');
    h.assertWarns(
      await h.postObj('mara/S1', 'run-end', { run: 'run-1', state: 'complete' }),
      'ask_needs_owner_wait', 'run-end');
    assert.equal(h.repo.getAttempt('mara/S1/A1').state, 'complete', 'attempt settled after warned run-end');
    assert.equal(h.repo.getObjective('mara/S1').status, 'review');
    assert.ok((await h.workWarningCodes('mara/S1')).includes('ask_needs_owner_wait'));

    // Interrupted grade lands in review with waiting_on none, ask kept.
    h.repo.upsertObjective(fullObjective('mara/S2', {
      waiting_on: 'owner', ask: 'Approve?', asked_at: '2026-12-28T12:00:00-08:00',
    }));
    mkAttempt('mara/S2', { state: 'accepted' });
    const graded = await h.svc.request('POST', '/v1/leaders/mara/objectives/mara/S2/attempts/mara/S2/A1/grade-interrupted', {
      body: {}, token: WRITE,
      headers: { 'Idempotency-Key': 'wi-grade-1', 'If-Match': String(h.repo.getObjective('mara/S2').version) },
    });
    assert.equal(graded.status, 200, JSON.stringify(graded.body));
    assert.ok((graded.body.warnings ?? []).some((w) => w.startsWith('ask_needs_owner_wait:')),
      `grade-interrupted warns ask_needs_owner_wait: ${JSON.stringify(graded.body.warnings)}`);
    assert.equal(h.repo.getObjective('mara/S2').status, 'review');

    // Record with an ask sets waiting_on owner; without check_by it
    // records with a named check_by_required warning.
    h.repo.upsertObjective(fullObjective('mara/S3', { waiting_on: 'run', check_by: null }));
    mkAttempt('mara/S3');
    h.repo.putResult({
      run: 'run-1', leader: 'mara',
      result: { schema: 'agent-result/1', run: 'run-1', status: 'failed', summary: 'blocked', ledger: 'mara/S3', outcome: 'blocked' },
      received_at: '2026-12-29T11:30:00-08:00',
    });
    const recorded = await h.postObj('mara/S3', 'record', { source: 'run-1', ask: 'Which colour wins?' });
    h.assertWarns(recorded, 'check_by_required', 'record ask');
    assert.ok(String(recorded.body.warning ?? '').includes('check_by_required:'),
      `record warning string names check_by_required: ${recorded.body.warning}`);
    assert.equal(h.repo.getObjective('mara/S3').ask, 'Which colour wins?');
    assert.equal(h.repo.getObjective('mara/S3').waiting_on, 'owner');
    assert.ok((await h.workWarningCodes('mara/S3')).includes('check_by_required'));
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

test('legacy kite row: non-status writes succeed, check_by alone warns ask_required, fixing writes succeed', async (t) => {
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
    // owner wait without an ask: it succeeds with the named warning
    // and the work view names the same code (NOT-1927).
    h.assertWarns(
      await h.postObj(KITE, 'update', { check_by: '2027-01-05' }),
      'ask_required', 'legacy check_by only');
    assert.equal(h.repo.getObjective(KITE).check_by, '2027-01-05');
    assert.ok((await h.workWarningCodes(KITE)).includes('ask_required'));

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

test('NOT-1927 each wait/merged code on create and record succeeds with a named warning on the record and work view', async (t) => {
  await withSetup(t, 'memory', async (h) => {
    const create = (over) => h.post('/v1/leaders/mara/objectives', {
      title: 'Warned create', form: 'new', goal_id: 'mara/G1', quest: 'mara/G1/Q1', ...over,
    });
    // ask_required on create.
    let res = await create({
      waiting_on: 'owner', check_by: FUTURE, ask: null,
    });
    h.assertWarns(res, 'ask_required', 'create ask_required');
    assert.ok((await h.workWarningCodes(res.body.id)).includes('ask_required'));

    // check_by_required on create.
    res = await create({ waiting_on: 'other', check_by: null });
    h.assertWarns(res, 'check_by_required', 'create check_by_required');
    assert.ok((await h.workWarningCodes(res.body.id)).includes('check_by_required'));

    // stale_ask on create (ask predates a recorded answer; the
    // top-level `answers` array lands in extra.answers on merge).
    res = await create({
      waiting_on: 'owner', check_by: FUTURE,
      ask: 'Approve?', asked_at: '2026-12-27T12:00:00-08:00',
      answers: [{ date: '2026-12-28', text: 'already answered' }],
    });
    h.assertWarns(res, 'stale_ask', 'create stale_ask');
    assert.ok((await h.workWarningCodes(res.body.id)).includes('stale_ask'));

    // merged_check_unresolvable on create and on update.
    res = await create({ done_tier: 'merged', done_check: 'looks done to me' });
    h.assertWarns(res, 'merged_check_unresolvable', 'create merged_check_unresolvable');
    const mergedId = res.body.id;
    assert.ok((await h.workWarningCodes(mergedId)).includes('merged_check_unresolvable'));
    h.assertWarns(
      await h.postObj(mergedId, 'update', { done_check: 'still no link named' }),
      'merged_check_unresolvable', 'update merged_check_unresolvable');

    // merged_check_unresolvable on record (non-terminal record keeps
    // the merged check in scope): succeeds, warnings + warning name it.
    const recorded = await h.postObj(mergedId, 'record', {
      source: 'manual-review', status: 'review',
    });
    h.assertWarns(recorded, 'merged_check_unresolvable', 'record merged_check_unresolvable');
    assert.ok(String(recorded.body.warning ?? '').includes('merged_check_unresolvable:'),
      `record warning string names the code: ${recorded.body.warning}`);
    assert.equal(h.repo.getObjective(mergedId).status, 'review');

    // ask_required on record: waiting owner with no ask records as-is.
    h.repo.upsertObjective(fullObjective('mara/REC1'));
    const asked = await h.postObj('mara/REC1', 'record', {
      source: 'manual-wait', status: 'waiting', waiting_on: 'owner',
    });
    h.assertWarns(asked, 'ask_required', 'record ask_required');
    assert.ok(String(asked.body.warning ?? '').includes('ask_required:'),
      `record warning string names ask_required: ${asked.body.warning}`);
    assert.equal(h.repo.getObjective('mara/REC1').waiting_on, 'owner');
    assert.ok((await h.workWarningCodes('mara/REC1')).includes('ask_required'));

    // stale_ask on record: a non-terminal record keeps an ask that
    // predates a recorded answer; the record stands with the named
    // warning on the record and in the work view.
    h.repo.upsertObjective(fullObjective('mara/REC2', {
      waiting_on: 'owner', ask: 'Approve?', asked_at: '2026-12-27T12:00:00-08:00',
      check_by: FUTURE,
      extra: { answers: [{ date: '2026-12-28', text: 'already answered' }] },
    }));
    const staleRecorded = await h.postObj('mara/REC2', 'record', {
      source: 'manual-stale', status: 'review',
    });
    h.assertWarns(staleRecorded, 'stale_ask', 'record stale_ask');
    assert.ok(String(staleRecorded.body.warning ?? '').includes('stale_ask:'),
      `record warning string names stale_ask: ${staleRecorded.body.warning}`);
    assert.equal(h.repo.getObjective('mara/REC2').status, 'review');
    assert.equal(h.repo.getObjective('mara/REC2').ask, 'Approve?');
    assert.ok((await h.workWarningCodes('mara/REC2')).includes('stale_ask'));

    // ask_needs_owner_wait on record: a non-terminal record keeps a
    // concrete ask under a non-owner wait; it stands with the named
    // warning on the record and in the work view.
    h.repo.upsertObjective(fullObjective('mara/REC3', {
      waiting_on: 'none', ask: 'Pick one?', asked_at: NOW, check_by: FUTURE,
    }));
    const needsOwner = await h.postObj('mara/REC3', 'record', {
      source: 'manual-needs-owner', status: 'review',
    });
    h.assertWarns(needsOwner, 'ask_needs_owner_wait', 'record ask_needs_owner_wait');
    assert.ok(String(needsOwner.body.warning ?? '').includes('ask_needs_owner_wait:'),
      `record warning string names ask_needs_owner_wait: ${needsOwner.body.warning}`);
    assert.equal(h.repo.getObjective('mara/REC3').status, 'review');
    assert.equal(h.repo.getObjective('mara/REC3').waiting_on, 'none');
    assert.equal(h.repo.getObjective('mara/REC3').ask, 'Pick one?');
    assert.ok((await h.workWarningCodes('mara/REC3')).includes('ask_needs_owner_wait'));
  });
});

test('NOT-1927 existing bad wait/link: answer, close done and cancel all stand; a healthy Objective stays writable', async (t) => {
  await withSetup(t, 'memory', async (h) => {
    // Answer as owner on a bad-wait row (owner wait, stale ask, no
    // check_by): the answer lands and clears ask+wait.
    h.repo.upsertObjective(fullObjective('mara/BAD-ANS', {
      waiting_on: 'owner', ask: 'Approve?', asked_at: '2026-12-27T12:00:00-08:00',
      check_by: null,
      extra: { answers: [{ date: '2026-12-28', text: 'earlier answer' }] },
    }));
    const ans = await h.postObj('mara/BAD-ANS', 'answer', { body: 'Approved, ship it' });
    assert.equal(ans.status, 200, JSON.stringify(ans.body));
    const answers = h.repo.listObjectiveEvents('mara/BAD-ANS', 'answer')
      .map((e) => e.body);
    assert.ok(answers.includes('Approved, ship it'), `answer read back: ${JSON.stringify(answers)}`);
    const answeredRow = h.repo.getObjective('mara/BAD-ANS');
    assert.equal(answeredRow.ask, null);
    assert.equal(answeredRow.waiting_on, 'none');

    // Close done on a bad merged-link + bad-wait row: the close
    // stands with the done-check warning naming the failed check.
    h.repo.upsertObjective(fullObjective('mara/BAD-DONE', {
      waiting_on: 'owner', ask: null, check_by: null,
      done_tier: 'merged', done_check: 'work looks merged now',
    }));
    const closed = await h.postObj('mara/BAD-DONE', 'record', {
      source: 'manual-close', status: 'done',
    });
    assert.equal(closed.status, 200, JSON.stringify(closed.body));
    assert.equal(closed.body.status, 'done');
    assert.match(String(closed.body.warning ?? ''), /checked and false/,
      `done close warns its failed check: ${closed.body.warning}`);
    assert.equal(h.repo.getObjective('mara/BAD-DONE').status, 'done', 'terminal state read back');

    // Cancel on a separate bad-link row: the cancel stands.
    h.repo.upsertObjective(fullObjective('mara/BAD-CANCEL', {
      waiting_on: 'other', check_by: null,
      done_tier: 'merged', done_check: 'merged shortly',
    }));
    const cancelled = await h.postObj('mara/BAD-CANCEL', 'record', {
      source: 'manual-cancel', status: 'canceled',
    });
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
    assert.equal(h.repo.getObjective('mara/BAD-CANCEL').status, 'canceled', 'terminal state read back');

    // A second healthy Objective remains writable throughout.
    h.repo.upsertObjective(fullObjective('mara/HEALTHY'));
    const healthy = await h.postObj('mara/HEALTHY', 'update', { title: 'Healthy renamed' });
    assert.equal(healthy.status, 200, JSON.stringify(healthy.body));
    assert.equal(h.repo.getObjective('mara/HEALTHY').title, 'Healthy renamed');
    const created = await h.post('/v1/leaders/mara/objectives', {
      title: 'Healthy create', form: 'new', goal_id: 'mara/G1', quest: 'mara/G1/Q1',
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
  });
});

test('NOT-1927 repair: answer-event read failure warns stale_ask_unverifiable; update, answer, close and cancel stand', async (t) => {
  await withSetup(t, 'memory', async (h) => {
    const seedAsk = (oid) => h.repo.upsertObjective(fullObjective(oid, {
      waiting_on: 'owner', ask: 'Approve?', asked_at: '2026-12-27T12:00:00-08:00',
      check_by: FUTURE,
    }));
    seedAsk('mara/FAIL-UPD');
    seedAsk('mara/FAIL-ANS');
    seedAsk('mara/FAIL-DONE');
    seedAsk('mara/FAIL-CANCEL');
    h.repo.upsertObjective(fullObjective('mara/FAIL-OK'));

    const original = h.repo.listObjectiveEvents.bind(h.repo);
    h.repo.listObjectiveEvents = (id, kind = null) => {
      if (kind === 'answer') throw new Error('answer store unavailable');
      return original(id, kind);
    };
    try {
      // Update retaining the ask: the write stands with the named
      // unverifiable warning carrying the cause (mirrors the Python
      // settle path); it is never read as "no newer answer".
      const upd = await h.postObj('mara/FAIL-UPD', 'update', { title: 'Renamed while answers unreadable', check_by: '2027-01-06' });
      assert.equal(upd.status, 200, JSON.stringify(upd.body));
      assert.ok((upd.body.warnings ?? []).some(
        (w) => String(w).startsWith('stale_ask_unverifiable:') && String(w).includes('answer store unavailable')),
        `update warns stale_ask_unverifiable with cause: ${JSON.stringify(upd.body.warnings)}`);
      assert.equal(h.repo.getObjective('mara/FAIL-UPD').title, 'Renamed while answers unreadable');

      // Answer as owner: the answer stands despite the failed
      // answer-event read (the merged row clears the ask; the answer
      // event itself is appended via the unfiltered read).
      const ans = await h.postObj('mara/FAIL-ANS', 'answer', { body: 'Approved' });
      assert.equal(ans.status, 200, JSON.stringify(ans.body));

      // Close done retaining the ask: terminal state stands.
      const closed = await h.postObj('mara/FAIL-DONE', 'record', {
        source: 'manual-close', status: 'done',
      });
      assert.equal(closed.status, 200, JSON.stringify(closed.body));
      assert.ok(String(closed.body.warning ?? '').includes('stale_ask_unverifiable:'),
        `close warns stale_ask_unverifiable: ${closed.body.warning}`);
      assert.equal(h.repo.getObjective('mara/FAIL-DONE').status, 'done', 'terminal state read back');

      // Cancel retaining the ask: terminal state stands.
      const cancelled = await h.postObj('mara/FAIL-CANCEL', 'record', {
        source: 'manual-cancel', status: 'canceled',
      });
      assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
      assert.ok(String(cancelled.body.warning ?? '').includes('stale_ask_unverifiable:'),
        `cancel warns stale_ask_unverifiable: ${cancelled.body.warning}`);
      assert.equal(h.repo.getObjective('mara/FAIL-CANCEL').status, 'canceled', 'terminal state read back');
    } finally {
      h.repo.listObjectiveEvents = original;
    }
    const answers = h.repo.listObjectiveEvents('mara/FAIL-ANS', 'answer').map((e) => e.body);
    assert.ok(answers.includes('Approved'), `answer read back: ${JSON.stringify(answers)}`);
    assert.equal(h.repo.getObjective('mara/FAIL-ANS').ask, null);

    // A healthy Objective remains writable after the failure clears.
    const ok = await h.postObj('mara/FAIL-OK', 'update', { title: 'Healthy renamed' });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(h.repo.getObjective('mara/FAIL-OK').title, 'Healthy renamed');
  });
});

test('NOT-1927 hard refusals still fail without mutation: invalid body, scope, version conflict, missing/cyclic dependency', async (t) => {
  await withSetup(t, 'memory', async (h) => {
    h.repo.upsertObjective(fullObjective('mara/HARD1'));
    // Invalid body: update may not set evidence directly.
    let before = h.snapshot('mara/HARD1');
    let res = await h.postObj('mara/HARD1', 'update', { evidence: 'nope' });
    h.assertRefused(res, 'immutable_field', before, 'mara/HARD1', 'invalid body');

    // Scope: an objective of another leader is a 404 in this
    // leader's namespace and is never mutated.
    h.repo.upsertObjective(fullObjective('mara/FOREIGN', { leader: 'jin', quest: 'misc', goal_id: null }));
    const foreignBefore = h.snapshot('mara/FOREIGN');
    res = await h.postObj('mara/FOREIGN', 'update', { title: 'crossed' });
    assert.equal(res.status, 404, JSON.stringify(res.body));
    assert.deepEqual(h.snapshot('mara/FOREIGN'), foreignBefore, 'foreign row unchanged');

    // Version conflict: a stale If-Match refuses without mutation
    // (the HTTP precondition check answers 412; the handler's own
    // re-check is 409 — either way the code names the conflict).
    before = h.snapshot('mara/HARD1');
    res = await h.svc.request('POST', '/v1/leaders/mara/objectives/mara/HARD1/update', {
      body: { title: 'stale write' }, token: WRITE,
      headers: { 'Idempotency-Key': 'wi-hard-version', 'If-Match': '999' },
    });
    assert.ok([409, 412].includes(res.status), JSON.stringify(res.body));
    assert.equal(res.body.code, 'version_conflict');
    assert.deepEqual(h.snapshot('mara/HARD1'), before, 'store unchanged after version_conflict');

    // Missing dependency edge.
    before = h.snapshot('mara/HARD1');
    h.assertRefused(
      await h.postObj('mara/HARD1', 'update', { depends_on: ['mara/GHOST'] }),
      'dependency_invalid', before, 'mara/HARD1', 'missing dependency');

    // Cyclic dependency edge.
    h.repo.upsertObjective(fullObjective('mara/HARD2', { depends_on: ['mara/HARD1'] }));
    const before2 = h.snapshot('mara/HARD2');
    h.assertRefused(
      await h.postObj('mara/HARD2', 'update', { depends_on: ['mara/HARD2'] }),
      'dependency_invalid', before2, 'mara/HARD2', 'cyclic dependency');
  });
});

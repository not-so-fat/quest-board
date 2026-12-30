// NOT-1657 focused scenarios (budget: 12) porting
// tests/test_quest_service_settle.py (ServeCase over serve mode,
// plus the fake-mode claim-release surface) against the Node settle
// handlers in runtime/src/settle.mjs. Run:
//   node --test runtime/test/settle.test.mjs
// Like the Python suite, this file imports only modules that exist
// at the issue base (harness, clock, repository) and drives the
// rules over HTTP, so at the base every scenario fails by assertion
// (501 not_implemented where 200/409/422 is expected), not by a
// missing-module error. The offline `result --check` half of the
// Python suite is already ported in runtime/test/cli.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startService } from '../src/harness.mjs';
import { PythonFloat } from '../src/python-json.mjs';
import { FixedClock } from '../src/clock.mjs';
import { MemoryRepository } from '../src/repository.mjs';
import { SqliteRepository } from '../src/sqlite_repository.mjs';

const NOW = '2026-01-15T13:00:00-08:00';
const TODAY = '2026-01-15';
const WRITE = 'qs-settle-write';
const JINWRITE = 'qs-settle-jin-write';
const READ = 'qs-settle-read';
const SIGNALS = 'qs-settle-signals';
const RUNTOK = 'qs-settle-run-1';
const MARA_SESS = 'claude:session-mara-1';
const JIN_SESS = 'codex:session-jin-1';

function objective(oid = 'mara/O1', over = {}) {
  const leader = oid.split('/')[0];
  const sess = leader === 'mara' ? MARA_SESS : JIN_SESS;
  return {
    id: oid, leader, title: `Title for ${oid}`, label: null,
    owner: `leader:${leader}`, session: sess, raised_in: sess,
    status: 'active', waiting_on: 'run', check_by: '2026-03-01',
    goal_id: `${leader}/G1`, quest: `${leader}/G1/Q1`,
    no_goal_reason: null, parent: null, depends_on: [], keys: [],
    skip: false, action_class: 'internal', done_tier: null, done_check: null,
    client: null, wake: false, handed_over: false, reported: false,
    ask: null, asked_at: null, proposal_ids: [], recommendations: null,
    dealer_issue: null, routine_id: null, routine_firing_id: null,
    version: 1, extra: {}, ...over,
  };
}

function quest(qid = 'mara/G1/Q1', over = {}) {
  return {
    id: qid, leader: qid.split('/')[0],
    goal_id: qid.split('/').slice(0, 2).join('/'),
    title: 'Quest title', summary: null, state: 'active',
    done_when: 'finish line is met', by: '2026-02-10', done: null,
    version: 1, extra: {}, ...over,
  };
}

function mkAttempt(aid = 'mara/O1/A1', run = 'run-1', over = {}) {
  return {
    id: aid, objective_id: aid.slice(0, aid.lastIndexOf('/')),
    leader: aid.split('/')[0], kind: 'automatic', state: 'pending',
    run, version: 1, created_at: '2026-01-15T12:00:00-08:00',
    updated_at: '2026-01-15T12:00:00-08:00', extra: {}, ...over,
  };
}

function agentResult(over = {}) {
  return {
    schema: 'agent-result/1', run: 'run-1', status: 'complete',
    summary: 'Did the work', ledger: 'mara/O1', outcome: 'done', ...over,
  };
}

function seedTokens(repo) {
  const tok = (id, secret, leader, scopes, session, run) => repo.putToken({
    id, leader, label: id, scopes, session, run, revoked: false,
    _secret: secret, created_at: null, version: 1,
  });
  tok('tok-write', WRITE, 'mara', ['write:mara', 'read:mara'], MARA_SESS, null);
  tok('tok-jin', JINWRITE, 'jin', ['write:jin', 'read:jin'], JIN_SESS, null);
  tok('tok-read', READ, 'mara', ['read:mara'], null, null);
  tok('tok-signals', SIGNALS, null, ['signals', 'read:mara'], null, null);
  tok('tok-run1', RUNTOK, null, ['result:run-1'], null, 'run-1');
}

async function setup(repo = new MemoryRepository(), mode = 'serve') {
  const svc = await startService({ mode, repo, clock: new FixedClock(NOW) });
  seedTokens(repo);
  repo.upsertGoal({ id: 'mara/G1', leader: 'mara', title: 'Goal', state: 'active', version: 1, extra: {} });
  repo.upsertGoal({ id: 'jin/G1', leader: 'jin', title: 'Goal', state: 'active', version: 1, extra: {} });
  repo.upsertQuest(quest());
  repo.upsertObjective(objective());
  repo.upsertAttempt(mkAttempt());
  let n = 0;
  const key = (stem = 'k') => `${stem}-${++n}`;
  const headersFor = (oid = 'mara/O1', stem = 'k') => ({
    'Idempotency-Key': key(stem),
    'If-Match': String(repo.getObjective(oid).version),
  });
  const postObj = (suffix, body, { oid = 'mara/O1', token = WRITE, stem = 'k', headers = null } = {}) => {
    const leader = oid.split('/')[0];
    return svc.request('POST', `/v1/leaders/${leader}/objectives/${oid}/${suffix}`, {
      body, token, headers: headers ?? headersFor(oid, stem),
    });
  };
  const storeResult = (result, run = null) => repo.putResult({
    run: run ?? result.run, leader: 'mara',
    result: structuredClone(result), received_at: '2026-01-15T12:30:00-08:00',
  });
  const evidence = (oid = 'mara/O1', kind = null) => repo
    .listObjectiveEvents(oid, kind)
    .map((e) => e.body).filter((b) => typeof b === 'string');
  const children = (parent = 'mara/O1') =>
    repo.listObjectives().filter((o) => o.parent === parent);
  const submit = (run, payload, token, idem = null) => svc.request(
    'POST', `/v1/runs/${run}/result`, {
      body: payload, token,
      headers: { 'Idempotency-Key': idem ?? key('res') },
    },
  );
  return { svc, repo, key, headersFor, postObj, storeResult, evidence, children, submit };
}

// Raises once on the parent-objective write when armed (Python
// FailOnceMixin): proves record's child creation + parent write +
// evidence + events roll back together, then a retry commits once.
class FailOnceMemory extends MemoryRepository {
  upsertObjective(record) {
    if (this.armed && record.id === this.targetId) {
      this.armed = false;
      throw new Error('injected failure after child creation');
    }
    return super.upsertObjective(record);
  }
}
class FailOnceSqlite extends SqliteRepository {
  upsertObjective(record) {
    if (this.armed && record.id === this.targetId) {
      this.armed = false;
      throw new Error('injected failure after child creation');
    }
    return super.upsertObjective(record);
  }
}

test('1 run-end settles a terminal run, releases its claim, replays once; lost names the node', async () => {
  const h = await setup();
  try {
    h.repo.upsertClaim({
      key: 'key-1', leader: 'mara', objective_id: 'mara/O1',
      attempt_id: 'mara/O1/A1', run: 'run-1', version: 1,
    });
    const st = await h.postObj('run-end', { run: 'run-1', state: 'complete' });
    assert.equal(st.status, 200, JSON.stringify(st.body));
    assert.equal(st.body.status, 'review');
    assert.equal(st.body.waiting_on, 'none');
    assert.equal(h.repo.getAttempt('mara/O1/A1').state, 'complete');
    // run-end is consumed by the work view: last_run_end extra + run signal.
    assert.equal(h.repo.getObjective('mara/O1').extra.last_run_end.run, 'run-1');
    assert.equal(h.repo.getSignal('run', 'run-1').body.state, 'complete');
    const lines = h.evidence().filter((l) => l.includes('run-end run-1:'));
    assert.deepEqual(lines, ['2026-01-15 13:00 PT run-end run-1: complete']);
    assert.equal(h.repo.getClaim('key-1'), null, 'run-end releases the run claim');
    assert.ok(h.repo.listEvents(0).some((e) => e.type === 'objective.run_end'));
    // Replay five times: exactly once (Python TestExactlyOnce).
    for (let i = 0; i < 5; i += 1) {
      const again = await h.postObj('run-end', { run: 'run-1', state: 'complete' });
      assert.equal(again.status, 200, JSON.stringify(again.body));
    }
    assert.equal(h.evidence().filter((l) => l.includes('run-end run-1:')).length, 1);
    assert.equal(h.repo.listEvents(0).filter((e) => e.type === 'objective.run_end').length, 1);
    // A lost run names its node; the attempt maps lost -> complete.
    const h2 = await setup();
    try {
      const lost = await h2.postObj('run-end', { run: 'run-1', state: 'lost', node: 'node-a' });
      assert.equal(lost.status, 200, JSON.stringify(lost.body));
      assert.equal(lost.body.status, 'review');
      assert.equal(h2.repo.getAttempt('mara/O1/A1').state, 'complete');
      const lostLines = h2.evidence().filter((l) => l.includes('run-end run-1:'));
      assert.equal(lostLines.length, 1);
      assert.match(lostLines[0], /lost/);
      assert.match(lostLines[0], /node-a/);
    } finally { await h2.svc.close(); }
    // Fake mode shares the settle rules (Python FakeHandlers delegate):
    // run-end and a closing record each release the run's claims.
    const fake = await setup(new MemoryRepository(), 'fake');
    try {
      fake.repo.upsertObjective(objective('jin/O1'));
      fake.repo.upsertClaim({
        key: 'shared-key', leader: 'mara', objective_id: 'mara/O1',
        attempt_id: 'mara/O1/A1', run: 'run-1', version: 1,
      });
      const fe = await fake.postObj('run-end', { run: 'run-1', state: 'complete' });
      assert.equal(fe.status, 200, JSON.stringify(fe.body));
      assert.equal(fake.repo.getClaim('shared-key'), null, 'fake run-end releases');
      fake.repo.upsertClaim({
        key: 'shared-key-2', leader: 'mara', objective_id: 'mara/O1',
        attempt_id: 'mara/O1/A1', run: 'run-1', version: 1,
      });
      fake.storeResult(agentResult());
      const fr = await fake.postObj('record', { source: 'run-1' });
      assert.equal(fr.status, 200, JSON.stringify(fr.body));
      assert.equal(fake.repo.getClaim('shared-key-2'), null, 'closing record releases');
    } finally { await fake.svc.close(); }
  } finally { await h.svc.close(); }
});

test('2 run-end refusals: wrong run scope is 404, non-terminal state is 422, nothing changes', async () => {
  const h = await setup();
  try {
    const wrong = await h.postObj('run-end', { run: 'run-zzz', state: 'complete' });
    assert.equal(wrong.status, 404, JSON.stringify(wrong.body));
    assert.equal(wrong.body.code, 'not_found');
    assert.equal(wrong.body.field, 'run');
    const pending = await h.postObj('run-end', { run: 'run-1', state: 'pending' });
    assert.equal(pending.status, 422, JSON.stringify(pending.body));
    assert.equal(pending.body.code, 'validation_failed');
    assert.equal(pending.body.field, 'state');
    const obj = h.repo.getObjective('mara/O1');
    assert.equal(obj.status, 'active');
    assert.equal(obj.version, 1);
    assert.deepEqual(h.evidence(), []);
    assert.equal(h.repo.getAttempt('mara/O1/A1').state, 'pending');
    assert.equal(h.repo.getSignal('run', 'run-1'), null);
  } finally { await h.svc.close(); }
});

test('3 submitResult: run token submits and replaces its own; wrong run is 403, signals allowed', async () => {
  const h = await setup();
  try {
    let res = await h.submit('run-1', agentResult({ summary: 'first' }), RUNTOK);
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.result.summary, 'first');
    res = await h.submit('run-1', agentResult({ summary: 'second' }), RUNTOK);
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.ok(h.repo.listEvents(0).some((e) => e.type === 'run.result'));
    const got = await h.svc.request('GET', '/v1/runs/run-1/result', { token: READ });
    assert.equal(got.status, 200, JSON.stringify(got.body));
    assert.equal(got.body.result.summary, 'second');
    const wrongRun = await h.submit('run-2', agentResult({ run: 'run-2' }), RUNTOK);
    assert.equal(wrongRun.status, 403, JSON.stringify(wrongRun.body));
    assert.equal(h.repo.getResult('run-2'), null);
    const signals = await h.submit('run-2', agentResult({ run: 'run-2' }), SIGNALS);
    assert.equal(signals.status, 201, JSON.stringify(signals.body));
    // Path/body run mismatch is a handler refusal naming /run.
    const mismatched = await h.submit('run-1', agentResult({ run: 'run-9' }), SIGNALS);
    assert.equal(mismatched.status, 422, JSON.stringify(mismatched.body));
    assert.equal(mismatched.body.code, 'result_invalid');
    assert.equal(mismatched.body.field, '/run');
    // A missing stored result reads as result_missing.
    const missing = await h.svc.request('GET', '/v1/runs/run-none/result', { token: READ });
    assert.equal(missing.status, 404);
    assert.equal(missing.body.code, 'result_missing');
  } finally { await h.svc.close(); }
});

test('4 invalid agent-result/1 evidence: malformed entries and ledger mismatch store nothing; verdict locks', async () => {
  const h = await setup();
  try {
    const malformed = agentResult({
      verified: [{ claim: 'x', failed_first: 'red build', passes_now: 'green build' }],
    });
    const bad = await h.submit('run-1', malformed, RUNTOK);
    assert.equal(bad.status, 422, JSON.stringify(bad.body));
    assert.match(JSON.stringify(bad.body), /\/verified\/0\/claim/);
    assert.equal(h.repo.getResult('run-1'), null, 'malformed result stores nothing');
    const wrongSchema = await h.submit('run-1', agentResult({ schema: 'agent-result/9' }), RUNTOK);
    assert.equal(wrongSchema.status, 422, JSON.stringify(wrongSchema.body));
    assert.match(JSON.stringify(wrongSchema.body), /\/schema/);
    assert.equal(h.repo.getResult('run-1'), null);
    const wrongLedger = await h.submit('run-1', agentResult({ ledger: 'mara/O2' }), RUNTOK);
    assert.equal(wrongLedger.status, 422, JSON.stringify(wrongLedger.body));
    assert.equal(wrongLedger.body.code, 'result_invalid');
    assert.equal(wrongLedger.body.field, '/ledger');
    assert.equal(h.repo.getResult('run-1'), null);
    // Valid submit, leader verdict records it, then the result locks.
    const ok = await h.submit('run-1', agentResult(), RUNTOK);
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    const verdict = await h.postObj('record', { source: 'run-1', status: 'review' });
    assert.equal(verdict.status, 200, JSON.stringify(verdict.body));
    const locked = await h.submit('run-1', agentResult({ summary: 'too late' }), SIGNALS);
    assert.equal(locked.status, 409, JSON.stringify(locked.body));
    assert.equal(locked.body.code, 'result_locked');
    assert.equal(h.repo.getResult('run-1').result.summary, 'Did the work');
  } finally { await h.svc.close(); }
});

test('5 record: latest run required, outcome maps to status, explicit status wins, dealer source line', async () => {
  const h = await setup();
  try {
    h.repo.upsertAttempt(mkAttempt('mara/O1/A2', 'run-2'));
    h.storeResult(agentResult({ run: 'run-1' }));
    const stale = await h.postObj('record', { source: 'run-1' });
    assert.equal(stale.status, 409, JSON.stringify(stale.body));
    assert.equal(stale.body.code, 'not_latest_run');
    assert.deepEqual(h.evidence(), []);
    h.storeResult(agentResult({ run: 'run-2' }));
    const latest = await h.postObj('record', { source: 'run-2' });
    assert.equal(latest.status, 200, JSON.stringify(latest.body));
    assert.equal(latest.body.status, 'done');
    assert.equal(latest.body.recorded_source, 'run-2');
    // Outcome -> status mapping for every outcome value.
    const cases = [['done', 'done'], ['partial', 'review'], ['blocked', 'review'], ['failed', 'review']];
    for (let i = 0; i < cases.length; i += 1) {
      const [outcome, want] = cases[i];
      const oid = `mara/O${10 + i}`;
      h.repo.upsertObjective(objective(oid));
      h.repo.upsertAttempt(mkAttempt(`${oid}/A1`, `run-o${i}`));
      h.storeResult(agentResult({
        run: `run-o${i}`, ledger: oid, outcome,
        status: outcome === 'done' ? 'complete' : 'failed',
      }));
      const res = await h.postObj('record', { source: `run-o${i}` }, { oid });
      assert.equal(res.status, 200, `${outcome}: ${JSON.stringify(res.body)}`);
      assert.equal(res.body.status, want, outcome);
      assert.equal(res.body.waiting_on, 'none', `${outcome} record settles the wait`);
      assert.deepEqual(res.body.children, []);
    }
    // Explicit status/waiting win over the stored outcome.
    h.storeResult(agentResult({ run: 'run-1', outcome: 'partial', status: 'failed' }));
    // run-1 is no longer latest for O1 (run-2 attempt exists), so use a fresh objective.
    h.repo.upsertObjective(objective('mara/O20'));
    h.repo.upsertAttempt(mkAttempt('mara/O20/A1', 'run-20'));
    h.storeResult(agentResult({ run: 'run-20', ledger: 'mara/O20', outcome: 'partial', status: 'failed' }));
    const explicit = await h.postObj('record', {
      source: 'run-20', status: 'waiting', waiting_on: 'other',
    }, { oid: 'mara/O20' });
    assert.equal(explicit.status, 200, JSON.stringify(explicit.body));
    assert.equal(explicit.body.status, 'waiting');
    assert.equal(explicit.body.waiting_on, 'other');
    // A non-run (dealer-shaped) source records with the automated line.
    const dealer = await h.postObj('record', { source: 'NOT-9999', status: 'review' });
    assert.equal(dealer.status, 200, JSON.stringify(dealer.body));
    const lines = h.evidence().filter((l) => l.includes('automated NOT-9999:'));
    assert.deepEqual(lines, ['2026-01-15 13:00 PT automated NOT-9999: recorded review']);
  } finally { await h.svc.close(); }
});

test('6 record refusals and waits: done needs a stored result, owner ask stamps waiting/reported', async () => {
  const h = await setup();
  try {
    const doneNoResult = await h.postObj('record', { source: 'run-1', status: 'done' });
    assert.equal(doneNoResult.status, 422, JSON.stringify(doneNoResult.body));
    assert.equal(doneNoResult.body.code, 'result_missing');
    assert.equal(h.repo.getObjective('mara/O1').status, 'active');
    assert.deepEqual(h.evidence(), []);
    const reviewOk = await h.postObj('record', { source: 'run-1', status: 'review' });
    assert.equal(reviewOk.status, 200, JSON.stringify(reviewOk.body));
    assert.equal(reviewOk.body.status, 'review');
    // Owner ask: waiting_on owner, ask stored, reported stamps true.
    const h2 = await setup();
    try {
      h2.storeResult(agentResult({ outcome: 'blocked', status: 'failed' }));
      const asked = await h2.postObj('record', { source: 'run-1', ask: 'Which colour wins?' });
      assert.equal(asked.status, 200, JSON.stringify(asked.body));
      assert.equal(asked.body.waiting_on, 'owner');
      assert.equal(asked.body.ask, 'Which colour wins?');
      assert.equal(asked.body.reported, true);
      assert.ok(asked.body.asked_at);
    } finally { await h2.svc.close(); }
    // waiting_on owner without an ask is refused and creates nothing.
    const h3 = await setup();
    try {
      const refused = await h3.postObj('record', {
        source: 'run-1', status: 'waiting', waiting_on: 'owner',
      });
      assert.equal(refused.status, 422, JSON.stringify(refused.body));
      assert.equal(refused.body.code, 'ask_required');
      assert.equal(h3.repo.getObjective('mara/O1').status, 'active');
      assert.deepEqual(h3.evidence(), []);
      assert.deepEqual(h3.children(), []);
    } finally { await h3.svc.close(); }
  } finally { await h.svc.close(); }
});

test('7 record entry validation: valid entries pass with unverified returned; malformed entries refuse by field', async () => {
  const h = await setup();
  try {
    const recordWith = async (oid, run, over) => {
      h.repo.upsertObjective(objective(oid));
      h.repo.upsertAttempt(mkAttempt(`${oid}/A1`, run));
      h.storeResult(agentResult({ run, ledger: oid, ...over }));
      return h.postObj('record', { source: run }, { oid });
    };
    const good = await recordWith('mara/O30', 'run-30', {
      verified: [{ claim: 'tests pass', failed_first: 'red build first', passes_now: 'green build now' }],
      unverified: [{ claim: 'visual check', because: 'no browser here' }],
      excluded: [{ scope: 'old fixtures', because: 'superseded' }],
    });
    assert.equal(good.status, 200, JSON.stringify(good.body));
    assert.equal(good.body.status, 'done');
    assert.equal(good.body.unverified.length, 1);
    assert.equal(good.body.unverified[0].claim, 'visual check');
    const malformed = [
      ['mara/O31', 'run-31', { verified: [{ claim: 'tests pass', failed_first: 're', passes_now: 'green' }] }, 'failed_first'],
      ['mara/O32', 'run-32', { unverified: [{ claim: 'visual check', because: 'no' }] }, 'because'],
      ['mara/O33', 'run-33', { excluded: [{ scope: 'x', because: 'superseded' }] }, 'scope'],
    ];
    for (const [oid, run, over, field] of malformed) {
      const res = await recordWith(oid, run, over);
      assert.equal(res.status, 422, `${oid}: ${JSON.stringify(res.body)}`);
      assert.equal(res.body.code, 'result_invalid');
      assert.match(`${res.body.field} ${res.body.message}`, new RegExp(field));
      assert.equal(h.repo.getObjective(oid).status, 'active', oid);
      assert.deepEqual(h.evidence(oid), [], oid);
    }
    // A stored result whose ledger names another objective refuses at record.
    const ledger = await recordWith('mara/O34', 'run-34', { ledger: 'mara/O2' });
    assert.equal(ledger.status, 422, JSON.stringify(ledger.body));
    assert.equal(ledger.body.field, '/ledger');
    assert.deepEqual(h.evidence('mara/O34'), []);
  } finally { await h.svc.close(); }
});

test('8 leftovers/scratch children, replay, injected-failure rollback then one-commit retry (memory + sqlite)', async () => {
  const h = await setup();
  try {
    h.storeResult(agentResult({
      leftovers: [
        { title: 'Fix the paint' },
        { title: 'Second leftover', id: 'mara/O1-second' },
        { title: 'Linked one', link: 'mara/O9' },
      ],
    }));
    const res = await h.postObj('record', { source: 'run-1' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.created_children.sort(), ['mara/O1-fix-the-paint', 'mara/O1-second']);
    const kids = Object.fromEntries(h.children().map((c) => [c.id, c]));
    assert.deepEqual(Object.keys(kids).sort(), ['mara/O1-fix-the-paint', 'mara/O1-second']);
    const kid = kids['mara/O1-fix-the-paint'];
    assert.equal(kid.parent, 'mara/O1');
    assert.equal(kid.goal_id, 'mara/G1');
    assert.equal(kid.quest, 'mara/G1/Q1');
    assert.equal(kid.session, MARA_SESS);
    assert.equal(kid.status, 'active');
    const replay = await h.postObj('record', { source: 'run-1' });
    assert.equal(replay.status, 200, JSON.stringify(replay.body));
    assert.deepEqual(replay.body.created_children, []);
    assert.equal(h.children().length, 2, 'replay creates no duplicates');
    // A leftover without a title refuses the whole record and creates nothing.
    const h2 = await setup();
    try {
      h2.storeResult(agentResult({ leftovers: [{ title: 'Fine leftover' }, { nope: 1 }] }));
      const refused = await h2.postObj('record', { source: 'run-1' });
      assert.equal(refused.status, 422, JSON.stringify(refused.body));
      assert.match(refused.body.field ?? '', /title/);
      assert.deepEqual(h2.children(), []);
      assert.deepEqual(h2.evidence(), []);
      assert.equal(h2.repo.getObjective('mara/O1').status, 'active');
    } finally { await h2.svc.close(); }
    // Scratch flagged at run-end becomes cleanup children at record,
    // minus paths the result kept; the title says "leftover" (R48).
    const h3 = await setup();
    try {
      const end = await h3.postObj('run-end', {
        run: 'run-1', state: 'complete', scratch_flagged: ['tmp/a.txt', 'tmp/keep.txt'],
      });
      assert.equal(end.status, 200, JSON.stringify(end.body));
      assert.deepEqual(h3.children(), [], 'no cleanup child before record');
      h3.storeResult(agentResult({ outcome: 'partial', status: 'failed', kept: ['tmp/keep.txt'] }));
      const rec = await h3.postObj('record', { source: 'run-1' });
      assert.equal(rec.status, 200, JSON.stringify(rec.body));
      assert.equal(h3.children().length, 1);
      assert.match(h3.children()[0].id, /cleanup/);
      assert.equal(h3.children()[0].title, 'Clean up scratch leftover tmp/a.txt');
      // All kept: no child. (Fresh objective so pending scratch is its own.)
      h3.repo.upsertObjective(objective('mara/O40'));
      h3.repo.upsertAttempt(mkAttempt('mara/O40/A1', 'run-40'));
      h3.storeResult(agentResult({
        run: 'run-40', ledger: 'mara/O40', outcome: 'partial', status: 'failed', kept: ['tmp/a.txt'],
      }));
      const end2 = await h3.postObj('run-end', {
        run: 'run-1', state: 'complete', scratch_flagged: ['tmp/a.txt'],
      }, { oid: 'mara/O40' });
      // run-1 is not linked to O40: refused; flag via record body instead.
      assert.equal(end2.status, 404, JSON.stringify(end2.body));
      const rec2 = await h3.postObj('record', {
        source: 'run-40', scratch_flagged: ['tmp/a.txt'],
      }, { oid: 'mara/O40' });
      assert.equal(rec2.status, 200, JSON.stringify(rec2.body));
      assert.deepEqual(h3.children('mara/O40'), []);
    } finally { await h3.svc.close(); }
    // Atomicity: failure on the parent write rolls back child creation,
    // evidence, events and revision; the retry commits exactly once.
    for (const makeRepo of [
      () => new FailOnceMemory(),
      () => new FailOnceSqlite(':memory:'),
    ]) {
      const repo = makeRepo();
      const ha = await setup(repo);
      try {
        repo.upsertObjective(objective('mara/O1', { done_tier: 'file' }));
        repo.upsertAttempt(mkAttempt());
        ha.storeResult(agentResult({ leftovers: [{ title: 'Leftover one' }] }));
        repo.upsertClaim({
          key: 'key-1', leader: 'mara', objective_id: 'mara/O1',
          attempt_id: 'mara/O1/A1', run: 'run-1', version: 1,
        });
        const beforeVersion = repo.getObjective('mara/O1').version;
        const beforeEvents = repo.listEvents(0);
        const beforeRevision = repo.revision;
        repo.armed = true;
        repo.targetId = 'mara/O1';
        const failed = await ha.postObj('record', {
          source: 'run-1', probes: [{ file_exists: true }],
        });
        assert.equal(failed.status, 503, JSON.stringify(failed.body));
        assert.deepEqual(ha.children(), [], 'child creation rolled back');
        assert.deepEqual(ha.evidence(), [], 'no evidence leaked');
        const objAfter = repo.getObjective('mara/O1');
        assert.equal(objAfter.status, 'active');
        assert.equal(objAfter.version, beforeVersion);
        assert.equal(repo.revision, beforeRevision);
        assert.deepEqual(repo.listEvents(0), beforeEvents);
        assert.ok(repo.getClaim('key-1'), 'claim survives the rolled-back record');
        const retry = await ha.postObj('record', {
          source: 'run-1', probes: [{ file_exists: true }],
        });
        assert.equal(retry.status, 200, JSON.stringify(retry.body));
        assert.equal(retry.body.done_check_grade.state, 'pass');
        assert.equal(ha.children().length, 1, 'retry creates the child once');
        assert.equal(
          ha.evidence().filter((l) => l.includes('automated run-1:')).length, 1,
        );
        assert.equal(
          ha.evidence().filter((l) => l.startsWith('done check ')).length, 1,
        );
        assert.equal(repo.getClaim('key-1'), null, 'committed record releases the claim');
        const newEvents = repo.listEvents(0).slice(beforeEvents.length);
        assert.ok(newEvents.some((e) => e.type === 'objective.recorded'));
        assert.ok(newEvents.some((e) => e.type === 'objective.evidence'));
      } finally {
        await ha.svc.close();
        repo.close?.();
      }
    }
    // Twenty concurrent records (retrying on 412) commit exactly once.
    const hc = await setup();
    try {
      hc.repo.upsertObjective(objective('mara/O1', { done_tier: 'file' }));
      hc.repo.upsertAttempt(mkAttempt());
      hc.storeResult(agentResult({ leftovers: [{ title: 'Leftover one' }] }));
      const worker = async (i) => {
        for (let tries = 0; tries < 50; tries += 1) {
          const ver = hc.repo.getObjective('mara/O1').version;
          const res = await hc.svc.request(
            'POST', '/v1/leaders/mara/objectives/mara/O1/record', {
              body: { source: 'run-1', probes: [{ file_exists: true }] },
              token: WRITE,
              headers: { 'Idempotency-Key': `conc-${i}-${tries}`, 'If-Match': String(ver) },
            },
          );
          if (res.status === 412) continue; // eslint-disable-line no-continue
          return res.status;
        }
        return 412;
      };
      const outcomes = await Promise.all(
        Array.from({ length: 20 }, (_, i) => worker(i)),
      );
      assert.deepEqual(outcomes.slice().sort(), Array(20).fill(200), JSON.stringify(outcomes));
      assert.equal(hc.evidence().filter((l) => l.includes('automated run-1:')).length, 1);
      assert.equal(hc.evidence().filter((l) => l.startsWith('done check ')).length, 1);
      assert.equal(hc.children().length, 1);
    } finally { await hc.svc.close(); }
  } finally { await h.svc.close(); }
});

test('9 grading: file/url/verified/owner/merged tiers and missing tier grade without refusing', async () => {
  const h = await setup();
  try {
    const doneRecord = async (oid, { tier = null, check = null, resultOver = {}, probes = null, seed = null } = {}) => {
      const over = {};
      if (tier !== null) over.done_tier = tier;
      if (check !== null) over.done_check = check;
      h.repo.upsertObjective(objective(oid, over));
      const run = `run-${oid.split('/')[1].toLowerCase()}`;
      h.repo.upsertAttempt(mkAttempt(`${oid}/A1`, run));
      h.storeResult(agentResult({ run, ledger: oid, ...resultOver }));
      if (seed) seed(oid);
      const body = { source: run };
      if (probes !== null) body.probes = probes;
      return h.postObj('record', body, { oid });
    };
    const gradeOf = async (oid, args) => {
      const res = await doneRecord(oid, args);
      assert.equal(res.status, 200, `${oid}: ${JSON.stringify(res.body)}`);
      assert.equal(res.body.status, 'done', `${oid} non-pass grade never refuses`);
      return res.body.done_check_grade;
    };
    // file tier
    assert.equal((await gradeOf('mara/O21', { tier: 'file', probes: [{ file_exists: true }] })).state, 'pass');
    assert.equal((await gradeOf('mara/O22', { tier: 'file', probes: [{ file_exists: false }] })).state, 'unmet');
    const ungraded = await gradeOf('mara/O23', { tier: 'file' });
    assert.equal(ungraded.state, 'ungraded');
    const gradeLines = h.evidence('mara/O23').filter((l) => l.startsWith('done check '));
    assert.equal(gradeLines.length, 1);
    assert.match(gradeLines[0], /ungraded \(file\):/);
    // url tier
    assert.equal((await gradeOf('mara/O24', { tier: 'url', probes: [{ url_status: 200 }] })).state, 'pass');
    const floatGrade = await gradeOf('mara/O39', { tier: 'url', probes: [{ url_status: new PythonFloat(200) }] });
    assert.equal(floatGrade.state, 'invalid');
    assert.equal(floatGrade.detail, 'unusable url_status probe value 200.0');
    assert.equal((await gradeOf('mara/O25', { tier: 'url', probes: [{ url_status: 404 }] })).state, 'unmet');
    assert.equal((await gradeOf('mara/O26', { tier: 'url' })).state, 'ungraded');
    assert.equal((await gradeOf('mara/O27', { tier: 'url', probes: [{ url_status: 'banana' }] })).state, 'invalid');
    // verified tier
    const goodVerified = {
      verified: [{ claim: 'tests pass', failed_first: 'red build', passes_now: 'green build' }],
    };
    assert.equal((await gradeOf('mara/O28', { tier: 'verified', resultOver: goodVerified })).state, 'pass');
    assert.equal((await gradeOf('mara/O29', { tier: 'verified' })).state, 'unmet');
    // owner tier reads the newest answer
    const seedAnswer = (oid) => h.repo.putObjectiveEvent({
      id: `${oid}/E1`, objective_id: oid, leader: 'mara', kind: 'answer',
      body: 'Owner said ship it', at: '2026-01-15T12:00:00-08:00',
    });
    assert.equal((await gradeOf('mara/O30', { tier: 'owner', seed: seedAnswer })).state, 'pass');
    assert.equal((await gradeOf('mara/O31', { tier: 'owner' })).state, 'unmet');
    // merged tier reads merge evidence naming the check's ref
    const seedMerge = (oid) => h.repo.putObjectiveEvent({
      id: `${oid}/E1`, objective_id: oid, leader: 'mara', kind: 'evidence',
      body: 'NOT-1600 merged into main', at: '2026-01-15T12:00:00-08:00',
    });
    assert.equal((await gradeOf('mara/O32', {
      tier: 'merged', check: 'NOT-1600 merged', seed: seedMerge,
    })).state, 'pass');
    assert.equal((await gradeOf('mara/O33', {
      tier: 'merged', check: 'NOT-1601 merged',
    })).state, 'unmet');
    // no tier recorded grades missing
    assert.equal((await gradeOf('mara/O34', {})).state, 'missing');
    // exactly-once grading evidence across replayed records (file tier pass)
    const replayRes = await doneRecord('mara/O21', { tier: 'file', probes: [{ file_exists: true }] });
    assert.equal(replayRes.status, 200, JSON.stringify(replayRes.body));
    assert.equal(h.evidence('mara/O21').filter((l) => l.startsWith('done check ')).length, 1);
  } finally { await h.svc.close(); }
});

test('10 dealer-linked records: merge evidence gates done, result ignored, no grade line', async () => {
  const h = await setup();
  try {
    const dealerObj = (oid, issue = 'NOT-1600') => {
      h.repo.upsertObjective(objective(oid, { done_tier: 'verified', dealer_issue: issue }));
      h.repo.upsertAttempt(mkAttempt(`${oid}/A1`, 'run-dealer'));
      // Malformed result entries must be ignored for dealer-linked items.
      h.storeResult(agentResult({
        run: 'run-dealer', ledger: oid, verified: [{ claim: 'x' }],
      }));
    };
    dealerObj('mara/O40');
    const refused = await h.postObj('record', { source: 'run-dealer', status: 'done' }, { oid: 'mara/O40' });
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.equal(refused.body.code, 'merged_check_unresolvable');
    assert.deepEqual(h.evidence('mara/O40'), []);
    assert.equal(h.repo.getObjective('mara/O40').status, 'active');
    // Merge evidence in the objective's evidence admits done despite the bad result.
    h.repo.putObjectiveEvent({
      id: 'mara/O40/E1', objective_id: 'mara/O40', leader: 'mara', kind: 'evidence',
      body: 'NOT-1600 merged into main', at: '2026-01-15T12:00:00-08:00',
    });
    const allowed = await h.postObj('record', { source: 'run-dealer', status: 'done' }, { oid: 'mara/O40' });
    assert.equal(allowed.status, 200, JSON.stringify(allowed.body));
    assert.equal(allowed.body.status, 'done');
    assert.equal(allowed.body.done_check_grade.state, 'pass');
    assert.equal(allowed.body.done_check_grade.tier, 'verified');
    assert.match(allowed.body.done_check_grade.detail, /merge evidence alone/);
    // Dealer-linked records take no grading evidence line (parity R51).
    assert.deepEqual(
      h.evidence('mara/O40').filter((l) => l.startsWith('done check ')), [],
    );
    // A dealer-issue signal showing merged also counts.
    dealerObj('mara/O41');
    h.repo.putSignal({
      kind: 'dealer-issue', key: 'NOT-1600', leader: 'mara',
      body: { state: 'merged' }, observed_at: '2026-01-15T12:00:00-08:00', version: 1,
    });
    const viaSignal = await h.postObj('record', { source: 'run-dealer', status: 'done' }, { oid: 'mara/O41' });
    assert.equal(viaSignal.status, 200, JSON.stringify(viaSignal.body));
    assert.equal(viaSignal.body.done_check_grade.state, 'pass');
    // Like settle.py, a summary alone admits done, but grading reads stored evidence only.
    dealerObj('mara/O42', 'NOT-1601');
    const viaSummary = await h.postObj('record', {
      source: 'run-dealer', status: 'done', summary: 'Dealer NOT-1601 merged to main',
    }, { oid: 'mara/O42' });
    assert.equal(viaSummary.status, 200, JSON.stringify(viaSummary.body));
    assert.equal(viaSummary.body.status, 'done');
    assert.equal(viaSummary.body.done_check_grade.state, 'unmet');
  } finally { await h.svc.close(); }
});

test('11 update override: merged-tier check named-link rule; canceled closes without grading and releases claims', async () => {
  const h = await setup();
  try {
    h.repo.upsertObjective(objective('mara/O35', {
      done_tier: 'merged', done_check: 'work is merged now',
    }));
    const vague = await h.postObj('update', { title: 'Still vague' }, { oid: 'mara/O35' });
    assert.equal(vague.status, 422, JSON.stringify(vague.body));
    assert.equal(vague.body.code, 'merged_check_unresolvable');
    const named = await h.postObj('update', { done_check: 'NOT-1600 merged' }, { oid: 'mara/O35' });
    assert.equal(named.status, 200, JSON.stringify(named.body));
    assert.equal(named.body.done_check, 'NOT-1600 merged');
    // Canceled closes without a grade or grade evidence, and releases run claims.
    h.repo.upsertClaim({
      key: 'key-c1', leader: 'mara', objective_id: 'mara/O1',
      attempt_id: 'mara/O1/A1', run: 'run-1', version: 1,
    });
    h.storeResult(agentResult());
    const canceled = await h.postObj('record', { source: 'run-1', status: 'canceled' });
    assert.equal(canceled.status, 200, JSON.stringify(canceled.body));
    assert.equal(canceled.body.status, 'canceled');
    assert.equal('done_check_grade' in canceled.body, false);
    assert.deepEqual(h.evidence().filter((l) => l.startsWith('done check')), []);
    assert.equal(h.repo.getClaim('key-c1'), null, 'closing record releases run claims');
  } finally { await h.svc.close(); }
});

test('12 quest close: open/no-done_when refusals, stored evidence keeps by, quest_close rows', async () => {
  const h = await setup();
  try {
    const close = async (qid, body) => {
      const q = h.repo.getQuest(qid);
      return h.svc.request('POST', `/v1/leaders/mara/quests/${qid}/close`, {
        body, token: WRITE,
        headers: { 'Idempotency-Key': h.key('qc'), 'If-Match': String(q.version) },
      });
    };
    const openRefused = await close('mara/G1/Q1', { evidence: 'all shipped' });
    assert.equal(openRefused.status, 409, JSON.stringify(openRefused.body));
    assert.equal(openRefused.body.code, 'open_objectives');
    h.repo.upsertQuest(quest('mara/G1/Q2', { done_when: null }));
    const noLine = await close('mara/G1/Q2', { evidence: 'all shipped' });
    assert.equal(noLine.status, 422, JSON.stringify(noLine.body));
    assert.equal(noLine.body.code, 'done_when_missing');
    // No evidence statement at all is refused before the open check matters.
    h.repo.upsertQuest(quest('mara/G1/Q9'));
    h.repo.upsertObjective(objective('mara/O90', { quest: 'mara/G1/Q9', status: 'done' }));
    const noEvidence = await close('mara/G1/Q9', {});
    assert.equal(noEvidence.status, 422, JSON.stringify(noEvidence.body));
    assert.equal(noEvidence.body.field, 'evidence');
    // quest_close rows over GET /work (serve work view): no_open with
    // done_when, stale-only, verification-only; fresh and done excluded.
    h.repo.upsertObjective(objective('mara/O1', { status: 'done' }));
    h.repo.upsertObjective(objective('mara/O51', { status: 'done' }));
    h.repo.upsertQuest(quest('mara/G1/Q3'));
    h.repo.upsertObjective(objective('mara/O52', {
      quest: 'mara/G1/Q3', check_by: '2026-01-01',
      updated_at: '2026-01-05T12:00:00-08:00',
    }));
    h.repo.upsertQuest(quest('mara/G1/Q4'));
    h.repo.upsertObjective(objective('mara/O53', {
      quest: 'mara/G1/Q4', status: 'review', check_by: '2026-03-01',
    }));
    h.repo.upsertQuest(quest('mara/G1/Q5'));
    h.repo.upsertObjective(objective('mara/O54', { quest: 'mara/G1/Q5', check_by: '2026-03-01' }));
    h.repo.upsertQuest(quest('mara/G1/Q6', { state: 'done' }));
    const work = await h.svc.request('GET', '/v1/leaders/mara/work', { token: READ });
    assert.equal(work.status, 200, JSON.stringify(work.body).slice(0, 400));
    const rows = Object.fromEntries(work.body.quest_close.map((r) => [r.quest_id, r]));
    assert.deepEqual(
      Object.keys(rows).sort(),
      ['mara/G1/Q1', 'mara/G1/Q2', 'mara/G1/Q3', 'mara/G1/Q4', 'mara/G1/Q9'],
    );
    assert.equal(rows['mara/G1/Q1'].reason, 'no_open');
    assert.equal(rows['mara/G1/Q2'].reason, 'no_open', 'empty quest is a no_open row');
    assert.equal(rows['mara/G1/Q2'].done_when, null);
    assert.equal(rows['mara/G1/Q1'].done_when, 'finish line is met');
    assert.equal(rows['mara/G1/Q3'].reason, 'stale');
    assert.equal(rows['mara/G1/Q4'].reason, 'verification');
    assert.equal(rows['mara/G1/Q9'].reason, 'no_open');
    // Successful closure stores evidence, keeps `by`, stamps done=today.
    const closed = await close('mara/G1/Q1', { evidence: 'finish line met by jig run' });
    assert.equal(closed.status, 200, JSON.stringify(closed.body));
    assert.equal(closed.body.state, 'done');
    assert.equal(closed.body.done, TODAY);
    assert.equal(closed.body.by, '2026-02-10');
    assert.equal(closed.body.evidence, 'finish line met by jig run');
    assert.equal(closed.body.extra.close_evidence, 'finish line met by jig run');
    assert.ok(h.repo.listEvents(0).some((e) => e.type === 'quest.closed'));
    // Closing again is an idempotent no-op returning the done quest.
    const again = await close('mara/G1/Q1', { evidence: 'finish line met by jig run' });
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(again.body.state, 'done');
    // The closed quest no longer appears in quest_close rows.
    const work2 = await h.svc.request('GET', '/v1/leaders/mara/work', { token: READ });
    assert.equal(work2.status, 200);
    assert.ok(!work2.body.quest_close.some((r) => r.quest_id === 'mara/G1/Q1'));
  } finally { await h.svc.close(); }
});

test('13 settlement children take the recording chat as lead (NOT-1734): leftover + scratch stamped once on replay, parent stays main', async () => {
  const h = await setup();
  try {
    const SIDE = 'orca:side';
    const MAIN = 'claude:main-1';
    // Main parent under mara/G1/Q1, a Quest carrying no lead at all.
    h.repo.upsertObjective(objective('mara/O1', {
      session: MAIN, raised_in: MAIN, lead: MAIN,
    }));
    h.repo.putSignal({
      kind: 'session', key: MAIN, leader: 'mara',
      body: { state: 'live', main: true }, observed_at: NOW, version: 1, extra: {},
    });
    h.repo.putSignal({
      kind: 'session', key: SIDE, leader: 'mara',
      body: { state: 'live' }, observed_at: NOW, version: 1, extra: {},
    });
    h.storeResult(agentResult({
      leftovers: [{ title: 'Side follow-up leftover' }],
    }));
    // Record the stored result twice as the side chat: the replay must
    // create nothing new and restamp nothing.
    for (let i = 0; i < 2; i += 1) {
      const res = await h.postObj('record', {
        source: 'run-1', session: SIDE, scratch_flagged: ['tmp/scratch.txt'],
      });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.children.length, 2, 'one leftover + one scratch child planned');
      assert.deepEqual(
        res.body.created_children.sort(),
        i === 0
          ? ['mara/O1-cleanup-tmp-scratch-txt', 'mara/O1-side-follow-up-leftover']
          : [],
        i === 0 ? 'first record creates both children' : 'replay creates nothing',
      );
    }
    const kids = h.children();
    assert.equal(kids.length, 2, 'each settlement child exists exactly once after replay');
    for (const kid of kids) {
      assert.equal(kid.session, SIDE, `${kid.id} session is the recording chat`);
      assert.equal(kid.raised_in, SIDE, `${kid.id} raised_in is the recording chat`);
      assert.equal(kid.lead, SIDE, `${kid.id} lead is the recording chat`);
      assert.equal(kid.parent, 'mara/O1');
    }
    assert.match(kids.find((k) => k.id.includes('cleanup')).title, /scratch leftover tmp\/scratch\.txt/);
    // The recorded parent is never restamped to the recording chat.
    const parent = h.repo.getObjective('mara/O1');
    assert.equal(parent.session, MAIN, 'parent stays main');
    assert.equal(parent.raised_in, MAIN, 'parent stays main');
    assert.equal(parent.lead, MAIN, 'parent lead stays main');
  } finally { await h.svc.close(); }
});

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
  const recordedEvents = (oid = 'mara/O1') => repo.listEvents(0)
    .filter((e) => e.type === 'objective.recorded' && e.entity_id === oid);
  const submit = (run, payload, token, idem = null) => svc.request(
    'POST', `/v1/runs/${run}/result`, {
      body: payload, token,
      headers: { 'Idempotency-Key': idem ?? key('res') },
    },
  );
  return { svc, repo, key, headersFor, postObj, storeResult, evidence, children, recordedEvents, submit };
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

test('2b run-end stores cost_usd and usage on the matching attempt (NOT-1887)', async () => {
  const h = await setup();
  try {
    const usage = {
      input_tokens: 1200, output_tokens: 300,
      cache_read_input_tokens: 40, cache_creation_input_tokens: 5,
    };
    const st = await h.postObj('run-end', { run: 'run-1', state: 'complete', cost_usd: 0.42, usage });
    assert.equal(st.status, 200, JSON.stringify(st.body));
    const att = h.repo.getAttempt('mara/O1/A1');
    assert.equal(att.cost_usd, 0.42);
    assert.deepEqual(att.usage, usage);
    assert.equal(att.state, 'complete');
    // A cost-only run-end (usage sent separately by some runtimes) and
    // an explicit null cost both settle: null reads unknown, never 0.
    h.repo.upsertAttempt(mkAttempt('mara/O1/A2', 'run-2'));
    const st2 = await h.postObj('run-end', { run: 'run-2', state: 'complete', cost_usd: null });
    assert.equal(st2.status, 200, JSON.stringify(st2.body));
    const att2 = h.repo.getAttempt('mara/O1/A2');
    assert.equal(att2.cost_usd, null);
    assert.ok(!('usage' in att2), 'absent usage stays absent (unknown)');
  } finally { await h.svc.close(); }
});

test('2c run-end replay and done objective: cost fields store once, nothing else changes (NOT-1887)', async () => {
  const h = await setup();
  try {
    // First settle carries no cost (older consumer); the replay from a
    // cost-aware consumer fills the attempt fields and nothing else.
    const first = await h.postObj('run-end', { run: 'run-1', state: 'complete' });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const beforeObj = structuredClone(h.repo.getObjective('mara/O1'));
    const beforeAtt = structuredClone(h.repo.getAttempt('mara/O1/A1'));
    const beforeEvents = h.repo.listEvents(0).length;
    const replay = await h.postObj('run-end', {
      run: 'run-1', state: 'complete', cost_usd: 0.42, usage: { input_tokens: 10, output_tokens: 2 },
    });
    assert.equal(replay.status, 200, JSON.stringify(replay.body));
    const att = h.repo.getAttempt('mara/O1/A1');
    assert.equal(att.cost_usd, 0.42);
    assert.deepEqual(att.usage, { input_tokens: 10, output_tokens: 2 });
    assert.equal(att.state, beforeAtt.state, 'replay does not re-settle the attempt');
    assert.equal(att.updated_at, beforeAtt.updated_at, 'replay touches only cost fields');
    assert.deepEqual(h.repo.getObjective('mara/O1'), beforeObj, 'replay changes no objective field');
    assert.equal(h.evidence().filter((l) => l.includes('run-end run-1:')).length, 1);
    assert.equal(h.repo.listEvents(0).length, beforeEvents, 'replay appends no event');
    // Stored once: a later replay with a different cost overwrites nothing.
    const again = await h.postObj('run-end', { run: 'run-1', state: 'complete', cost_usd: 9.99 });
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(h.repo.getAttempt('mara/O1/A1').cost_usd, 0.42);

    // The same on an already-done objective: fields store, objective is
    // untouched (no evidence, no version move, status stays done).
    h.repo.upsertObjective(objective('mara/O1', { status: 'done', version: beforeObj.version + 1 }));
    h.repo.upsertAttempt(mkAttempt('mara/O1/A2', 'run-2'));
    const doneBefore = structuredClone(h.repo.getObjective('mara/O1'));
    const doneAttBefore = structuredClone(h.repo.getAttempt('mara/O1/A2'));
    const done = await h.postObj('run-end', { run: 'run-2', state: 'complete', cost_usd: 1.5 });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    const doneAtt = h.repo.getAttempt('mara/O1/A2');
    assert.equal(doneAtt.cost_usd, 1.5);
    assert.equal(doneAtt.state, doneAttBefore.state);
    assert.equal(doneAtt.updated_at, doneAttBefore.updated_at);
    assert.deepEqual(h.repo.getObjective('mara/O1'), doneBefore);
    assert.equal(h.evidence().filter((l) => l.includes('run-end run-2:')).length, 0);
  } finally { await h.svc.close(); }
});

test('2d run-end cost/usage wrong types are refused with a named code and store nothing (NOT-1887)', async () => {
  const h = await setup();
  try {
    const cases = [
      [{ run: 'run-1', state: 'complete', cost_usd: '0.42' }, /cost_usd/],
      [{ run: 'run-1', state: 'complete', cost_usd: -1 }, /cost_usd/],
      [{ run: 'run-1', state: 'complete', cost_usd: true }, /cost_usd/],
      [{ run: 'run-1', state: 'complete', usage: { input_tokens: 'many' } }, /input_tokens/],
      [{ run: 'run-1', state: 'complete', usage: { output_tokens: 1.5 } }, /output_tokens/],
      [{ run: 'run-1', state: 'complete', usage: [1, 2] }, /usage/],
      [{ run: 'run-1', state: 'complete', usage: null }, /usage/],
    ];
    for (const [body, fieldRe] of cases) {
      const res = await h.postObj('run-end', body);
      assert.equal(res.status, 422, `${JSON.stringify(body)} -> ${JSON.stringify(res.body)}`);
      assert.equal(res.body.code, 'validation_failed');
      assert.match(String(res.body.field), fieldRe);
    }
    const att = h.repo.getAttempt('mara/O1/A1');
    assert.equal(att.state, 'pending', 'refused run-end settles nothing');
    assert.ok(!('cost_usd' in att) && !('usage' in att), 'refused run-end stores no cost fields');
    const obj = h.repo.getObjective('mara/O1');
    assert.equal(obj.status, 'active');
    assert.equal(obj.version, 1);
    assert.deepEqual(h.evidence(), []);
    assert.equal(h.repo.getSignal('run', 'run-1'), null);
  } finally { await h.svc.close(); }
});

test('2e fake-mode board projects run-end cost per objective and quest (NOT-1887)', async () => {
  const h = await setup(new MemoryRepository(), 'fake');
  try {
    const st = await h.postObj('run-end', {
      run: 'run-1', state: 'complete', cost_usd: 0.42, usage: { input_tokens: 10 },
    });
    assert.equal(st.status, 200, JSON.stringify(st.body));
    assert.equal(h.repo.getAttempt('mara/O1/A1').cost_usd, 0.42);
    const board = await h.svc.request('GET', '/v1/leaders/mara/board', { token: READ });
    assert.equal(board.status, 200, JSON.stringify(board.body));
    const goal = board.body.goals.find((g) => g.id === 'mara/G1');
    assert.ok(goal, 'fake board carries the goal');
    assert.deepEqual(
      goal.objectives.find((o) => o.id === 'mara/O1')?.cost,
      { usd: 0.42, known_runs: 1, unknown_runs: 0 },
    );
    assert.deepEqual(
      goal.quests.find((q) => q.id === 'mara/G1/Q1')?.cost,
      { usd: 0.42, known_runs: 1, unknown_runs: 0 },
    );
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
    // Fresh objective: mara/O1 is already done above, and settlement
    // never moves a closed objective (NOT-1930, test 26).
    h.repo.upsertObjective(objective('mara/O50'));
    const dealer = await h.postObj('record', { source: 'NOT-9999', status: 'review' }, { oid: 'mara/O50' });
    assert.equal(dealer.status, 200, JSON.stringify(dealer.body));
    const lines = h.evidence('mara/O50').filter((l) => l.includes('automated NOT-9999:'));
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
    // waiting_on owner without an ask records as-is with a named
    // ask_required warning (NOT-1927) instead of refusing.
    const h3 = await setup();
    try {
      const warned = await h3.postObj('record', {
        source: 'run-1', status: 'waiting', waiting_on: 'owner',
      });
      assert.equal(warned.status, 200, JSON.stringify(warned.body));
      assert.equal(warned.body.status, 'waiting');
      assert.ok((warned.body.warnings ?? []).some((w) => w.startsWith('ask_required:')),
        `warnings name ask_required: ${JSON.stringify(warned.body.warnings)}`);
      assert.ok(String(warned.body.warning ?? '').includes('ask_required:'),
        `warning string names ask_required: ${warned.body.warning}`);
      assert.equal(h3.repo.getObjective('mara/O1').waiting_on, 'owner');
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

test('8 leftovers/scratch retained without creating children (NOT-1917), replay, injected-failure rollback then one-commit retry (memory + sqlite)', async () => {
  const h = await setup();
  try {
    h.storeResult(agentResult({
      leftovers: [
        { title: 'Fix the paint' },
        { title: 'Second leftover', id: 'mara/O1-second' },
        { title: 'Linked one', link: 'mara/O9' },
      ],
    }));
    const countBefore = h.repo.listObjectives().length;
    const res = await h.postObj('record', { source: 'run-1' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    // NOT-1917: no automatic children; readable leftovers ride along.
    assert.deepEqual(res.body.created_children, []);
    assert.deepEqual(res.body.children, []);
    assert.deepEqual(
      res.body.leftovers.map((l) => l.title),
      ['Fix the paint', 'Second leftover', 'Linked one'],
    );
    assert.equal(res.body.leftovers[0].proposed_id, 'mara/O1-fix-the-paint');
    assert.equal(res.body.leftovers[2].link, 'mara/O9', 'explicit link preserved');
    assert.equal(h.repo.listObjectives().length, countBefore, 'Objective count unchanged');
    assert.deepEqual(h.children(), [], 'no children created from leftovers');
    assert.equal(h.repo.getObjective('mara/O1-fix-the-paint'), null);
    assert.ok(h.evidence().some((l) => l.includes('leftover not created: Fix the paint')));
    const replay = await h.postObj('record', { source: 'run-1' });
    assert.equal(replay.status, 200, JSON.stringify(replay.body));
    assert.deepEqual(replay.body.created_children, []);
    assert.equal(h.repo.listObjectives().length, countBefore, 'replay creates nothing');
    assert.equal(
      h.evidence().filter((l) => l.includes('leftover not created: Fix the paint')).length, 1,
      'leftover evidence exactly once across replay',
    );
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
    // Scratch flagged at run-end is retained as readable evidence at
    // record (minus paths the result kept) and creates no child.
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
      assert.deepEqual(rec.body.scratch_flagged, ['tmp/a.txt'], 'unkept pending scratch retained');
      assert.deepEqual(h3.children(), [], 'no cleanup child created');
      assert.ok(h3.evidence().some((l) => l.includes('scratch leftover not created: tmp/a.txt')));
      assert.equal(h3.evidence().some((l) => l.includes('tmp/keep.txt')), false, 'kept path not reported');
      // All kept: no scratch reported and no child. (Fresh objective so pending scratch is its own.)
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
      assert.deepEqual(rec2.body.scratch_flagged, [], 'kept scratch path is not retained');
      assert.deepEqual(h3.children('mara/O40'), []);
    } finally { await h3.svc.close(); }
    // Atomicity: failure on the parent write rolls back the record's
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
        assert.deepEqual(ha.children(), [], 'no child created by the rolled-back record');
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
        assert.equal(ha.children().length, 0, 'retry creates no child (NOT-1917)');
        assert.ok(ha.evidence().some((l) => l.includes('leftover not created: Leftover one')));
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
      assert.equal(hc.children().length, 0, 'concurrent records create no children');
      assert.equal(hc.evidence().filter((l) => l.includes('leftover not created: Leftover one')).length, 1);
    } finally { await hc.svc.close(); }
  } finally { await h.svc.close(); }
});

test('9 grading: every grade closes done with a warning when not pass (NOT-1905)', async () => {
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
      assert.equal(res.body.status, 'done', `${oid} grade closes done`);
      const grade = res.body.done_check_grade;
      // NOT-1905: a done close is never refused for its check. A pass
      // carries no warning; unmet warns "checked and false" and
      // ungraded/invalid/missing warn "not checked: <why>", each with
      // the grade detail.
      if (grade.state === 'pass') {
        assert.equal(res.body.warning, undefined, `${oid} pass carries no warning`);
      } else if (grade.state === 'unmet') {
        assert.match(res.body.warning, /checked and false/, `${oid} unmet warning`);
        assert.ok(res.body.warning.includes(grade.detail), `${oid} warning carries grade detail`);
      } else {
        // Spec wording is "not checked: <why>": the colon follows
        // "not checked" and the reason (tier + grade detail) comes
        // immediately after it.
        assert.match(res.body.warning, /not checked: /, `${oid} ${grade.state} warning`);
        assert.ok(
          res.body.warning.includes(`not checked: (${grade.tier}) ${grade.detail}`),
          `${oid} ${grade.state} warning is "not checked: <why>" with tier and detail: ${res.body.warning}`,
        );
      }
      return grade;
    };
    // NOT-1905 (reversing NOT-1885): an unmet grade on a mechanical
    // tier (file/merged/url) closes done like every other grade —
    // status, evidence and the stored grade all land (no child is
    // created from the leftover, NOT-1917), and
    // the response warns "checked and false" instead of refusing.
    const acceptedUnmet = async (oid, args) => {
      const res = await doneRecord(oid, args);
      assert.equal(res.status, 200, `${oid}: ${JSON.stringify(res.body)}`);
      assert.equal(res.body.status, 'done', `${oid} unmet closes done`);
      assert.match(res.body.warning, /checked and false/, `${oid} warning`);
      assert.equal(res.body.done_check_grade.state, 'unmet', `${oid} grade returned`);
      assert.ok(
        res.body.warning.includes(res.body.done_check_grade.detail),
        `${oid} warning carries grade detail`,
      );
      const stored = h.repo.getObjective(oid);
      assert.equal(stored.status, 'done', `${oid} stored status done`);
      const run = `run-${oid.split('/')[1].toLowerCase()}`;
      assert.equal(
        stored.extra.done_grades?.[run]?.state, 'unmet',
        `${oid} grade stored in done_grades`,
      );
      assert.equal(h.children(oid).length, 0, `${oid} no child created from leftover (NOT-1917)`);
      assert.ok(
        h.evidence(oid).some((l) => l.includes('leftover not created:')),
        `${oid} leftover retained readably`,
      );
      assert.ok(
        h.evidence(oid).some((l) => l.startsWith('done check unmet ')),
        `${oid} grade evidence stored`,
      );
      return res;
    };
    // file tier
    assert.equal((await gradeOf('mara/O21', { tier: 'file', probes: [{ file_exists: true }] })).state, 'pass');
    await acceptedUnmet('mara/O22', {
      tier: 'file', probes: [{ file_exists: false }],
      resultOver: { leftovers: [{ title: 'File leftover' }] },
    });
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
    await acceptedUnmet('mara/O25', {
      tier: 'url', probes: [{ url_status: 404 }],
      resultOver: { leftovers: [{ title: 'Url leftover' }] },
    });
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
    await acceptedUnmet('mara/O33', {
      tier: 'merged', check: 'NOT-1601 merged',
      resultOver: { leftovers: [{ title: 'Merged leftover' }] },
    });
    // no tier recorded grades missing
    assert.equal((await gradeOf('mara/O34', {})).state, 'missing');
    // exactly-once grading evidence across replayed records (file tier pass)
    const replayRes = await doneRecord('mara/O21', { tier: 'file', probes: [{ file_exists: true }] });
    assert.equal(replayRes.status, 200, JSON.stringify(replayRes.body));
    assert.equal(h.evidence('mara/O21').filter((l) => l.startsWith('done check ')).length, 1);
  } finally { await h.svc.close(); }
});

test('9b done record: explicit done with unmet file grade closes with warning; dealer-linked and non-done unchanged (NOT-1905)', async () => {
  const h = await setup();
  try {
    // Explicit status:'done' with an unmet file grade closes done,
    // stores its grade and children, and returns the plain warning
    // instead of refusing (NOT-1905, reversing NOT-1885).
    h.repo.upsertObjective(objective('mara/O36', { done_tier: 'file', done_check: 'output exists' }));
    h.repo.upsertAttempt(mkAttempt('mara/O36/A1', 'run-o36'));
    h.storeResult(agentResult({
      run: 'run-o36', ledger: 'mara/O36', leftovers: [{ title: 'Explicit leftover' }],
    }));
    const accepted = await h.postObj('record', {
      source: 'run-o36', status: 'done', probes: [{ file_exists: false }],
    }, { oid: 'mara/O36' });
    assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
    assert.equal(accepted.body.status, 'done');
    assert.match(accepted.body.warning, /checked and false/);
    assert.equal(accepted.body.warning.includes(accepted.body.done_check_grade.detail), true);
    assert.equal(h.repo.getObjective('mara/O36').status, 'done');
    assert.equal(h.children('mara/O36').length, 0, 'no child created from leftover (NOT-1917)');
    assert.ok(h.evidence('mara/O36').some((l) => l.includes('leftover not created: Explicit leftover')));
    assert.equal(
      h.repo.getObjective('mara/O36').extra.done_grades?.['run-o36']?.state, 'unmet',
      'grade stored in done_grades',
    );
    // A non-done record is not graded/refused: it closes as today.
    h.repo.upsertObjective(objective('mara/O37', { done_tier: 'file', done_check: 'output exists' }));
    h.repo.upsertAttempt(mkAttempt('mara/O37/A1', 'run-o37'));
    h.storeResult(agentResult({ run: 'run-o37', ledger: 'mara/O37' }));
    const review = await h.postObj('record', {
      source: 'run-o37', status: 'review', probes: [{ file_exists: false }],
    }, { oid: 'mara/O37' });
    assert.equal(review.status, 200, JSON.stringify(review.body));
    assert.equal(review.body.status, 'review');
    assert.equal('done_check_grade' in review.body, false);
    assert.equal(review.body.warning, undefined, 'non-done record carries no warning');
    // Dealer-linked closes behave exactly as on main (NOT-1905):
    // a mechanical tier grading unmet from merge evidence alone
    // still closes when the record summary states the merge
    // (existing dealer gate), with no warning added.
    h.repo.upsertObjective(objective('mara/O38', {
      done_tier: 'file', done_check: 'output exists', dealer_issue: 'NOT-1602',
    }));
    h.repo.upsertAttempt(mkAttempt('mara/O38/A1', 'run-o38'));
    h.storeResult(agentResult({ run: 'run-o38', ledger: 'mara/O38' }));
    const dealerDone = await h.postObj('record', {
      source: 'run-o38', status: 'done', summary: 'NOT-1602 merged to main',
      probes: [{ file_exists: false }],
    }, { oid: 'mara/O38' });
    assert.equal(dealerDone.status, 200, JSON.stringify(dealerDone.body));
    assert.equal(dealerDone.body.status, 'done');
    assert.equal(dealerDone.body.done_check_grade.state, 'unmet');
    assert.equal(dealerDone.body.done_check_grade.tier, 'file');
    assert.equal(dealerDone.body.warning, undefined, 'dealer-linked close unchanged: no warning');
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
    // NOT-1927 keeps this gate: a Dealer-linked done record without
    // merge evidence is the Dealer auto-close's own proof rule, not
    // a wait/merged-link naming problem (non-goal: Dealer auto-close
    // is unchanged). The merged-tier named-link rule warns instead
    // (test 11 above).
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
    // NOT-1927: a merged-tier check naming no link warns by name
    // instead of refusing; the write stands.
    const vague = await h.postObj('update', { title: 'Still vague' }, { oid: 'mara/O35' });
    assert.equal(vague.status, 200, JSON.stringify(vague.body));
    assert.ok((vague.body.warnings ?? []).some((w) => w.startsWith('merged_check_unresolvable:')),
      `warnings name merged_check_unresolvable: ${JSON.stringify(vague.body.warnings)}`);
    assert.equal(h.repo.getObjective('mara/O35').title, 'Still vague');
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

test('12 quest close: no-done_when refusal, stored evidence keeps by, quest_close rows', async () => {
  const h = await setup();
  try {
    const close = async (qid, body) => {
      const q = h.repo.getQuest(qid);
      return h.svc.request('POST', `/v1/leaders/mara/quests/${qid}/close`, {
        body, token: WRITE,
        headers: { 'Idempotency-Key': h.key('qc'), 'If-Match': String(q.version) },
      });
    };
    // NOT-1932: a done close never refuses for open objectives.
    // Closing leaves them unchanged for leader action.
    h.repo.upsertQuest(quest('mara/G1/Q10'));
    h.repo.upsertObjective(objective('mara/O91', { quest: 'mara/G1/Q10', status: 'active' }));
    const closedWithOpen = await close('mara/G1/Q10', { evidence: 'finish line met anyway' });
    assert.equal(closedWithOpen.status, 200, JSON.stringify(closedWithOpen.body));
    assert.equal(closedWithOpen.body.state, 'done');
    assert.equal(h.repo.getObjective('mara/O91').status, 'active',
      'done close leaves open objectives unchanged');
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

test('13 NOT-1917 recording by a side chat creates no settlement children and never restamps the parent; leftover + scratch stay readable', async () => {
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
    const countBefore = h.repo.listObjectives().length;
    // Record the stored result twice as the side chat: no children are
    // created (NOT-1917 supersedes the NOT-1774 settlement-child
    // ownership rule — there are no settlement children any more),
    // and the parent is never restamped to the recording chat.
    for (let i = 0; i < 2; i += 1) {
      const res = await h.postObj('record', {
        source: 'run-1', session: SIDE, scratch_flagged: ['tmp/scratch.txt'],
      });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.deepEqual(res.body.children, [], 'no children planned');
      assert.deepEqual(res.body.created_children, [], 'no children created on either record');
      assert.deepEqual(res.body.leftovers.map((l) => l.title), ['Side follow-up leftover']);
      assert.deepEqual(res.body.scratch_flagged, ['tmp/scratch.txt']);
    }
    assert.equal(h.repo.listObjectives().length, countBefore, 'Objective count unchanged');
    assert.deepEqual(h.children(), [], 'no settlement children exist');
    assert.ok(h.evidence().some((l) => l.includes('leftover not created: Side follow-up leftover')));
    assert.ok(h.evidence().some((l) => l.includes('scratch leftover not created: tmp/scratch.txt')));
    // The recorded parent is never restamped to the recording chat.
    const parent = h.repo.getObjective('mara/O1');
    assert.equal(parent.session, MAIN, 'parent stays main');
    assert.equal(parent.raised_in, MAIN, 'parent stays main');
    assert.equal(parent.lead, MAIN, 'parent lead stays main');
  } finally { await h.svc.close(); }
});

// NOT-1774: the 2026-12-29 status-invariants incident. The dated
// parent was recorded with four leftovers; the children carried the
// recorder's session but a null lead, so the owning chat showed
// "Safe to close" with zero open items until the lead was corrected
// by hand. NOT-1917 supersedes the settlement-child half of that
// fix: recording now creates no children at all from leftovers or
// scratch, for same/different/absent recorders alike — the
// leftovers stay readable on the record event/evidence for the
// leader to promote selectively, and pre-existing linked children
// are preserved verbatim. The summary-reported Dealer queue half
// (parent stays open with every UUID outstanding) is unchanged.
test('14 NOT-1917 (was NOT-1774 ownership): no leftovers created for same/different/absent recorders or no-live-parent fallback; summary queue still blocks close', async () => {
  const h = await setup();
  try {
    const PARENT = 'personal/2026-12-29-status-invariants-design';
    const CHAT = 'orca:86b557d6-ae52-4832-8519-7cb4965b5a74';
    const SOURCE = 'rrun-bd1a730c505db4c09dbd6d60060d9b58';
    const DIFF = 'claude:recorder-other';
    const ENDED = 'orca:ended-parent';
    const PTOK = 'qs-not1774-personal';
    h.repo.putToken({
      id: 'tok-personal-1774', leader: 'personal', label: 'tok-personal-1774',
      scopes: ['write:personal', 'read:personal'], session: null, run: null,
      revoked: false, _secret: PTOK, created_at: NOW, version: 1,
    });
    h.repo.upsertGoal({
      id: 'personal/G1', leader: 'personal', title: 'Goal', state: 'active', version: 1, extra: {},
    });
    for (const [key, body] of [[CHAT, { state: 'live' }], [DIFF, { state: 'live' }], [ENDED, { state: 'ended' }]]) {
      h.repo.putSignal({
        kind: 'session', key, leader: 'personal', body, observed_at: NOW, version: 1, extra: {},
      });
    }
    const summary = 'Status invariants recorded. Queued Dealer passes: '
      + '[NOT-1768](https://linear.app/not-so-fat/issue/NOT-1768/quest-board-derive-objective-status-reviews-from-one-invariant-table) (Dealer 208b4f6e-0d24-439c-a25e-c26af7005db5), '
      + '[NOT-1769](https://linear.app/not-so-fat/issue/NOT-1769/quest-board-refuse-objective-writes-that-break-a-status-invariant-on) (d058378e-751f-4ccb-83ae-f7eaafe7adf8), '
      + '[NOT-1770](https://linear.app/not-so-fat/issue/NOT-1770/agent-box-print-quest-status-reviews-in-the-leader-check-and-drop-the) (d61d9716-0636-4b7d-86b4-47205053b330)';
    const TITLES = [
      'Release the status invariants',
      'Review the status invariants',
      'Clean up branches',
      'Repoint old tickets',
    ];
    const seedParent = (oid, run, over = {}) => {
      h.repo.upsertObjective(objective(oid, {
        title: 'Status invariants design', session: CHAT, raised_in: CHAT, lead: CHAT,
        goal_id: 'personal/G1', quest: 'misc', no_goal_reason: 'dated misc parent',
        waiting_on: 'run', ...over,
      }));
      h.repo.upsertAttempt(mkAttempt(`${oid}/A1`, run));
    };
    const resultFor = (oid, run, leftovers = TITLES.map((title) => ({ title }))) => ({
      schema: 'agent-result/1', run, status: 'complete', summary,
      ledger: oid, outcome: 'done', leftovers,
    });
    const recordAs = (oid, run, body) => h.svc.request(
      'POST', `/v1/leaders/personal/objectives/${oid}/record`, {
        body: { source: run, ...body },
        token: PTOK,
        headers: { 'Idempotency-Key': h.key('n1774'), 'If-Match': String(h.repo.getObjective(oid).version) },
      },
    );
    const workAs = async (session) => {
      const res = await h.svc.request(
        'GET', `/v1/leaders/personal/work?session=${encodeURIComponent(session)}`, { token: PTOK },
      );
      assert.equal(res.status, 200, JSON.stringify(res.body));
      return res.body;
    };
    // Consumer lead-first rule (agent-box Sessions): a live Objective
    // lead decides attribution before any session/Quest fallback.
    const openForChat = (work, chat, ids) => work.objectives.filter(
      (o) => ids.includes(o.id) && !['done', 'canceled', 'hold'].includes(o.status)
        && o.lead === chat,
    );
    const variants = [
      { name: 'same recorder', oid: PARENT, run: SOURCE, session: CHAT, raised: CHAT, viaSubmit: true },
      { name: 'different recorder', oid: `${PARENT}-diff-recorder`, run: `${SOURCE}-diff`, session: DIFF, raised: DIFF },
      { name: 'absent recorder', oid: `${PARENT}-absent-recorder`, run: `${SOURCE}-absent`, session: undefined, raised: null },
    ];
    for (const variant of variants) {
      const leftovers = TITLES.map((title) => ({ title }));
      // Pre-existing linked child: preserved verbatim, never restamped.
      const linkedId = `${variant.oid}-linked-tracker`;
      if (variant.viaSubmit) {
        leftovers.push({ title: 'Reviews follow-up (linked)', link: linkedId });
      }
      seedParent(variant.oid, variant.run);
      h.repo.upsertObjective(objective(linkedId, {
        title: 'Pre-existing linked tracker', parent: variant.oid, session: DIFF,
        raised_in: DIFF, lead: DIFF, goal_id: 'personal/G1', quest: 'misc',
        no_goal_reason: 'dated misc parent', status: 'active',
      }));
      if (variant.viaSubmit) {
        const submitted = await h.submit(variant.run, resultFor(variant.oid, variant.run, leftovers), SIGNALS);
        assert.equal(submitted.status, 201, `${variant.name}: ${JSON.stringify(submitted.body)}`);
      } else {
        h.storeResult(resultFor(variant.oid, variant.run, leftovers));
      }
      const body = {};
      if (variant.session !== undefined) body.session = variant.session;
      if (variant.name === 'different recorder') body.scratch_flagged = ['tmp/not1774-scratch.txt'];
      const rec = await recordAs(variant.oid, variant.run, body);
      assert.equal(rec.status, 200, `${variant.name}: ${JSON.stringify(rec.body)}`);
      // The dated summary explicitly reports the three queued Dealer
      // passes ("Queued Dealer passes: ... (Dealer <UUID>)") with no
      // structured dealer_queue mapping: that reported queue keeps
      // the parent open with all three IDs outstanding — it is not a
      // mere prose mention of unrelated UUIDs (contrast test 16).
      assert.equal(rec.body.status, 'waiting', `${variant.name}: summary-only reported queue keeps the parent open`);
      assert.equal(rec.body.waiting_on, 'other', `${variant.name}: waiting on queue reconciliation`);
      assert.deepEqual(rec.body.dealer_outstanding, QUEUE_UUIDS, `${variant.name}: all three queued UUIDs outstanding`);
      const recordedParent = h.repo.getObjective(variant.oid);
      assert.deepEqual(recordedParent.extra.dealer_queue.queued, QUEUE_UUIDS, `${variant.name}: queued IDs persisted`);
      assert.deepEqual(recordedParent.extra.dealer_queue.outstanding, QUEUE_UUIDS, `${variant.name}: outstanding IDs persisted`);
      assert.match(recordedParent.extra.dealer_queue.reason, /dealer_queue_unmapped/, `${variant.name}: reconciliation reason persisted`);
      const kids = h.children(variant.oid).filter((k) => TITLES.includes(k.title));
      assert.equal(kids.length, 0, `${variant.name}: no leftover children created (NOT-1917)`);
      assert.deepEqual(rec.body.created_children, [], `${variant.name}: created_children empty`);
      assert.deepEqual(
        rec.body.leftovers.map((l) => l.title).filter((t) => TITLES.includes(t)), TITLES,
        `${variant.name}: all four leftover titles readable on the record response/event`,
      );
      for (const title of TITLES) {
        assert.ok(
          h.evidence(variant.oid).some((l) => l.includes(`leftover not created: ${title}`)),
          `${variant.name}: evidence carries ${title}`,
        );
      }
      // Scratch is retained as evidence too, never as a child.
      if (variant.name === 'different recorder') {
        assert.deepEqual(rec.body.scratch_flagged, ['tmp/not1774-scratch.txt']);
        assert.equal(
          h.children(variant.oid).some((k) => k.id.includes('cleanup')), false,
          'no scratch cleanup child created',
        );
        assert.ok(h.evidence(variant.oid).some((l) => l.includes('scratch leftover not created: tmp/not1774-scratch.txt')));
      }
      // Pre-existing linked child untouched.
      const linked = h.repo.getObjective(linkedId);
      assert.equal(linked.session, DIFF, `${variant.name}: linked child session unchanged`);
      assert.equal(linked.lead, DIFF, `${variant.name}: linked child lead unchanged`);
      assert.equal(linked.raised_in, DIFF, `${variant.name}: linked child raised_in unchanged`);
      assert.equal(linked.status, 'active', `${variant.name}: linked child status unchanged`);
      // No leftover objective exists for either chat to count: the
      // four titles live only on the event/evidence until the leader
      // promotes one selectively.
      const titlesInWork = (work) => work.objectives.filter((o) => TITLES.includes(o.title));
      assert.equal(titlesInWork(await workAs(CHAT)).length, 0, `${variant.name}: no leftover objectives in work`);
      assert.equal(titlesInWork(await workAs(DIFF)).length, 0, `${variant.name}: no leftover objectives for the recorder either`);
    }
    // No live parent lead (absent or confirmed-ended): recording by
    // another chat still creates nothing and restamps nothing.
    for (const [name, oid, over] of [
      ['absent parent lead', `${PARENT}-no-live-lead`, { lead: null }],
      ['ended parent lead', `${PARENT}-ended-lead`, { lead: ENDED, session: ENDED, raised_in: ENDED }],
    ]) {
      const run = `${SOURCE}-${name.split(' ')[0]}`;
      seedParent(oid, run, over);
      h.storeResult(resultFor(oid, run));
      const countBefore = h.repo.listObjectives().length;
      const rec = await recordAs(oid, run, { session: DIFF });
      assert.equal(rec.status, 200, `${name}: ${JSON.stringify(rec.body)}`);
      assert.equal(h.repo.listObjectives().length, countBefore, `${name}: Objective count unchanged`);
      const kids = h.children(oid).filter((k) => TITLES.includes(k.title));
      assert.equal(kids.length, 0, `${name}: no leftovers created`);
      assert.deepEqual(
        rec.body.leftovers.map((l) => l.title), TITLES,
        `${name}: leftover titles readable on the record response`,
      );
    }
  } finally { await h.svc.close(); }
});

const QUEUE_UUIDS = [
  '208b4f6e-0d24-439c-a25e-c26af7005db5',
  'd058378e-751f-4ccb-83ae-f7eaafe7adf8',
  'd61d9716-0636-4b7d-86b4-47205053b330',
];

// NOT-1774 dealer queue: a reported queue (structured queued UUIDs)
// without assignments keeps the parent open with every outstanding
// ID and a reconciliation reason — never inferred from summary text
// order. With explicit assignments the parent may close and each
// UUID resolves through the child's structured dealer_issue link to
// an open waiting child, exactly once across replay, on memory and
// SQLite alike.
test('15 NOT-1774 dealer queue: unmapped queue keeps parent open; explicit mappings bind waiting children (memory + sqlite)', async () => {
  for (const makeRepo of [() => new MemoryRepository(), () => new SqliteRepository(':memory:')]) {
    const repo = makeRepo();
    const h = await setup(repo);
    try {
      // --- summary-only reported queue: no assignments ---
      h.repo.upsertObjective(objective('mara/OQ1', {
        lead: MARA_SESS, session: MARA_SESS, raised_in: MARA_SESS,
      }));
      h.repo.upsertAttempt(mkAttempt('mara/OQ1/A1', 'run-q1'));
      h.storeResult({
        schema: 'agent-result/1', run: 'run-q1', status: 'complete',
        summary: 'Done; queued Dealer passes NOT-1768 NOT-1769 NOT-1770 stay queued',
        ledger: 'mara/OQ1', outcome: 'done',
        leftovers: [
          { title: 'NOT-1768 status reviews', id: 'mara/OQ1-1768-child' },
          { title: 'NOT-1769 write validation', id: 'mara/OQ1-1769-child' },
          { title: 'NOT-1770 display reviews', id: 'mara/OQ1-1770-child' },
        ],
        dealer_queue: { queued: [...QUEUE_UUIDS] },
      });
      for (let i = 0; i < 2; i += 1) {
        const rec = await h.postObj('record', { source: 'run-q1' }, { oid: 'mara/OQ1' });
        assert.equal(rec.status, 200, JSON.stringify(rec.body));
        assert.equal(rec.body.status, 'waiting', 'unmapped queue keeps the parent open');
        assert.equal(rec.body.waiting_on, 'other');
        assert.deepEqual(rec.body.dealer_outstanding, QUEUE_UUIDS);
      }
      const parentQ1 = repo.getObjective('mara/OQ1');
      assert.equal(parentQ1.status, 'waiting');
      assert.deepEqual(parentQ1.extra.dealer_queue.queued, QUEUE_UUIDS);
      assert.deepEqual(parentQ1.extra.dealer_queue.outstanding, QUEUE_UUIDS, 'all three IDs outstanding');
      assert.deepEqual(parentQ1.extra.dealer_queue.assignments, []);
      assert.match(parentQ1.extra.dealer_queue.reason, /dealer_queue_unmapped/);
      assert.equal(h.children('mara/OQ1').length, 0, 'no leftover children created (NOT-1917), none after replay');
      for (const cid of ['mara/OQ1-1768-child', 'mara/OQ1-1769-child', 'mara/OQ1-1770-child']) {
        assert.equal(repo.getObjective(cid), null, `${cid} was not created`);
      }
      assert.ok(
        h.evidence('mara/OQ1').some((l) => l.includes('leftover not created: NOT-1768 status reviews')),
        'unmapped leftovers stay readable evidence, never inferred from summary/text order',
      );
      assert.equal(parentQ1.dealer_issue, null, 'parent itself is not dealer-bound');
      const reconLines = h.evidence('mara/OQ1').filter((l) => l.includes('dealer queue reconciliation'));
      assert.equal(reconLines.length, 1, 'one reconciliation evidence line across replay');
      assert.ok(reconLines[0].includes(QUEUE_UUIDS[0]) && reconLines[0].includes(QUEUE_UUIDS[2]));

      // --- explicit mappings to three waiting children ---
      h.repo.upsertObjective(objective('mara/OQ2', {
        lead: MARA_SESS, session: MARA_SESS, raised_in: MARA_SESS,
      }));
      h.repo.upsertAttempt(mkAttempt('mara/OQ2/A1', 'run-q2'));
      // NOT-1917: assignment targets must already exist (record
      // creates nothing). The leader has explicitly created the two
      // waiting trackers as linked children of OQ2; the third is a
      // pre-existing linked child with its own chat. The assignment
      // binds the Dealer link and waiting status but preserves each
      // target's ownership fields.
      h.repo.upsertObjective(objective('mara/OQ2-1768-child', {
        title: 'NOT-1768 status reviews', parent: 'mara/OQ2',
        session: MARA_SESS, raised_in: MARA_SESS, lead: MARA_SESS, status: 'active',
      }));
      h.repo.upsertObjective(objective('mara/OQ2-1769-child', {
        title: 'NOT-1769 write validation', parent: 'mara/OQ2',
        session: MARA_SESS, raised_in: MARA_SESS, lead: MARA_SESS, status: 'active',
      }));
      h.repo.upsertObjective(objective('mara/OQ2-1770-child', {
        title: 'NOT-1770 display reviews', parent: 'mara/OQ2',
        session: JIN_SESS, raised_in: JIN_SESS, lead: JIN_SESS, status: 'active',
      }));
      const assignments = [
        { dealer_run: QUEUE_UUIDS[0], objective_id: 'mara/OQ2-1768-child' },
        { dealer_run: QUEUE_UUIDS[1], objective_id: 'mara/OQ2-1769-child' },
        { dealer_run: QUEUE_UUIDS[2], objective_id: 'mara/OQ2-1770-child' },
      ];
      h.storeResult({
        schema: 'agent-result/1', run: 'run-q2', status: 'complete',
        summary: 'Done with the Dealer queue mapped',
        ledger: 'mara/OQ2', outcome: 'done',
        leftovers: [
          { title: 'NOT-1768 status reviews', id: 'mara/OQ2-1768-child' },
          { title: 'NOT-1769 write validation', id: 'mara/OQ2-1769-child' },
          { title: 'NOT-1770 display reviews (linked)', link: 'mara/OQ2-1770-child' },
        ],
        dealer_queue: { queued: [...QUEUE_UUIDS], assignments },
      });
      // Binding the last child would leave a concrete ask on an other
      // wait. NOT-1927: the record stands and binds anyway; the bad
      // wait on the child is a named warning on the work view, not a
      // refusal of the whole record.
      const linked = repo.getObjective('mara/OQ2-1770-child');
      repo.upsertObjective({ ...linked, waiting_on: 'owner', ask: 'Approve?',
        check_by: '2026-12-31', asked_at: '2026-12-29T12:00:00Z' });
      const warnedBinding = await h.postObj('record', { source: 'run-q2' }, { oid: 'mara/OQ2' });
      assert.equal(warnedBinding.status, 200, JSON.stringify(warnedBinding.body));
      const bound1770 = repo.getObjective('mara/OQ2-1770-child');
      assert.equal(bound1770.dealer_issue, QUEUE_UUIDS[2], 'warned binding still binds the Dealer link');
      assert.equal(bound1770.waiting_on, 'other');
      assert.equal(bound1770.ask, 'Approve?', 'the ask that made the binding warn is kept as history');
      assert.equal(warnedBinding.body.status, 'done');
      const recordedBeforeReplay = h.recordedEvents('mara/OQ2').length;
      const rec2 = await h.postObj('record', { source: 'run-q2' }, { oid: 'mara/OQ2' });
      assert.equal(rec2.status, 200, JSON.stringify(rec2.body));
      assert.equal(rec2.body.status, 'done', 'complete mapping lets the parent close');
      assert.deepEqual(rec2.body.dealer_outstanding, []);
      assert.deepEqual(rec2.body.dealer_queue, warnedBinding.body.dealer_queue);
      assert.equal(h.recordedEvents('mara/OQ2').length, recordedBeforeReplay);
      const parentQ2 = repo.getObjective('mara/OQ2');
      assert.deepEqual(parentQ2.extra.dealer_queue.outstanding, []);
      assert.deepEqual(parentQ2.extra.dealer_queue.assignments, assignments);
      const byUuid = (uuid) => repo.listObjectives().find((o) => o.dealer_issue === uuid);
      for (const { dealer_run: uuid, objective_id: oid } of assignments) {
        const target = byUuid(uuid);
        assert.ok(target, `${uuid} resolves to an objective`);
        assert.equal(target.id, oid);
        assert.equal(target.status, 'waiting', `${oid} is an open waiting child`);
        assert.equal(target.waiting_on, 'other');
      }
      // All three targets are pre-existing objectives (explicitly
      // created by the leader): the first two keep the ownership the
      // leader gave them, the pre-existing linked child keeps its
      // own ownership provenance, and no objective is created.
      assert.equal(repo.getObjective('mara/OQ2-1768-child').lead, MARA_SESS);
      assert.equal(repo.getObjective('mara/OQ2-1768-child').session, MARA_SESS);
      const linked1770 = repo.getObjective('mara/OQ2-1770-child');
      assert.equal(linked1770.lead, JIN_SESS, 'linked child lead preserved');
      assert.equal(linked1770.session, JIN_SESS, 'linked child session preserved');
      assert.equal(linked1770.raised_in, JIN_SESS, 'linked child raised_in preserved');
      // Duplicate source replay: no duplicate children or links.
      const idsBefore = repo.listObjectives().map((o) => o.id).sort();
      const replay2 = await h.postObj('record', { source: 'run-q2' }, { oid: 'mara/OQ2' });
      assert.equal(replay2.status, 200, JSON.stringify(replay2.body));
      assert.deepEqual(repo.listObjectives().map((o) => o.id).sort(), idsBefore, 'replay creates nothing');
      for (const { dealer_run: uuid, objective_id: oid } of assignments) {
        assert.equal(byUuid(uuid).id, oid, `${uuid} still resolves to ${oid} after replay`);
      }
      // Closing one mapped child leaves the other two tracked.
      const first = repo.getObjective('mara/OQ2-1768-child');
      repo.upsertObjective({ ...first, status: 'done' });
      assert.equal(repo.getObjective('mara/OQ2-1768-child').status, 'done');
      for (const uuid of QUEUE_UUIDS.slice(1)) {
        const target = byUuid(uuid);
        assert.ok(target && target.status === 'waiting', `${uuid} remains tracked and open`);
      }
    } finally {
      await h.svc.close();
      repo.close?.();
    }
  }
});

// NOT-1947: a persisted outstanding Dealer UUID must not silently
// swallow an explicit done/canceled record. A terminal dealer-issue
// signal drops the UUID and the requested status applies; a live
// signal (developing/reviewing/ready) or no signal refuses the
// explicit close with 409 and stores nothing. Records asking for no
// closing status keep today's waiting behavior. Each half is its
// own test (15b-15f) so a red run on the base fails at that half's
// own assertion instead of aborting at an earlier one.
const U1947 = {
  done: 'aaaaaaaa-0000-4000-8000-000000000005',
  merged: 'aaaaaaaa-0000-4000-8000-000000000006',
  noSignal: 'aaaaaaaa-0000-4000-8000-000000000004',
  rereportDone: 'aaaaaaaa-0000-4000-8000-000000000007',
  rereportMerged: 'aaaaaaaa-0000-4000-8000-000000000008',
  liveRereport: 'aaaaaaaa-0000-4000-8000-000000000009',
  live: [
    ['developing', 'aaaaaaaa-0000-4000-8000-000000000001'],
    ['reviewing', 'aaaaaaaa-0000-4000-8000-000000000002'],
    ['ready', 'aaaaaaaa-0000-4000-8000-000000000003'],
  ],
};

async function seedPersisted1947(h, repo, oid, run, uuid) {
  h.repo.upsertObjective(objective(oid, {
    lead: MARA_SESS, session: MARA_SESS, raised_in: MARA_SESS,
  }));
  h.repo.upsertAttempt(mkAttempt(`${oid}/A1`, run));
  h.storeResult({
    schema: 'agent-result/1', run, status: 'complete',
    summary: 'Done with an unmapped Dealer queue',
    ledger: oid, outcome: 'done',
    leftovers: [{ title: 'Queued follow-up', id: `${oid}-one` }],
    dealer_queue: { queued: [uuid] },
  });
  const seed = await h.postObj('record', { source: run }, { oid });
  assert.equal(seed.status, 200, JSON.stringify(seed.body));
  assert.equal(seed.body.status, 'waiting', `${oid}: seeded parent stays open with outstanding UUID`);
  assert.deepEqual(repo.getObjective(oid).extra.dealer_queue.outstanding, [uuid]);
}

function putDealerSignal1947(h, uuid, state) {
  h.repo.putSignal({
    kind: 'dealer-issue', key: uuid, leader: 'mara',
    body: { state }, observed_at: NOW, version: 1, extra: {},
  });
}

function snapshot1947(h, repo, oid) {
  return {
    revision: h.repo.revision,
    objective: structuredClone(repo.getObjective(oid)),
    evidence: h.evidence(oid),
    recorded: h.recordedEvents(oid).length,
  };
}

function assertUnchanged1947(h, repo, oid, before, label) {
  assert.equal(h.repo.revision, before.revision, `${label}: revision unchanged`);
  assert.deepEqual(repo.getObjective(oid), before.objective, `${label}: objective unchanged`);
  assert.deepEqual(h.evidence(oid), before.evidence, `${label}: no evidence written`);
  assert.equal(h.recordedEvents(oid).length, before.recorded, `${label}: no recorded event`);
}

async function with1947Repos(fn) {
  for (const makeRepo of [() => new MemoryRepository(), () => new SqliteRepository(':memory:')]) {
    const repo = makeRepo();
    const h = await setup(repo);
    try {
      await fn(h, repo);
    } finally {
      await h.svc.close();
      repo.close?.();
    }
  }
}

test('15b NOT-1947 persisted outstanding: finished Dealer issue drops and closes (memory + sqlite)', async () => {
  await with1947Repos(async (h, repo) => {
    // --- terminal signal + explicit done: dropped, done applies ---
    await seedPersisted1947(h, repo, 'mara/O1947DONE', 'run-1947-done', U1947.done);
    putDealerSignal1947(h, U1947.done, 'done');
    const doneRec = await h.postObj('record', {
      source: 'manual-1947-done', status: 'done',
    }, { oid: 'mara/O1947DONE' });
    assert.equal(doneRec.status, 200, JSON.stringify(doneRec.body));
    assert.equal(doneRec.body.status, 'done', 'finished Dealer issue no longer blocks the close');
    assert.deepEqual(doneRec.body.dealer_outstanding, [], 'finished UUID dropped from outstanding');
    assert.match(doneRec.body.dealer_queue.reason, /finished/, 'response reason says the issue finished');
    assert.ok(doneRec.body.dealer_queue.reason.includes(U1947.done), 'response reason names the finished UUID');
    const doneParent = repo.getObjective('mara/O1947DONE');
    assert.equal(doneParent.status, 'done');
    assert.deepEqual(doneParent.extra.dealer_queue.outstanding, [], 'stored outstanding no longer holds the UUID');
    assert.match(doneParent.extra.dealer_queue.reason, /finished/);
    assert.ok(doneParent.extra.dealer_queue.reason.includes(U1947.done));

    // --- terminal merged signal + explicit canceled: dropped ---
    await seedPersisted1947(h, repo, 'mara/O1947MERGED', 'run-1947-merged', U1947.merged);
    putDealerSignal1947(h, U1947.merged, 'merged');
    const canceledRec = await h.postObj('record', {
      source: 'manual-1947-merged', status: 'canceled',
    }, { oid: 'mara/O1947MERGED' });
    assert.equal(canceledRec.status, 200, JSON.stringify(canceledRec.body));
    assert.equal(canceledRec.body.status, 'canceled', 'merged Dealer issue no longer blocks cancel');
    assert.deepEqual(canceledRec.body.dealer_outstanding, []);
    assert.match(canceledRec.body.dealer_queue.reason, /finished/);
    assert.ok(canceledRec.body.dealer_queue.reason.includes(U1947.merged));
    assert.equal(repo.getObjective('mara/O1947MERGED').status, 'canceled');
    assert.deepEqual(repo.getObjective('mara/O1947MERGED').extra.dealer_queue.outstanding, []);
  });
});

test('15c NOT-1947 persisted outstanding re-reported by stored result: finished Dealer issue drops and closes (memory + sqlite)', async () => {
  await with1947Repos(async (h, repo) => {
    // --- original stored-result source re-reports the finished UUID ---
    await seedPersisted1947(h, repo, 'mara/O1947REDONE', 'run-1947-rereport-done', U1947.rereportDone);
    putDealerSignal1947(h, U1947.rereportDone, 'done');
    const doneRec = await h.postObj('record', {
      source: 'run-1947-rereport-done', status: 'done',
    }, { oid: 'mara/O1947REDONE' });
    assert.equal(doneRec.status, 200, JSON.stringify(doneRec.body));
    assert.equal(doneRec.body.status, 'done', 'finished re-reported Dealer issue no longer blocks the close');
    assert.deepEqual(doneRec.body.dealer_outstanding, [], 'finished UUID dropped from outstanding');
    assert.match(doneRec.body.dealer_queue.reason, /finished/, 'response reason says the issue finished');
    assert.ok(doneRec.body.dealer_queue.reason.includes(U1947.rereportDone), 'response reason names the finished UUID');
    assert.equal(repo.getObjective('mara/O1947REDONE').status, 'done');
    assert.deepEqual(repo.getObjective('mara/O1947REDONE').extra.dealer_queue.outstanding, [], 'stored outstanding no longer holds the UUID');
    assert.match(repo.getObjective('mara/O1947REDONE').extra.dealer_queue.reason, /finished/);
    assert.ok(repo.getObjective('mara/O1947REDONE').extra.dealer_queue.reason.includes(U1947.rereportDone));

    // --- same, with a merged signal + explicit canceled ---
    await seedPersisted1947(h, repo, 'mara/O1947RECANCEL', 'run-1947-rereport-cancel', U1947.rereportMerged);
    putDealerSignal1947(h, U1947.rereportMerged, 'merged');
    const canceledRec = await h.postObj('record', {
      source: 'run-1947-rereport-cancel', status: 'canceled',
    }, { oid: 'mara/O1947RECANCEL' });
    assert.equal(canceledRec.status, 200, JSON.stringify(canceledRec.body));
    assert.equal(canceledRec.body.status, 'canceled', 'merged re-reported Dealer issue no longer blocks cancel');
    assert.deepEqual(canceledRec.body.dealer_outstanding, []);
    assert.match(canceledRec.body.dealer_queue.reason, /finished/);
    assert.ok(canceledRec.body.dealer_queue.reason.includes(U1947.rereportMerged));
    assert.equal(repo.getObjective('mara/O1947RECANCEL').status, 'canceled');
    assert.deepEqual(repo.getObjective('mara/O1947RECANCEL').extra.dealer_queue.outstanding, []);
  });
});

test('15d NOT-1947 persisted outstanding: live Dealer signal refuses explicit close 409 (memory + sqlite)', async () => {
  await with1947Repos(async (h, repo) => {
    for (const [state, uuid] of U1947.live) {
      const oid = `mara/O1947LIVE-${state}`;
      await seedPersisted1947(h, repo, oid, `run-1947-${state}`, uuid);
      putDealerSignal1947(h, uuid, state);
      for (const closing of ['done', 'canceled']) {
        const before = snapshot1947(h, repo, oid);
        const refused = await h.postObj('record', {
          source: `manual-1947-${state}-${closing}`, status: closing,
        }, { oid });
        assert.equal(refused.status, 409, `${state}/${closing}: ${JSON.stringify(refused.body)}`);
        assert.equal(refused.body.code, 'dealer_issue_outstanding');
        assert.ok(refused.body.message.includes(uuid), `${state}/${closing}: message lists the blocking UUID`);
        assert.match(refused.body.message, /live/, `${state}/${closing}: message says live`);
        assertUnchanged1947(h, repo, oid, before, `${state}/${closing}`);
        assert.equal(repo.getObjective(oid).status, 'waiting', `${state}/${closing}: never a silent 200 close`);
      }
    }
    // --- live UUID re-reported by the original stored result ---
    await seedPersisted1947(h, repo, 'mara/O1947LIVEREREPORT', 'run-1947-live-rereport', U1947.liveRereport);
    putDealerSignal1947(h, U1947.liveRereport, 'reviewing');
    const beforeRereport = snapshot1947(h, repo, 'mara/O1947LIVEREREPORT');
    const refusedRereport = await h.postObj('record', {
      source: 'run-1947-live-rereport', status: 'done',
    }, { oid: 'mara/O1947LIVEREREPORT' });
    assert.equal(refusedRereport.status, 409, `live-rereport/done: ${JSON.stringify(refusedRereport.body)}`);
    assert.equal(refusedRereport.body.code, 'dealer_issue_outstanding');
    assert.ok(refusedRereport.body.message.includes(U1947.liveRereport), 'message lists the blocking UUID');
    assert.match(refusedRereport.body.message, /live/, 'message says live');
    assertUnchanged1947(h, repo, 'mara/O1947LIVEREREPORT', beforeRereport, 'live-rereport/done');
  });
});

test('15e NOT-1947 persisted outstanding: no Dealer signal refuses explicit close 409 (memory + sqlite)', async () => {
  await with1947Repos(async (h, repo) => {
    await seedPersisted1947(h, repo, 'mara/O1947NOSIGNAL', 'run-1947-nosignal', U1947.noSignal);
    for (const closing of ['done', 'canceled']) {
      const before = snapshot1947(h, repo, 'mara/O1947NOSIGNAL');
      const refused = await h.postObj('record', {
        source: `manual-1947-nosignal-${closing}`, status: closing,
      }, { oid: 'mara/O1947NOSIGNAL' });
      assert.equal(refused.status, 409, `nosignal/${closing}: ${JSON.stringify(refused.body)}`);
      assert.equal(refused.body.code, 'dealer_issue_outstanding');
      assert.ok(refused.body.message.includes(U1947.noSignal), 'message lists the blocking UUID');
      assert.match(refused.body.message, /no Dealer signal/, 'message says no Dealer signal');
      assertUnchanged1947(h, repo, 'mara/O1947NOSIGNAL', before, `nosignal/${closing}`);
      assert.equal(repo.getObjective('mara/O1947NOSIGNAL').status, 'waiting');
    }
  });
});

test('15f NOT-1947 persisted outstanding: no-status and non-closing records keep live outstanding (memory + sqlite)', async () => {
  await with1947Repos(async (h, repo) => {
    const [state, uuid] = U1947.live[0];
    const oid = `mara/O1947LIVE-${state}`;
    await seedPersisted1947(h, repo, oid, `run-1947-${state}`, uuid);
    putDealerSignal1947(h, uuid, state);
    const noStatus = await h.postObj('record', {
      source: `manual-1947-${state}-nostatus`,
    }, { oid });
    assert.equal(noStatus.status, 200, JSON.stringify(noStatus.body));
    assert.equal(noStatus.body.status, 'waiting', `${state}: no-status record stays open as today`);
    assert.deepEqual(noStatus.body.dealer_outstanding, [uuid], `${state}: outstanding kept without a closing ask`);
    const review = await h.postObj('record', {
      source: `manual-1947-${state}-review`, status: 'review',
    }, { oid });
    assert.equal(review.status, 200, JSON.stringify(review.body));
    assert.equal(review.body.status, 'review', `${state}: non-closing status applies as today`);
    assert.deepEqual(repo.getObjective(oid).extra.dealer_queue.outstanding, [uuid]);
  });
});

// NOT-1774 atomicity: invalid or conflicting dealer_queue assignments
// refuse the whole settlement (no partial children, links, evidence
// or parent move), at both submit and record. A normal done result
// that merely mentions UUIDs in prose carries no structured queue
// and still closes.
test('16 NOT-1774 invalid/conflicting dealer assignments cannot partially settle; prose UUID mentions still close', async () => {
  const h = await setup();
  try {
    const snapshot = (oid) => ({
      revision: h.repo.revision,
      parent: h.repo.getObjective(oid),
      children: h.children(oid).map((o) => ({ id: o.id, dealer_issue: o.dealer_issue, status: o.status })),
      evidence: h.evidence(oid),
    });
    const assertUnchanged = (oid, before, label) => {
      const after = snapshot(oid);
      assert.equal(after.revision, before.revision, `${label}: revision unchanged`);
      assert.equal(after.parent.status, before.parent.status, `${label}: parent status unchanged`);
      assert.equal(after.parent.version, before.parent.version, `${label}: parent version unchanged`);
      assert.deepEqual(after.children, before.children, `${label}: no partial children/links`);
      assert.deepEqual(after.evidence, before.evidence, `${label}: no evidence leaked`);
    };
    const seedCase = (oid, run, dealerQueue, over = {}) => {
      h.repo.upsertObjective(objective(oid, {
        lead: MARA_SESS, session: MARA_SESS, raised_in: MARA_SESS, ...over,
      }));
      h.repo.upsertAttempt(mkAttempt(`${oid}/A1`, run));
      h.storeResult({
        schema: 'agent-result/1', run, status: 'complete', summary: 'done with a bad queue',
        ledger: oid, outcome: 'done',
        leftovers: [{ title: 'Valid leftover one', id: `${oid}-one` }],
        dealer_queue: dealerQueue,
      });
    };
    const cases = [
      ['linear key is not a dealer UUID', {
        queued: ['NOT-1768'],
        assignments: [{ dealer_run: 'NOT-1768', objective_id: 'mara/OX1-one' }],
      }, 'mara/OX1', {}],
      ['duplicate dealer_run assignment', {
        queued: [QUEUE_UUIDS[0]],
        assignments: [
          { dealer_run: QUEUE_UUIDS[0], objective_id: 'mara/OX2-one' },
          { dealer_run: QUEUE_UUIDS[0], objective_id: 'mara/OX2-two' },
        ],
      }, 'mara/OX2', {}],
      ['assignment target does not resolve', {
        queued: [QUEUE_UUIDS[0]],
        assignments: [{ dealer_run: QUEUE_UUIDS[0], objective_id: 'mara/OX3-missing' }],
      }, 'mara/OX3', {}],
      ['assignment run not in reported queue', {
        queued: [QUEUE_UUIDS[1]],
        assignments: [{ dealer_run: QUEUE_UUIDS[0], objective_id: 'mara/OX4-one' }],
      }, 'mara/OX4', {}],
      ['target already carries a different dealer link', {
        queued: [QUEUE_UUIDS[0]],
        assignments: [{ dealer_run: QUEUE_UUIDS[0], objective_id: 'mara/OX5-one' }],
      }, 'mara/OX5', {}],
      ['target is already done', {
        queued: [QUEUE_UUIDS[0]],
        assignments: [{ dealer_run: QUEUE_UUIDS[0], objective_id: 'mara/OX6-one' }],
      }, 'mara/OX6', {}],
      ['same objective assigned to two passes', {
        queued: [QUEUE_UUIDS[0], QUEUE_UUIDS[1]],
        assignments: [
          { dealer_run: QUEUE_UUIDS[0], objective_id: 'mara/OX7-one' },
          { dealer_run: QUEUE_UUIDS[1], objective_id: 'mara/OX7-one' },
        ],
      }, 'mara/OX7', {}],
    ];
    let i = 0;
    for (const [label, dealerQueue, oid, over] of cases) {
      i += 1;
      const run = `run-x${i}`;
      seedCase(oid, run, dealerQueue, over);
      if (label.startsWith('target already')) {
        const target = h.repo.getObjective(`${oid}-one`)
          ?? objective(`${oid}-one`, {
            title: 'Valid leftover one', parent: oid, dealer_issue: 'NOT-9999', status: 'active',
          });
        h.repo.upsertObjective({ ...target, dealer_issue: 'NOT-9999' });
      }
      if (label.startsWith('target is already done')) {
        h.repo.upsertObjective(objective(`${oid}-one`, {
          title: 'Valid leftover one', parent: oid, status: 'done',
        }));
      }
      const before = snapshot(oid);
      const res = await h.postObj('record', { source: run }, { oid });
      assert.equal(res.status, 422, `${label}: ${JSON.stringify(res.body)}`);
      assert.equal(res.body.code, 'result_invalid', label);
      assert.match(res.body.field ?? '', /dealer_queue/, label);
      assertUnchanged(oid, before, label);
    }
    // Submit-time validation: a Linear key as dealer_run stores nothing.
    // The OpenAPI AgentResult component mirrors the canonical schema
    // (UUID patterns included), so the request boundary refuses it
    // with validation_failed before the handler runs; a bad queue
    // already stored is refused at settlement with result_invalid
    // (asserted above). Either way nothing is stored or settled.
    const badSubmit = await h.submit('run-x9', {
      schema: 'agent-result/1', run: 'run-x9', status: 'complete', summary: 'bad queue submit',
      ledger: 'mara/OX1', outcome: 'done',
      dealer_queue: { queued: ['NOT-1768'] },
    }, SIGNALS);
    assert.equal(badSubmit.status, 422, JSON.stringify(badSubmit.body));
    assert.equal(badSubmit.body.code, 'validation_failed');
    assert.match(badSubmit.body.field ?? '', /dealer_queue/);
    assert.equal(h.repo.getResult('run-x9'), null, 'invalid queue stores nothing at submit');
    // Normal no-queue path: prose UUID mentions bind nothing and close.
    h.repo.upsertObjective(objective('mara/OOK', {
      lead: MARA_SESS, session: MARA_SESS, raised_in: MARA_SESS,
    }));
    h.repo.upsertAttempt(mkAttempt('mara/OOK/A1', 'run-ok'));
    h.storeResult({
      schema: 'agent-result/1', run: 'run-ok', status: 'complete',
      summary: `Mentions ${QUEUE_UUIDS.join(' ')} and NOT-1768 in prose only`,
      ledger: 'mara/OOK', outcome: 'done',
      leftovers: [{ title: 'Plain leftover', id: 'mara/OOK-one' }],
    });
    const ok = await h.postObj('record', { source: 'run-ok' }, { oid: 'mara/OOK' });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.status, 'done', 'unrelated UUID mentions still close');
    const okParent = h.repo.getObjective('mara/OOK');
    assert.equal('dealer_queue' in (okParent.extra ?? {}), false, 'no queue recorded from prose');
    assert.equal(h.repo.getObjective('mara/OOK-one'), null, 'prose UUIDs bind nothing and no child is created');
  } finally { await h.svc.close(); }
});

// NOT-1774 repair round 2:
// (a) An incomplete reported queue cannot settle to ANY terminal
//     status: an explicit canceled record (not only done) keeps the
//     parent open, and a later record carrying no stored result for
//     its source cannot bypass the outstanding IDs persisted by the
//     first settlement. NOT-1947: that later explicit close against
//     persisted outstanding IDs with no Dealer signal now refuses
//     409 (dealer_issue_outstanding) and stores nothing, instead of
//     a silent 200 waiting.
// (b) A dealer_queue assignment may bind only a leftover of this
//     result (planned or linked) or a linked child of the recorded
//     parent — never an unrelated open objective. Binding to an
//     unrelated objective refuses the whole record atomically.
test('17 NOT-1774 unmapped queue blocks canceled and later no-result records; assignments cannot bind unrelated objectives', async () => {
  const h = await setup();
  try {
    // --- (a) explicit canceled with an unmapped structured queue ---
    h.repo.upsertObjective(objective('mara/OQC', {
      lead: MARA_SESS, session: MARA_SESS, raised_in: MARA_SESS,
    }));
    h.repo.upsertAttempt(mkAttempt('mara/OQC/A1', 'run-qc'));
    h.storeResult({
      schema: 'agent-result/1', run: 'run-qc', status: 'complete',
      summary: 'Done but the Dealer queue is unmapped',
      ledger: 'mara/OQC', outcome: 'done',
      leftovers: [{ title: 'Queued follow-up', id: 'mara/OQC-one' }],
      dealer_queue: { queued: [...QUEUE_UUIDS] },
    });
    const canceled = await h.postObj('record', {
      source: 'run-qc', status: 'canceled',
    }, { oid: 'mara/OQC' });
    assert.equal(canceled.status, 200, JSON.stringify(canceled.body));
    assert.equal(canceled.body.status, 'waiting', 'canceled cannot close a parent with an unmapped queue');
    assert.equal(canceled.body.waiting_on, 'other');
    assert.deepEqual(canceled.body.dealer_outstanding, QUEUE_UUIDS);
    assert.equal(h.repo.getObjective('mara/OQC').status, 'waiting', 'parent stays open in the store');
    assert.deepEqual(
      h.repo.getObjective('mara/OQC').extra.dealer_queue.outstanding, QUEUE_UUIDS,
      'outstanding IDs persisted for later records',
    );
    // --- (a2) later record without that stored result ---
    // NOT-1947: an explicit terminal ask against the persisted
    // outstanding IDs (none has a Dealer signal here) refuses 409
    // naming each UUID, and stores nothing.
    for (const terminal of ['canceled', 'done']) {
      const before = {
        revision: h.repo.revision,
        parent: structuredClone(h.repo.getObjective('mara/OQC')),
        evidence: h.evidence('mara/OQC'),
      };
      const later = await h.postObj('record', {
        source: 'manual-reconcile-no-result', status: terminal,
      }, { oid: 'mara/OQC' });
      assert.equal(later.status, 409, `${terminal}: ${JSON.stringify(later.body)}`);
      assert.equal(later.body.code, 'dealer_issue_outstanding');
      for (const uuid of QUEUE_UUIDS) {
        assert.ok(later.body.message.includes(uuid), `${terminal}: message lists ${uuid}`);
      }
      assert.match(later.body.message, /no Dealer signal/);
      assert.equal(h.repo.revision, before.revision, `${terminal}: refusal commits no revision move`);
      assert.deepEqual(h.repo.getObjective('mara/OQC'), before.parent, `${terminal}: parent unchanged`);
      assert.deepEqual(h.evidence('mara/OQC'), before.evidence, `${terminal}: no evidence written`);
      assert.equal(h.repo.getObjective('mara/OQC').status, 'waiting', `${terminal}: parent stays open in the store`);
      assert.deepEqual(
        h.repo.getObjective('mara/OQC').extra.dealer_queue.outstanding, QUEUE_UUIDS,
        `${terminal}: persisted outstanding IDs survive the refusal`,
      );
    }
    // --- (b) assignment to an unrelated open objective refuses ---
    h.repo.upsertObjective(objective('mara/OQU', {
      lead: MARA_SESS, session: MARA_SESS, raised_in: MARA_SESS,
    }));
    h.repo.upsertAttempt(mkAttempt('mara/OQU/A1', 'run-qu'));
    // An unrelated open objective: same leader, but neither a planned
    // or linked leftover of this result nor a child of the parent.
    h.repo.upsertObjective(objective('mara/UNRELATED', {
      title: 'Unrelated open work', parent: null, status: 'active',
      lead: MARA_SESS, session: MARA_SESS, raised_in: MARA_SESS,
    }));
    h.storeResult({
      schema: 'agent-result/1', run: 'run-qu', status: 'complete',
      summary: 'Done with a queue mapped at unrelated work',
      ledger: 'mara/OQU', outcome: 'done',
      leftovers: [{ title: 'Real leftover one', id: 'mara/OQU-one' }],
      dealer_queue: {
        queued: [QUEUE_UUIDS[0]],
        assignments: [{ dealer_run: QUEUE_UUIDS[0], objective_id: 'mara/UNRELATED' }],
      },
    });
    const before = {
      revision: h.repo.revision,
      parent: h.repo.getObjective('mara/OQU'),
      unrelated: h.repo.getObjective('mara/UNRELATED'),
      evidence: h.evidence('mara/OQU'),
    };
    const refused = await h.postObj('record', { source: 'run-qu' }, { oid: 'mara/OQU' });
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.equal(refused.body.code, 'result_invalid');
    assert.match(refused.body.field ?? '', /dealer_queue/);
    assert.equal(h.repo.revision, before.revision, 'refusal commits no revision move');
    const parentAfter = h.repo.getObjective('mara/OQU');
    assert.equal(parentAfter.status, before.parent.status, 'parent unchanged');
    assert.equal(parentAfter.version, before.parent.version, 'parent version unchanged');
    assert.equal(h.repo.getObjective('mara/OQU-one'), null, 'no partial leftover child created');
    const unrelatedAfter = h.repo.getObjective('mara/UNRELATED');
    assert.equal(unrelatedAfter.dealer_issue, null, 'unrelated objective not dealer-bound');
    assert.equal(unrelatedAfter.status, before.unrelated.status, 'unrelated objective status unchanged');
    assert.deepEqual(h.evidence('mara/OQU'), before.evidence, 'no evidence leaked');
  } finally { await h.svc.close(); }
});

// NOT-1917 (superseding the NOT-1774 ownership criterion): a
// different recorder recording a normal done result (no Dealer queue
// report anywhere) creates no leftover children at all, keeps the
// live parent's ownership exactly as stored, and leaves the four
// leftover titles readable for the leader to promote selectively.
test('18 NOT-1917 different recorder creates no children, keeps live parent lead/session, leftovers readable', async () => {
  const h = await setup();
  try {
    const PARENT = 'mara/2026-12-29-status-invariants-design';
    const CHAT = MARA_SESS;
    const DIFF = 'orca:side-recorder';
    h.repo.putSignal({
      kind: 'session', key: CHAT, leader: 'mara',
      body: { state: 'live' }, observed_at: NOW, version: 1, extra: {},
    });
    h.repo.putSignal({
      kind: 'session', key: DIFF, leader: 'mara',
      body: { state: 'live' }, observed_at: NOW, version: 1, extra: {},
    });
    h.repo.upsertObjective(objective(PARENT, {
      title: 'Status invariants design', session: CHAT, raised_in: CHAT, lead: CHAT,
    }));
    h.repo.upsertAttempt(mkAttempt(`${PARENT}/A1`, 'run-own18'));
    const TITLES = [
      'Release the status invariants',
      'Review the status invariants',
      'Clean up branches',
      'Repoint old tickets',
    ];
    h.storeResult({
      schema: 'agent-result/1', run: 'run-own18', status: 'complete',
      summary: 'Status invariants recorded with follow-ups',
      ledger: PARENT, outcome: 'done',
      leftovers: TITLES.map((title) => ({ title })),
    });
    const countBefore = h.repo.listObjectives().length;
    const rec = await h.postObj('record', { source: 'run-own18', session: DIFF }, { oid: PARENT });
    assert.equal(rec.status, 200, JSON.stringify(rec.body));
    // Direct assertions first: no children, parent ownership untouched.
    assert.equal(h.repo.listObjectives().length, countBefore, 'Objective count unchanged');
    const kids = h.children(PARENT).filter((k) => TITLES.includes(k.title));
    assert.equal(kids.length, 0, 'no leftover children created by the different recorder');
    const parent = h.repo.getObjective(PARENT);
    assert.equal(parent.lead, CHAT, 'parent lead stays the live owning chat, not the recorder');
    assert.equal(parent.session, CHAT, 'parent session stays main, not the recorder');
    assert.equal(parent.raised_in, CHAT, 'parent raised_in unchanged');
    assert.equal(rec.body.status, 'done', 'normal no-queue done result closes the parent');
    assert.deepEqual(rec.body.leftovers.map((l) => l.title), TITLES, 'all four titles readable on the record response');
    const ev = h.recordedEvents(PARENT).at(-1);
    assert.deepEqual(ev.body.leftovers.map((l) => l.title), TITLES, 'all four titles readable on the record event');
    for (const title of TITLES) {
      assert.ok(h.evidence(PARENT).some((l) => l.includes(`leftover not created: ${title}`)));
    }
    // No leftover objectives exist in the owning chat's work view.
    const work = await h.svc.request(
      'GET', `/v1/leaders/mara/work?session=${encodeURIComponent(CHAT)}`, { token: WRITE },
    );
    assert.equal(work.status, 200, JSON.stringify(work.body));
    assert.equal(
      work.body.objectives.filter((o) => TITLES.includes(o.title)).length, 0,
      'no leftover objectives in /work until the leader promotes one',
    );
  } finally { await h.svc.close(); }
});

// NOT-1774 repair round 3 (persisted outstanding + summary parsing):
// (a) A persisted outstanding UUID is cleared ONLY by an open tracker
//     that belongs to this parent (an open linked child carrying the
//     link, or a persisted assignment target still open with the
//     link). A link on an unrelated objective, or on any closed
//     objective, clears nothing — a later no-result done record still
//     cannot close the parent (NOT-1947: that explicit close refuses
//     409 naming every still-outstanding UUID and stores nothing).
// (b) The summary-only queue exception reads UUIDs only from the
//     queue-report sentence: a queue sentence naming no UUID followed
//     by an unrelated UUID in another sentence reports no queue and
//     settles normally.
test('19 NOT-1774 persisted outstanding cleared only by open parent tracker; summary queue reads only its own sentence', async () => {
  const h = await setup();
  try {
    const seedQueued = async (oid, run, queued) => {
      h.repo.upsertObjective(objective(oid, {
        lead: MARA_SESS, session: MARA_SESS, raised_in: MARA_SESS,
      }));
      h.repo.upsertAttempt(mkAttempt(`${oid}/A1`, run));
      h.storeResult({
        schema: 'agent-result/1', run, status: 'complete',
        summary: 'Done with an unmapped Dealer queue',
        ledger: oid, outcome: 'done',
        leftovers: [{ title: 'Queued follow-up', id: `${oid}-one` }],
        dealer_queue: { queued: [...queued] },
      });
      const rec = await h.postObj('record', { source: run }, { oid });
      assert.equal(rec.status, 200, JSON.stringify(rec.body));
      assert.equal(rec.body.status, 'waiting', `${oid}: unmapped queue keeps parent open`);
      assert.deepEqual(rec.body.dealer_outstanding, queued);
    };
    // --- (a) unrelated / closed links clear nothing ---
    await seedQueued('mara/OQA19', 'run-qa19', QUEUE_UUIDS);
    h.repo.upsertObjective(objective('mara/UNREL19', {
      title: 'Unrelated open work', parent: null, status: 'active',
      dealer_issue: QUEUE_UUIDS[0], lead: MARA_SESS, session: MARA_SESS, raised_in: MARA_SESS,
    }));
    h.repo.upsertObjective(objective('mara/OQA19-closed-child', {
      title: 'Closed child', parent: 'mara/OQA19', status: 'done',
      dealer_issue: QUEUE_UUIDS[1],
    }));
    h.repo.upsertObjective(objective('mara/CLOSED19', {
      title: 'Closed unrelated work', parent: null, status: 'done',
      dealer_issue: QUEUE_UUIDS[2],
    }));
    const beforeA19 = {
      revision: h.repo.revision,
      parent: structuredClone(h.repo.getObjective('mara/OQA19')),
    };
    const later = await h.postObj('record', {
      source: 'manual-no-result-19a', status: 'done',
    }, { oid: 'mara/OQA19' });
    assert.equal(later.status, 409, JSON.stringify(later.body));
    assert.equal(later.body.code, 'dealer_issue_outstanding');
    for (const uuid of QUEUE_UUIDS) {
      assert.ok(later.body.message.includes(uuid), `message lists ${uuid}: unrelated or closed dealer links clear no persisted outstanding UUID`);
    }
    assert.match(later.body.message, /no Dealer signal/);
    assert.equal(h.repo.revision, beforeA19.revision, 'refusal commits no revision move');
    assert.deepEqual(h.repo.getObjective('mara/OQA19'), beforeA19.parent, 'parent unchanged by the refusal');
    assert.equal(h.repo.getObjective('mara/OQA19').status, 'waiting', 'parent stays open in the store');
    assert.deepEqual(
      h.repo.getObjective('mara/OQA19').extra.dealer_queue.outstanding, QUEUE_UUIDS,
      'all three IDs still outstanding',
    );
    // --- (a2) an open linked child of this parent resolves its UUID only ---
    await seedQueued('mara/OQB19', 'run-qb19', QUEUE_UUIDS.slice(0, 2));
    h.repo.upsertObjective(objective('mara/OQB19-tracker', {
      title: 'Open tracker child', parent: 'mara/OQB19', status: 'active',
      dealer_issue: QUEUE_UUIDS[0],
    }));
    const laterB = await h.postObj('record', {
      source: 'manual-no-result-19b', status: 'done',
    }, { oid: 'mara/OQB19' });
    // NOT-1947: the explicit close refuses 409 naming only the
    // still-outstanding second UUID — the open tracker resolved
    // exactly its own UUID, so it is not a blocker.
    assert.equal(laterB.status, 409, JSON.stringify(laterB.body));
    assert.equal(laterB.body.code, 'dealer_issue_outstanding');
    assert.ok(laterB.body.message.includes(QUEUE_UUIDS[1]), 'message lists the unresolved UUID');
    assert.ok(!laterB.body.message.includes(QUEUE_UUIDS[0]), 'open parent-child tracker resolves exactly its own UUID');
    assert.equal(h.repo.getObjective('mara/OQB19').status, 'waiting', 'second UUID still outstanding keeps parent open');
    // A record asking for no closing status persists that resolution.
    const laterB2 = await h.postObj('record', {
      source: 'manual-no-result-19b2',
    }, { oid: 'mara/OQB19' });
    assert.equal(laterB2.status, 200, JSON.stringify(laterB2.body));
    assert.equal(laterB2.body.status, 'waiting', 'second UUID still outstanding keeps parent open');
    assert.deepEqual(
      laterB2.body.dealer_outstanding, [QUEUE_UUIDS[1]],
      'open parent-child tracker resolves exactly its own UUID',
    );
    // --- (b) queue sentence without UUIDs; unrelated UUID elsewhere ---
    const UNRELATED_RUN = '11111111-2222-4333-8444-555555555555';
    h.repo.upsertObjective(objective('mara/OQC19', {
      lead: MARA_SESS, session: MARA_SESS, raised_in: MARA_SESS,
    }));
    h.repo.upsertAttempt(mkAttempt('mara/OQC19/A1', 'run-qc19'));
    h.storeResult({
      schema: 'agent-result/1', run: 'run-qc19', status: 'complete',
      summary: `Work done. Queued Dealer passes: see notes. Background run ${UNRELATED_RUN} was mentioned earlier.`,
      ledger: 'mara/OQC19', outcome: 'done',
      leftovers: [{ title: 'Plain leftover', id: 'mara/OQC19-one' }],
    });
    const recC = await h.postObj('record', { source: 'run-qc19' }, { oid: 'mara/OQC19' });
    assert.equal(recC.status, 200, JSON.stringify(recC.body));
    assert.equal(recC.body.status, 'done', 'UUID outside the queue-report sentence reports no queue');
    assert.equal('dealer_queue' in h.repo.getObjective('mara/OQC19').extra, false, 'no queue persisted from the stray UUID');
    assert.equal(h.repo.getObjective('mara/OQC19-one'), null, 'stray UUID binds nothing and no child is created');
    // --- (b2) positive control: UUIDs inside the queue sentence still count ---
    h.repo.upsertObjective(objective('mara/OQD19', {
      lead: MARA_SESS, session: MARA_SESS, raised_in: MARA_SESS,
    }));
    h.repo.upsertAttempt(mkAttempt('mara/OQD19/A1', 'run-qd19'));
    h.storeResult({
      schema: 'agent-result/1', run: 'run-qd19', status: 'complete',
      summary: `Work done. Queued Dealer passes: ${QUEUE_UUIDS[0]}, ${QUEUE_UUIDS[1]}.`,
      ledger: 'mara/OQD19', outcome: 'done',
      leftovers: [{ title: 'Plain leftover', id: 'mara/OQD19-one' }],
    });
    const recD = await h.postObj('record', { source: 'run-qd19' }, { oid: 'mara/OQD19' });
    assert.equal(recD.status, 200, JSON.stringify(recD.body));
    assert.equal(recD.body.status, 'waiting', 'UUIDs in the queue-report sentence stay outstanding');
    assert.deepEqual(recD.body.dealer_outstanding, QUEUE_UUIDS.slice(0, 2));
    // --- (b3) newline variant: the queue-report window also ends at a
    //     newline, so a UUID on the next line (in a sentence ending
    //     later) is an ordinary mention, not a reported queue ---
    h.repo.upsertObjective(objective('mara/OQE19', {
      lead: MARA_SESS, session: MARA_SESS, raised_in: MARA_SESS,
    }));
    h.repo.upsertAttempt(mkAttempt('mara/OQE19/A1', 'run-qe19'));
    h.storeResult({
      schema: 'agent-result/1', run: 'run-qe19', status: 'complete',
      summary: `Work done. Queued Dealer passes: see notes\nBackground run ${UNRELATED_RUN} was mentioned earlier.`,
      ledger: 'mara/OQE19', outcome: 'done',
      leftovers: [{ title: 'Plain leftover', id: 'mara/OQE19-one' }],
    });
    const recE = await h.postObj('record', { source: 'run-qe19' }, { oid: 'mara/OQE19' });
    assert.equal(recE.status, 200, JSON.stringify(recE.body));
    assert.equal(recE.body.status, 'done', 'UUID after a newline spill reports no queue');
    assert.equal('dealer_queue' in h.repo.getObjective('mara/OQE19').extra, false, 'no queue persisted from the next-line UUID');
    assert.equal(h.repo.getObjective('mara/OQE19-one'), null, 'next-line UUID binds nothing and no child is created');
  } finally { await h.svc.close(); }
});

// NOT-1774 repair round 4:
// (a) Case variants of one Dealer UUID are the same pass everywhere:
//     duplicate detection (queued list and assignments) and
//     existing-link conflict checks compare UUIDs case-insensitively,
//     so one pass can never bind two objectives — and a target already
//     carrying the same UUID in another case is the same link, not a
//     conflicting one.
// (b) A planned leftover id that collides with an existing objective
//     belonging to a different parent is refused wholesale, even when
//     the titles match: the unrelated objective can never become an
//     eligible assignment target through the plan.
test('20 NOT-1774 dealer UUID case variants are one pass; planned leftover id cannot bind an unrelated objective', async () => {
  const h = await setup();
  try {
    const UPPER0 = QUEUE_UUIDS[0].toUpperCase();
    const seedParent = (oid, run, over = {}) => {
      h.repo.upsertObjective(objective(oid, {
        lead: MARA_SESS, session: MARA_SESS, raised_in: MARA_SESS, ...over,
      }));
      h.repo.upsertAttempt(mkAttempt(`${oid}/A1`, run));
    };
    const snapshot = (oid, extraIds = []) => ({
      revision: h.repo.revision,
      parent: h.repo.getObjective(oid),
      extras: extraIds.map((id) => h.repo.getObjective(id) ?? null),
      evidence: h.evidence(oid),
    });
    const assertUnchanged = (oid, before, extraIds, label) => {
      assert.equal(h.repo.revision, before.revision, `${label}: revision unchanged`);
      const parent = h.repo.getObjective(oid);
      assert.equal(parent.status, before.parent.status, `${label}: parent status unchanged`);
      assert.equal(parent.version, before.parent.version, `${label}: parent version unchanged`);
      extraIds.forEach((id, i) => {
        assert.deepEqual(h.repo.getObjective(id) ?? null, before.extras[i], `${label}: ${id} unchanged`);
      });
      assert.deepEqual(h.evidence(oid), before.evidence, `${label}: no evidence leaked`);
    };
    // --- (a1) lowercase + uppercase spellings of one UUID in the
    //     queue and assignments refuse as a duplicate, atomically ---
    seedParent('mara/OX20A', 'run-x20a');
    h.storeResult({
      schema: 'agent-result/1', run: 'run-x20a', status: 'complete',
      summary: 'Done with a case-variant duplicated queue',
      ledger: 'mara/OX20A', outcome: 'done',
      leftovers: [
        { title: 'Valid leftover one', id: 'mara/OX20A-one' },
        { title: 'Valid leftover two', id: 'mara/OX20A-two' },
      ],
      dealer_queue: {
        queued: [QUEUE_UUIDS[0], UPPER0],
        assignments: [
          { dealer_run: QUEUE_UUIDS[0], objective_id: 'mara/OX20A-one' },
          { dealer_run: UPPER0, objective_id: 'mara/OX20A-two' },
        ],
      },
    });
    const beforeA = snapshot('mara/OX20A', ['mara/OX20A-one', 'mara/OX20A-two']);
    const resA = await h.postObj('record', { source: 'run-x20a' }, { oid: 'mara/OX20A' });
    assert.equal(resA.status, 422, JSON.stringify(resA.body));
    assert.equal(resA.body.code, 'result_invalid');
    assert.match(resA.body.field ?? '', /dealer_queue/);
    assertUnchanged('mara/OX20A', beforeA, ['mara/OX20A-one', 'mara/OX20A-two'], 'case-variant duplicate');
    // --- (a2) an existing objective already carrying the uppercase
    //     spelling blocks binding the lowercase spelling elsewhere ---
    seedParent('mara/OX20B', 'run-x20b');
    h.repo.upsertObjective(objective('mara/OX20B-tracker', {
      title: 'Existing tracker', parent: 'mara/OX20B', status: 'active',
      dealer_issue: UPPER0,
    }));
    h.storeResult({
      schema: 'agent-result/1', run: 'run-x20b', status: 'complete',
      summary: 'Done with a queue already linked elsewhere',
      ledger: 'mara/OX20B', outcome: 'done',
      leftovers: [{ title: 'Valid leftover one', id: 'mara/OX20B-one' }],
      dealer_queue: {
        queued: [QUEUE_UUIDS[0]],
        assignments: [{ dealer_run: QUEUE_UUIDS[0], objective_id: 'mara/OX20B-one' }],
      },
    });
    const beforeB = snapshot('mara/OX20B', ['mara/OX20B-tracker', 'mara/OX20B-one']);
    const resB = await h.postObj('record', { source: 'run-x20b' }, { oid: 'mara/OX20B' });
    assert.equal(resB.status, 422, JSON.stringify(resB.body));
    assert.equal(resB.body.code, 'result_invalid');
    assert.match(resB.body.field ?? '', /dealer_queue/);
    assertUnchanged('mara/OX20B', beforeB, ['mara/OX20B-tracker', 'mara/OX20B-one'], 'case-variant existing link');
    // --- (a3) positive control: a target already carrying the same
    //     UUID in another case is the same link and binds normally ---
    seedParent('mara/OX20D', 'run-x20d');
    h.repo.upsertObjective(objective('mara/OX20D-tracker', {
      title: 'Existing tracker', parent: 'mara/OX20D', status: 'active',
      dealer_issue: QUEUE_UUIDS[1].toUpperCase(),
    }));
    h.storeResult({
      schema: 'agent-result/1', run: 'run-x20d', status: 'complete',
      summary: 'Done with the pass mapped to its existing tracker',
      ledger: 'mara/OX20D', outcome: 'done',
      leftovers: [{ title: 'Existing tracker', link: 'mara/OX20D-tracker' }],
      dealer_queue: {
        queued: [QUEUE_UUIDS[1]],
        assignments: [{ dealer_run: QUEUE_UUIDS[1], objective_id: 'mara/OX20D-tracker' }],
      },
    });
    const resD = await h.postObj('record', { source: 'run-x20d' }, { oid: 'mara/OX20D' });
    assert.equal(resD.status, 200, JSON.stringify(resD.body));
    assert.equal(resD.body.status, 'done', 'same UUID in another case is the same pass');
    const trackerD = h.repo.getObjective('mara/OX20D-tracker');
    assert.equal(trackerD.dealer_issue.toLowerCase(), QUEUE_UUIDS[1], 'tracker carries the pass');
    assert.equal(trackerD.status, 'waiting', 'tracker is the open waiting tracker');
    // --- (b) planned leftover id colliding with an unrelated existing
    //     objective (same leader/title, different parent) refuses ---
    seedParent('mara/OX20C', 'run-x20c');
    h.repo.upsertObjective(objective('mara/UNREL20', {
      title: 'Colliding leftover', parent: 'mara/OTHER20', status: 'active',
      lead: MARA_SESS, session: MARA_SESS, raised_in: MARA_SESS,
    }));
    h.storeResult({
      schema: 'agent-result/1', run: 'run-x20c', status: 'complete',
      summary: 'Done with a queue mapped at a colliding leftover id',
      ledger: 'mara/OX20C', outcome: 'done',
      leftovers: [{ title: 'Colliding leftover', id: 'mara/UNREL20' }],
      dealer_queue: {
        queued: [QUEUE_UUIDS[0]],
        assignments: [{ dealer_run: QUEUE_UUIDS[0], objective_id: 'mara/UNREL20' }],
      },
    });
    const beforeC = snapshot('mara/OX20C', ['mara/UNREL20']);
    const resC = await h.postObj('record', { source: 'run-x20c' }, { oid: 'mara/OX20C' });
    assert.ok([409, 422].includes(resC.status), JSON.stringify(resC.body));
    assert.match(resC.body.code ?? '', /key_conflict|result_invalid/);
    assertUnchanged('mara/OX20C', beforeC, ['mara/UNREL20'], 'planned-id collision');
    assert.equal(h.repo.getObjective('mara/UNREL20').dealer_issue, null, 'unrelated objective not dealer-bound');
  } finally { await h.svc.close(); }
});

// NOT-1917 (AC1): recording creates NO objectives from result
// leftovers or flagged scratch — pending (run-end) or current
// (record body). Both leftover entries survive readably on the
// record event, the evidence and the intact stored result, across
// a replayed record; explicit links are preserved.
test('21 NOT-1917 record creates no children from leftovers or pending/current scratch; entries survive on event, evidence and result', async () => {
  const h = await setup();
  try {
    h.repo.upsertObjective(objective('mara/O1917'));
    h.repo.upsertAttempt(mkAttempt('mara/O1917/A1', 'run-1917'));
    // An explicitly linked, pre-existing objective named by a leftover.
    h.repo.upsertObjective(objective('mara/O1917-linked', {
      title: 'Linked tracker', parent: 'mara/O1917', status: 'active',
    }));
    const end = await h.postObj('run-end', {
      run: 'run-1917', state: 'complete',
      scratch_flagged: ['tmp/pending.txt', 'tmp/keep.txt'],
    }, { oid: 'mara/O1917' });
    assert.equal(end.status, 200, JSON.stringify(end.body));
    const originalLeftovers = [
      { title: 'First leftover', why: 'because one' },
      { title: 'Second leftover', reason: 'because two', id: 'mara/O1917-second' },
      { title: 'Linked leftover', link: 'mara/O1917-linked' },
    ];
    h.storeResult(agentResult({
      run: 'run-1917', ledger: 'mara/O1917', outcome: 'done', status: 'complete',
      leftovers: originalLeftovers, kept: ['tmp/keep.txt'],
    }));
    const countBefore = h.repo.listObjectives().length;
    const body = { source: 'run-1917', scratch_flagged: ['tmp/current.txt'] };
    const responses = [];
    for (let i = 0; i < 2; i += 1) {
      const res = await h.postObj('record', body, { oid: 'mara/O1917' });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      responses.push(res);
      assert.deepEqual(res.body.created_children, [], 'record creates no children');
      assert.deepEqual(res.body.children, [], 'record plans no children');
      assert.equal(res.body.leftovers.length, 3, 'all three leftover entries ride the response');
    }
    assert.deepEqual(
      responses[0].body.scratch_flagged, ['tmp/pending.txt', 'tmp/current.txt'],
      'first record: pending (run-end) and current (record body) unkept scratch survive; kept path excluded',
    );
    assert.deepEqual(
      responses[1].body.scratch_flagged, ['tmp/pending.txt', 'tmp/current.txt'],
      'replay on the now-done objective is a no-op (NOT-1930): scratch reads from the close last_record',
    );
    assert.equal(h.repo.listObjectives().length, countBefore, 'Objective count unchanged by recording twice');
    assert.deepEqual(
      h.children('mara/O1917').map((c) => c.id), ['mara/O1917-linked'],
      'only the pre-existing linked objective exists; no children were created',
    );
    assert.equal(h.repo.getObjective('mara/O1917-second'), null, 'proposed leftover id was not created');
    // Event read-back: titles and reasons readable on the record event.
    // Exactly one event: the replay lands on the now-done objective and
    // settlement writes nothing there (NOT-1930).
    const events = h.recordedEvents('mara/O1917');
    assert.equal(events.length, 1, 'one record event; replay on closed is a no-op');
    const evBody = events[events.length - 1].body;
    assert.deepEqual(
      evBody.leftovers.map((l) => [l.title, l.reason]),
      [['First leftover', 'because one'], ['Second leftover', 'because two'], ['Linked leftover', null]],
      'event carries both leftover titles with their reasons',
    );
    assert.equal(evBody.leftovers[2].link, 'mara/O1917-linked', 'explicit link preserved on the event');
    assert.deepEqual(
      evBody.scratch_flagged, ['tmp/pending.txt', 'tmp/current.txt'],
      'record event carries the pending and current scratch paths',
    );
    // Evidence read-back: one readable line per entry, exactly once.
    const lines = h.evidence('mara/O1917');
    for (const needle of ['First leftover', 'because one', 'Second leftover', 'because two', 'tmp/pending.txt', 'tmp/current.txt']) {
      assert.equal(lines.filter((l) => l.includes(needle)).length, 1, `evidence carries ${needle} exactly once`);
    }
    assert.equal(lines.some((l) => l.includes('tmp/keep.txt')), false, 'kept scratch path is not reported');
    // The parent retains the same readable summary in extra.
    const lastRecord = h.repo.getObjective('mara/O1917').extra.last_record;
    assert.deepEqual(lastRecord.leftovers.map((l) => l.title), ['First leftover', 'Second leftover', 'Linked leftover']);
    assert.deepEqual(lastRecord.scratch_flagged, ['tmp/pending.txt', 'tmp/current.txt'], 'last_record retains the closing record scratch');
    // The original result is intact and still readable verbatim.
    const got = await h.svc.request('GET', '/v1/runs/run-1917/result', { token: READ });
    assert.equal(got.status, 200, JSON.stringify(got.body));
    assert.deepEqual(got.body.result.leftovers, originalLeftovers, 'stored result leftovers unchanged');
    assert.deepEqual(got.body.result.kept, ['tmp/keep.txt']);
  } finally { await h.svc.close(); }
});

// NOT-1917 (AC2): explicit existing Dealer assignments still bind
// (preserving the target's ownership); dangling assignments to
// not-yet-created leftover ids refuse the whole record; done
// grading/warning and blocked (unmapped-queue) closes are unchanged.
test('22 NOT-1917 explicit existing Dealer assignment binds, dangling assignment refuses, grades and blocked closes unchanged', async () => {
  const h = await setup();
  try {
    const UUID_A = QUEUE_UUIDS[0];
    const UUID_B = QUEUE_UUIDS[1];
    const UUID_C = QUEUE_UUIDS[2];
    // --- valid binding to an existing linked child ---
    h.repo.upsertObjective(objective('mara/O1918', {
      lead: MARA_SESS, session: MARA_SESS, raised_in: MARA_SESS,
    }));
    h.repo.upsertAttempt(mkAttempt('mara/O1918/A1', 'run-1918'));
    h.repo.upsertObjective(objective('mara/O1918-tracker', {
      title: 'Existing tracker', parent: 'mara/O1918', status: 'active',
      session: JIN_SESS, raised_in: JIN_SESS, lead: JIN_SESS,
    }));
    h.storeResult({
      schema: 'agent-result/1', run: 'run-1918', status: 'complete',
      summary: 'Done with the pass mapped to existing work',
      ledger: 'mara/O1918', outcome: 'done',
      leftovers: [{ title: 'Tracked follow-up', link: 'mara/O1918-tracker' }],
      dealer_queue: {
        queued: [UUID_A],
        assignments: [{ dealer_run: UUID_A, objective_id: 'mara/O1918-tracker' }],
      },
    });
    const countBeforeBind = h.repo.listObjectives().length;
    const bound = await h.postObj('record', { source: 'run-1918' }, { oid: 'mara/O1918' });
    assert.equal(bound.status, 200, JSON.stringify(bound.body));
    assert.equal(bound.body.status, 'done', 'complete mapping lets the parent close');
    assert.deepEqual(bound.body.dealer_outstanding, []);
    assert.equal(h.repo.listObjectives().length, countBeforeBind, 'binding creates no objective');
    const tracker = h.repo.getObjective('mara/O1918-tracker');
    assert.equal(tracker.dealer_issue, UUID_A, 'existing target carries the Dealer link');
    assert.equal(tracker.status, 'waiting');
    assert.equal(tracker.waiting_on, 'other');
    assert.equal(tracker.lead, JIN_SESS, 'bound target ownership preserved');
    assert.equal(tracker.session, JIN_SESS);
    assert.equal(tracker.raised_in, JIN_SESS);
    // --- dangling assignment: target is only a proposed leftover id ---
    h.repo.upsertObjective(objective('mara/O1919', {
      lead: MARA_SESS, session: MARA_SESS, raised_in: MARA_SESS,
    }));
    h.repo.upsertAttempt(mkAttempt('mara/O1919/A1', 'run-1919'));
    h.storeResult({
      schema: 'agent-result/1', run: 'run-1919', status: 'complete',
      summary: 'Done with a dangling pass mapping',
      ledger: 'mara/O1919', outcome: 'done',
      leftovers: [{ title: 'Dangling follow-up', id: 'mara/O1919-dangling' }],
      dealer_queue: {
        queued: [UUID_B],
        assignments: [{ dealer_run: UUID_B, objective_id: 'mara/O1919-dangling' }],
      },
    });
    const beforeDangling = {
      revision: h.repo.revision,
      parent: h.repo.getObjective('mara/O1919'),
      evidence: h.evidence('mara/O1919'),
      count: h.repo.listObjectives().length,
    };
    const dangling = await h.postObj('record', { source: 'run-1919' }, { oid: 'mara/O1919' });
    assert.equal(dangling.status, 422, JSON.stringify(dangling.body));
    assert.equal(dangling.body.code, 'result_invalid');
    assert.match(dangling.body.field ?? '', /dealer_queue\/assignments\/0\/objective_id/);
    assert.equal(h.repo.revision, beforeDangling.revision, 'dangling refusal commits nothing');
    assert.deepEqual(h.repo.getObjective('mara/O1919'), beforeDangling.parent, 'parent unchanged');
    assert.equal(h.repo.listObjectives().length, beforeDangling.count, 'no objective created');
    assert.equal(h.repo.getObjective('mara/O1919-dangling'), null);
    assert.deepEqual(h.evidence('mara/O1919'), beforeDangling.evidence, 'no evidence leaked');
    // --- done grade unchanged: unmet file grade closes with warning, no child ---
    h.repo.upsertObjective(objective('mara/O1920', { done_tier: 'file', done_check: 'output exists' }));
    h.repo.upsertAttempt(mkAttempt('mara/O1920/A1', 'run-1920'));
    h.storeResult(agentResult({
      run: 'run-1920', ledger: 'mara/O1920',
      leftovers: [{ title: 'Graded leftover', why: 'still open' }],
    }));
    const graded = await h.postObj('record', {
      source: 'run-1920', status: 'done', probes: [{ file_exists: false }],
    }, { oid: 'mara/O1920' });
    assert.equal(graded.status, 200, JSON.stringify(graded.body));
    assert.equal(graded.body.status, 'done', 'unmet done grade still closes');
    assert.match(graded.body.warning, /checked and false/);
    assert.equal(graded.body.done_check_grade.state, 'unmet');
    assert.equal(h.repo.getObjective('mara/O1920').status, 'done');
    assert.equal(h.repo.getObjective('mara/O1920').extra.done_grades?.['run-1920']?.state, 'unmet');
    assert.deepEqual(h.children('mara/O1920'), [], 'graded record creates no leftover child');
    assert.ok(h.evidence('mara/O1920').some((l) => l.includes('Graded leftover') && l.includes('still open')));
    // --- blocked close unchanged: unmapped queue cannot settle terminal ---
    h.repo.upsertObjective(objective('mara/O1921', {
      lead: MARA_SESS, session: MARA_SESS, raised_in: MARA_SESS,
    }));
    h.repo.upsertAttempt(mkAttempt('mara/O1921/A1', 'run-1921'));
    h.storeResult({
      schema: 'agent-result/1', run: 'run-1921', status: 'complete',
      summary: 'Done but the queue is unmapped',
      ledger: 'mara/O1921', outcome: 'done',
      leftovers: [{ title: 'Blocked leftover' }],
      dealer_queue: { queued: [UUID_C] },
    });
    const blocked = await h.postObj('record', {
      source: 'run-1921', status: 'canceled',
    }, { oid: 'mara/O1921' });
    assert.equal(blocked.status, 200, JSON.stringify(blocked.body));
    assert.equal(blocked.body.status, 'waiting', 'unmapped queue still blocks a terminal close');
    assert.equal(blocked.body.waiting_on, 'other');
    assert.deepEqual(blocked.body.dealer_outstanding, [UUID_C]);
    assert.deepEqual(h.children('mara/O1921'), [], 'blocked record creates no child');
    assert.ok(h.evidence('mara/O1921').some((l) => l.includes('Blocked leftover')));
  } finally { await h.svc.close(); }
});

// NOT-1919 + NOT-1917: routing resolves the nonempty Quest lead
// first. Recording a parent whose Objective lead is B creates no
// follow-up (NOT-1917); the leader promotes the leftover
// explicitly as B, and work/attempt routing still delivers it to
// the Quest lead A (raised_in keeps B's provenance). A versioned
// Quest-lead change to C moves the next work and the returned
// completion to C without rewriting any Objective lead, and B can
// still act (record a completion) because ownership only selects
// delivery/display.
test('23 NOT-1919 Quest lead routes promoted follow-ups; versioned change moves work and completion to C while B can still record', async () => {
  const h = await setup();
  try {
    const A = 'claude:quest-a';
    const B = 'claude:obj-b';
    const C = 'claude:quest-c';
    const MAIN1919 = 'claude:main-1919';
    for (const [k, body] of [
      [A, { state: 'live' }], [B, { state: 'live' }], [C, { state: 'live' }],
      [MAIN1919, { state: 'live', main: true }],
    ]) {
      h.repo.putSignal({
        kind: 'session', key: k, leader: 'mara', body,
        observed_at: NOW, version: 1, extra: {},
      });
    }
    h.repo.upsertQuest(quest('mara/G1/Q1', { lead: A }));
    const parent = 'mara/O1919P';
    const doneId = 'mara/O1919D';
    h.repo.upsertObjective(objective(parent, {
      title: 'Parent recorded under quest lead', lead: B, session: B, raised_in: B,
      waiting_on: 'run',
    }));
    h.repo.upsertAttempt(mkAttempt(`${parent}/A1`, 'run-1919p', { state: 'accepted' }));
    h.storeResult(agentResult({
      run: 'run-1919p', ledger: parent, outcome: 'done',
      leftovers: [{ title: 'Follow-up routed by quest lead' }],
    }), 'run-1919p');
    h.repo.upsertObjective(objective(doneId, {
      title: 'Completion returned under quest lead', lead: B, session: B, raised_in: B,
      waiting_on: 'run',
    }));
    h.repo.upsertAttempt(mkAttempt(`${doneId}/A1`, 'run-1919d', { state: 'accepted' }));
    h.storeResult(agentResult({
      run: 'run-1919d', ledger: doneId, outcome: 'done', summary: 'completion done',
    }), 'run-1919d');
    const end = await h.postObj('run-end', { run: 'run-1919d', state: 'complete' },
      { oid: doneId, token: SIGNALS });
    assert.equal(end.status, 200, JSON.stringify(end.body));

    const workAs = async (s) => {
      const r = await h.svc.request('GET',
        `/v1/leaders/mara/work?session=${encodeURIComponent(s)}`, { token: WRITE });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      return r.body;
    };
    const cand = (w, id) => w.candidates.some((x) => x.objective_id === id);
    const returned = (w, id) => (w.returned ?? []).some((x) => x.id === id);

    // B records the parent; recording creates no follow-up
    // (NOT-1917) — the leftover survives only as readable evidence.
    const rec = await h.postObj('record', { source: 'run-1919p', session: B }, { oid: parent });
    assert.equal(rec.status, 200, JSON.stringify(rec.body));
    assert.equal(rec.body.status, 'done');
    assert.deepEqual(rec.body.created_children, [], 'record creates no children');
    assert.deepEqual(h.children(parent), [], 'no settlement follow-up created by record');
    assert.ok(h.evidence(parent).some((l) => l.includes('Follow-up routed by quest lead')),
      'leftover stays readable on the parent evidence');
    // The leader promotes it selectively through the real explicit
    // create path, as B (the recording chat).
    const promoted = await h.svc.request('POST', '/v1/leaders/mara/objectives', {
      body: {
        form: 'leftover', title: 'Follow-up routed by quest lead',
        parent, session: B, lead: B,
      },
      token: WRITE,
      headers: { 'Idempotency-Key': h.key('promote1919') },
    });
    assert.equal(promoted.status, 201, JSON.stringify(promoted.body));
    const kids = h.children(parent);
    assert.equal(kids.length, 1, 'one promoted follow-up exists');
    const kid = kids[0];
    assert.equal(kid.id, promoted.body.id);
    assert.equal(kid.lead, B, 'explicit promotion stamps the promoting chat lead');
    assert.equal(kid.session, B, 'explicit promotion stamps the promoting chat session');
    assert.equal(kid.raised_in, B, 'raised_in keeps the promoting chat provenance');
    assert.equal(h.repo.getObjective(parent).lead, B, 'parent Objective lead unchanged');

    for (const s of [A, B, C, MAIN1919]) {
      const w = await workAs(s);
      assert.equal(cand(w, kid.id), s === A, `follow-up candidate for ${s}`);
      assert.equal(returned(w, doneId), s === A, `completion returned for ${s}`);
    }

    // Stale version refuses overwrite; fresh If-Match moves routing.
    const setLead = (lead, version) => h.svc.request(
      'POST', '/v1/leaders/mara/quests/mara/G1/Q1/update', {
        body: { lead, session: C }, token: WRITE,
        headers: { 'Idempotency-Key': h.key('lead1919'), 'If-Match': String(version) },
      },
    );
    const stale = await setLead(C, 99);
    assert.equal(stale.status, 409, JSON.stringify(stale.body));
    assert.equal(stale.body.code, 'version_conflict');
    assert.equal(h.repo.getQuest('mara/G1/Q1').lead, A, 'stale version leaves Quest lead at A');
    const fresh = await setLead(C, h.repo.getQuest('mara/G1/Q1').version);
    assert.equal(fresh.status, 200, JSON.stringify(fresh.body));
    assert.equal(fresh.body.lead, C);
    assert.equal(h.repo.getObjective(kid.id).lead, B, 'promoted follow-up Objective lead not rewritten');
    assert.equal(h.repo.getObjective(doneId).lead, B, 'completion Objective lead not rewritten');

    for (const s of [A, B, C, MAIN1919]) {
      const w = await workAs(s);
      assert.equal(cand(w, kid.id), s === C, `after change follow-up candidate for ${s}`);
      assert.equal(returned(w, doneId), s === C, `after change completion returned for ${s}`);
    }

    // Dispatch is not gated by the Quest-lead route (NOT-1984): B's
    // manual claim succeeds and leaves the lead at C; C's automatic
    // admission then meets B's unresolved attempt, named in the
    // refusal. (The promoted follow-up carries no action_class, so
    // the manual claim is the dispatch path exercised here.)
    const otherLaunch = await h.svc.request('POST',
      `/v1/leaders/mara/objectives/${kid.id}/claim`, {
        body: { session: B }, token: WRITE,
        headers: {
          'Idempotency-Key': h.key('att1919'),
          'If-Match': String(h.repo.getObjective(kid.id).version),
        },
      });
    assert.equal(otherLaunch.status, 200, JSON.stringify(otherLaunch.body));
    assert.equal(h.repo.getQuest('mara/G1/Q1').lead, C, 'non-routed dispatch leaves the Quest lead unchanged');
    const claimed = await h.svc.request('POST',
      `/v1/leaders/mara/objectives/${kid.id}/attempts`, {
        body: { session: C }, token: WRITE,
        headers: {
          'Idempotency-Key': h.key('claim1919'),
          'If-Match': String(h.repo.getObjective(kid.id).version),
        },
      });
    assert.equal(claimed.status, 409, JSON.stringify(claimed.body));
    assert.equal(claimed.body.code, 'attempt_unresolved');
    assert.ok(claimed.body.message.includes(otherLaunch.body.attempt_id), claimed.body.message);

    // B can still act: settlement recording is not gated by ownership.
    const bRec = await h.postObj('record', { source: 'run-1919d', session: B }, { oid: doneId });
    assert.equal(bRec.status, 200, JSON.stringify(bRec.body));
    assert.equal(bRec.body.status, 'done', 'B records the completion despite Quest-lead routing to C');
    assert.deepEqual(h.repo.getObjective(doneId).extra.recorded_sources, ['run-1919d']);
  } finally { await h.svc.close(); }
});

// NOT-1917 (repair): two leftovers sharing a proposed id — explicitly,
// or implicitly via the same title slug — must both survive in the
// record evidence. Deduping on the proposed id dropped the second
// entry (and its distinct reason) from the response, the
// objective.recorded event, the evidence lines and last_record.
test('24 NOT-1917 leftovers sharing a proposed id or title both survive record evidence with distinct reasons', async () => {
  const h = await setup();
  try {
    h.repo.upsertObjective(objective('mara/O1923'));
    h.repo.upsertAttempt(mkAttempt('mara/O1923/A1', 'run-1923'));
    const originalLeftovers = [
      { title: 'Shared proposal one', id: 'mara/O1923-shared', reason: 'because alpha' },
      { title: 'Shared proposal two', id: 'mara/O1923-shared', reason: 'because beta' },
      { title: 'Duplicate title leftover', reason: 'title reason one' },
      { title: 'Duplicate title leftover', reason: 'title reason two' },
    ];
    h.storeResult(agentResult({
      run: 'run-1923', ledger: 'mara/O1923', outcome: 'done', status: 'complete',
      leftovers: originalLeftovers,
    }));
    const countBefore = h.repo.listObjectives().length;
    const expected = [
      ['Shared proposal one', 'mara/O1923-shared', 'because alpha'],
      ['Shared proposal two', 'mara/O1923-shared', 'because beta'],
      ['Duplicate title leftover', 'mara/O1923-duplicate-title-leftover', 'title reason one'],
      ['Duplicate title leftover', 'mara/O1923-duplicate-title-leftover', 'title reason two'],
    ];
    const summarize = (entries) => entries.map((l) => [l.title, l.proposed_id, l.reason]);
    for (let i = 0; i < 2; i += 1) {
      const res = await h.postObj('record', { source: 'run-1923' }, { oid: 'mara/O1923' });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.deepEqual(res.body.created_children, [], 'record creates no children');
      assert.deepEqual(
        summarize(res.body.leftovers ?? []), expected,
        'response keeps every leftover entry, including shared proposed ids/titles with distinct reasons',
      );
    }
    assert.equal(h.repo.listObjectives().length, countBefore, 'Objective count unchanged by recording twice');
    assert.deepEqual(h.children('mara/O1923'), [], 'no children were created');
    assert.equal(h.repo.getObjective('mara/O1923-shared'), null, 'shared proposed id was not created');
    // Event read-back and last_record carry the same four entries.
    // Exactly one event: the replay lands on the now-done objective
    // and settlement writes nothing there (NOT-1930).
    const events = h.recordedEvents('mara/O1923');
    assert.equal(events.length, 1, 'one record event; replay on closed is a no-op');
    for (const ev of events) {
      assert.deepEqual(summarize(ev.body.leftovers), expected, 'record event keeps both shared-id entries');
    }
    assert.deepEqual(
      summarize(h.repo.getObjective('mara/O1923').extra.last_record.leftovers), expected,
      'last_record keeps both shared-id entries',
    );
    // Evidence: one readable line per distinct reason, exactly once across the replay.
    const lines = h.evidence('mara/O1923');
    for (const [, , reason] of expected) {
      assert.equal(lines.filter((l) => l.includes(reason)).length, 1, `evidence carries ${reason} exactly once`);
    }
    for (const [title] of expected) {
      assert.ok(lines.some((l) => l.includes(`leftover not created: ${title}`)), `evidence carries ${title}`);
    }
    // The original result is intact and still readable verbatim.
    const got = await h.svc.request('GET', '/v1/runs/run-1923/result', { token: READ });
    assert.equal(got.status, 200, JSON.stringify(got.body));
    assert.deepEqual(got.body.result.leftovers, originalLeftovers, 'stored result leftovers unchanged');
  } finally { await h.svc.close(); }
});

// NOT-1917 (repair): two leftovers sharing a title and proposed id whose
// second evidence line is a substring of the first ('because alpha' after
// 'because alpha and beta') must both survive in the objective evidence.
// Substring dedupe suppressed the shorter distinct reason.
test('25 NOT-1917 substring leftover reasons sharing title and proposed id both survive evidence', async () => {
  const h = await setup();
  try {
    h.repo.upsertObjective(objective('mara/O1925'));
    h.repo.upsertAttempt(mkAttempt('mara/O1925/A1', 'run-1925'));
    const originalLeftovers = [
      { title: 'Shared substring leftover', id: 'mara/O1925-shared', reason: 'because alpha and beta' },
      { title: 'Shared substring leftover', id: 'mara/O1925-shared', reason: 'because alpha' },
    ];
    h.storeResult(agentResult({
      run: 'run-1925', ledger: 'mara/O1925', outcome: 'done', status: 'complete',
      leftovers: originalLeftovers,
    }));
    const countBefore = h.repo.listObjectives().length;
    const expected = [
      ['Shared substring leftover', 'mara/O1925-shared', 'because alpha and beta'],
      ['Shared substring leftover', 'mara/O1925-shared', 'because alpha'],
    ];
    const summarize = (entries) => entries.map((l) => [l.title, l.proposed_id, l.reason]);
    for (let i = 0; i < 2; i += 1) {
      const res = await h.postObj('record', { source: 'run-1925' }, { oid: 'mara/O1925' });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.deepEqual(res.body.created_children, [], 'record creates no children');
      assert.deepEqual(summarize(res.body.leftovers ?? []), expected,
        'response keeps both substring-reason leftovers');
    }
    assert.equal(h.repo.listObjectives().length, countBefore, 'Objective count unchanged by recording twice');
    assert.deepEqual(h.children('mara/O1925'), [], 'no children were created');
    for (const ev of h.recordedEvents('mara/O1925')) {
      assert.deepEqual(summarize(ev.body.leftovers), expected, 'record event keeps both entries');
    }
    // Evidence: both distinct lines exactly once across the replay, even
    // though the shorter line is a substring of the longer one.
    const lines = h.evidence('mara/O1925')
      .filter((l) => l.includes('leftover not created: Shared substring leftover'));
    assert.equal(lines.length, 2, `both evidence lines survive, got ${JSON.stringify(lines)}`);
    assert.equal(lines.filter((l) => l.endsWith('— because alpha and beta')).length, 1,
      'longer reason evidence line exactly once');
    assert.equal(lines.filter((l) => l.endsWith('— because alpha')).length, 1,
      'shorter substring reason evidence line exactly once');
  } finally { await h.svc.close(); }
});

// NOT-1930 (quest-model rule 6, "Done stays done"): a late or lost run
// settlement never moves a closed (done/canceled) objective. runEnd
// already guarded done/canceled; the record path did not — a failed
// outcome recorded after a done close moved the objective back to
// review, appended evidence and overwrote the close metadata. Every
// delivery below (run-end success/failure/lost with cost, repeated
// ends, a failed-outcome record on a newer attempt, an older-run
// replay after a newer attempt exists, interrupted grading, and a
// scheduled routine pass) must leave status, version, close metadata
// (extra.last_record), evidence and events unchanged, and the
// objective absent from finished_open after each read. Runs are
// started through the service admission path (POST .../attempts), not
// seeded attempt rows; only the post-close newer attempt is seeded,
// because the service refuses fresh starts on a closed objective (the
// seeded row stands for a concurrent/imported attempt recorded before
// the close landed). A no-op record on a closed objective echoes the
// closing record: recorded_source/leftovers/scratch_flagged come from
// extra.last_record and no new objective.recorded event is written.
// Attempt cost recording stays idempotent (stored once), the same
// ends on an OPEN objective still reach review, and only an explicit
// updateObjective reopen (status patch, scoped token + If-Match)
// restores closed work to settlement.
test('26 NOT-1930 closed objectives stay closed after late/lost settlement, repeated ends and a scheduled pass', async () => {
  const h = await setup();
  try {
    const startRun = async (oid, run) => {
      const res = await h.svc.request('POST', `/v1/leaders/mara/objectives/${oid}/attempts`, {
        body: { run }, token: WRITE,
        headers: { 'Idempotency-Key': h.key('start'), 'If-Match': String(h.repo.getObjective(oid).version) },
      });
      assert.equal(res.status, 201, `service start of ${run} for ${oid}: ${JSON.stringify(res.body)}`);
      assert.equal(res.body.run, run, 'service-started attempt carries the run');
      return res.body;
    };
    const refuseStart = async (oid, run) => {
      const res = await h.svc.request('POST', `/v1/leaders/mara/objectives/${oid}/attempts`, {
        body: { run }, token: WRITE,
        headers: { 'Idempotency-Key': h.key('start'), 'If-Match': String(h.repo.getObjective(oid).version) },
      });
      assert.equal(res.status, 422, `service refuses a fresh start on closed ${oid}: ${JSON.stringify(res.body)}`);
      assert.equal(res.body.code, 'validation_failed');
      return res;
    };
    const workFinishedOpenIds = async () => {
      const work = await h.svc.request('GET', '/v1/leaders/mara/work', { token: READ });
      assert.equal(work.status, 200, JSON.stringify(work.body).slice(0, 300));
      return (work.body.finished_open ?? []).map((r) => r.id);
    };
    const snapshot = (oid) => structuredClone(h.repo.getObjective(oid));
    const beforeRecorded = new Map();
    const assertUnchanged = async (oid, before, label) => {
      assert.deepEqual(h.repo.getObjective(oid), before, `${label}: objective row unchanged`);
      assert.equal(h.repo.getObjective(oid).status, before.status, `${label}: status unchanged`);
      assert.deepEqual(
        h.repo.getObjective(oid).extra?.last_record, before.extra?.last_record,
        `${label}: close metadata (last_record) unchanged`,
      );
      assert.deepEqual(h.evidence(oid), beforeEvidence.get(oid), `${label}: evidence unchanged`);
      assert.equal(
        h.recordedEvents(oid).length, beforeRecorded.get(oid),
        `${label}: no new objective.recorded event`,
      );
      assert.ok(
        !(await workFinishedOpenIds()).includes(oid),
        `${label}: absent from finished_open`,
      );
    };
    const beforeEvidence = new Map();
    const remember = (oid) => {
      beforeEvidence.set(oid, h.evidence(oid));
      beforeRecorded.set(oid, h.recordedEvents(oid).length);
    };

    // --- close done, then deliver every late end ---
    const DOID = 'mara/O30';
    h.repo.upsertObjective(objective(DOID, { waiting_on: 'none' }));
    const att1 = await startRun(DOID, 'run-1');
    h.storeResult(agentResult({
      ledger: DOID, leftovers: [{ title: 'Done close leftover' }],
    }));
    const closed = await h.postObj('record', { source: 'run-1' }, { oid: DOID });
    assert.equal(closed.status, 200, JSON.stringify(closed.body));
    assert.equal(closed.body.status, 'done');
    assert.deepEqual(
      closed.body.leftovers.map((l) => l.title), ['Done close leftover'],
      'closing record carries its leftovers',
    );
    const doneSnap = snapshot(DOID);
    remember(DOID);
    assert.ok(!(await workFinishedOpenIds()).includes(DOID), 'done objective not finished_open after close');

    // run-end success carries the run cost: stored once on the attempt,
    // objective untouched.
    const endOk = await h.postObj('run-end', { run: 'run-1', state: 'complete', cost_usd: 0.42 }, { oid: DOID });
    assert.equal(endOk.status, 200, JSON.stringify(endOk.body));
    assert.equal(h.repo.getAttempt(att1.id).cost_usd, 0.42, 'cost recorded on closed objective attempt');
    await assertUnchanged(DOID, doneSnap, 'run-end success');
    // run-end failure with a different cost: first cost wins (idempotent).
    const endFail = await h.postObj('run-end', { run: 'run-1', state: 'failed', cost_usd: 9.99 }, { oid: DOID });
    assert.equal(endFail.status, 200, JSON.stringify(endFail.body));
    assert.equal(h.repo.getAttempt(att1.id).cost_usd, 0.42, 'cost stored once, replay overwrites nothing');
    await assertUnchanged(DOID, doneSnap, 'run-end failure');
    // run-end lost.
    const endLost = await h.postObj('run-end', { run: 'run-1', state: 'lost', node: 'node-a' }, { oid: DOID });
    assert.equal(endLost.status, 200, JSON.stringify(endLost.body));
    await assertUnchanged(DOID, doneSnap, 'run-end lost');
    // Repeated record of the closing result.
    const replay = await h.postObj('record', { source: 'run-1' }, { oid: DOID });
    assert.equal(replay.status, 200, JSON.stringify(replay.body));
    assert.equal(replay.body.status, 'done', 'replayed record reports the closed status');
    assert.equal(replay.body.recorded_source, 'run-1', 'replay echoes the closing source');
    await assertUnchanged(DOID, doneSnap, 'repeated record');
    // A newer attempt exists after the close. The service refuses a
    // fresh start on a closed objective, so the concurrent/imported
    // attempt row is seeded; from here a new-key record of the older
    // run-1 must still be a no-op, not not_latest_run.
    await refuseStart(DOID, 'run-2');
    h.repo.upsertAttempt(mkAttempt(`${DOID}/A2`, 'run-2'));
    const olderReplay = await h.postObj('record', { source: 'run-1' }, { oid: DOID });
    assert.equal(olderReplay.status, 200, JSON.stringify(olderReplay.body));
    assert.equal(olderReplay.body.status, 'done', 'older-run replay reports the closed status');
    assert.equal(olderReplay.body.recorded_source, 'run-1', 'older replay echoes the closing source, not a new recording');
    await assertUnchanged(DOID, doneSnap, 'older-run replay after newer attempt');
    // The newer attempt fails and its record arrives late: still closed.
    h.storeResult(agentResult({
      run: 'run-2', ledger: DOID, outcome: 'failed', status: 'failed', summary: 'late failure',
    }));
    const lateRecord = await h.postObj('record', { source: 'run-2' }, { oid: DOID });
    assert.equal(lateRecord.status, 200, JSON.stringify(lateRecord.body));
    assert.equal(lateRecord.body.status, 'done', 'late failed record cannot move done to review');
    assert.equal(lateRecord.body.recorded_source, 'run-1', 'late record does not claim the new source was recorded');
    assert.deepEqual(
      lateRecord.body.leftovers, doneSnap.extra.last_record.leftovers,
      'late record leftovers echo the closing record, not the late result',
    );
    assert.deepEqual(
      lateRecord.body.scratch_flagged, doneSnap.extra.last_record.scratch_flagged ?? [],
      'late record scratch echoes the closing record',
    );
    await assertUnchanged(DOID, doneSnap, 'late failed record');
    const lateEnd = await h.postObj('run-end', { run: 'run-2', state: 'failed', cost_usd: 1.25 }, { oid: DOID });
    assert.equal(lateEnd.status, 200, JSON.stringify(lateEnd.body));
    assert.equal(h.repo.getAttempt(`${DOID}/A2`).cost_usd, 1.25, 'late run-end still records attempt cost once');
    await assertUnchanged(DOID, doneSnap, 'late failed run-end');
    // Interrupted grading of the newer (complete) attempt refuses on a
    // closed objective and mutates nothing.
    h.repo.upsertAttempt(mkAttempt(`${DOID}/A2`, 'run-2', { state: 'complete' }));
    const graded = await h.svc.request(
      'POST', `/v1/leaders/mara/objectives/${DOID}/attempts/${DOID}/A2/grade-interrupted`, {
        body: {}, token: WRITE,
        headers: { 'Idempotency-Key': h.key('grade'), 'If-Match': String(h.repo.getObjective(DOID).version) },
      },
    );
    assert.equal(graded.status, 422, JSON.stringify(graded.body));
    assert.equal(graded.body.code, 'validation_failed');
    await assertUnchanged(DOID, doneSnap, 'interrupted grading on closed');
    // Interrupted grading of the OLDER (superseded) attempt on the
    // closed objective: the closed guard precedes the latest-attempt
    // check, so this is the closed 422 (field status), never 409
    // not_latest_attempt — and it mutates nothing.
    const gradedOlder = await h.svc.request(
      'POST', `/v1/leaders/mara/objectives/${DOID}/attempts/${att1.id}/grade-interrupted`, {
        body: {}, token: WRITE,
        headers: { 'Idempotency-Key': h.key('grade'), 'If-Match': String(h.repo.getObjective(DOID).version) },
      },
    );
    assert.equal(gradedOlder.status, 422, JSON.stringify(gradedOlder.body));
    assert.equal(gradedOlder.body.code, 'validation_failed');
    assert.equal(gradedOlder.body.field, 'status', 'closed guard fires before not_latest_attempt');
    await assertUnchanged(DOID, doneSnap, 'interrupted grading of older attempt on closed');

    // --- scheduled pass: a due routine tick creates its next firing's
    // objective but never touches the closed one ---
    const routine = await h.svc.request('POST', '/v1/leaders/mara/routines', {
      body: {
        id: 'morning-check', title: 'Morning check', schedule: 'daily 06:00',
        timezone: 'America/Los_Angeles',
        instructions: 'Run the morning check and report what changed.',
        done_tier: 'verified', done_check: 'the check run is verified by a stored result',
      },
      token: WRITE, headers: { 'Idempotency-Key': h.key('routine') },
    });
    assert.equal(routine.status, 201, JSON.stringify(routine.body));
    const tick = (now) => h.svc.request('POST', '/v1/leaders/mara/routines/tick', {
      body: now ? { now } : {}, token: WRITE, headers: { 'Idempotency-Key': h.key('tick') },
    });
    // The routine is created at the fixed noon clock, so its first
    // due slot is the next day's 06:00.
    const firstTick = await tick('2026-01-16T13:00:00-08:00');
    assert.equal(firstTick.status, 200, JSON.stringify(firstTick.body));
    assert.equal(firstTick.body.fired.length, 1, 'first tick fires the routine');
    const routineOid = firstTick.body.fired[0].objective_id;
    const routineClose = await h.postObj('record', { source: 'NOT-CLOSE-1', status: 'done' }, { oid: routineOid });
    assert.equal(routineClose.status, 200, JSON.stringify(routineClose.body));
    assert.equal(routineClose.body.status, 'done');
    const routineSnap = snapshot(routineOid);
    remember(routineOid);
    const againTick = await tick();
    assert.equal(againTick.status, 200, JSON.stringify(againTick.body));
    await assertUnchanged(routineOid, routineSnap, 'scheduled tick (already fired)');
    const nextDayTick = await tick('2026-01-17T13:00:00-08:00');
    assert.equal(nextDayTick.status, 200, JSON.stringify(nextDayTick.body));
    assert.equal(nextDayTick.body.fired.length, 1, 'next-day tick fires a fresh objective');
    assert.notEqual(nextDayTick.body.fired[0].objective_id, routineOid);
    await assertUnchanged(routineOid, routineSnap, 'scheduled tick (next firing)');

    // --- canceled stays canceled under the same deliveries ---
    const COID = 'mara/O2';
    h.repo.upsertObjective(objective(COID, { waiting_on: 'none' }));
    const cAtt1 = await startRun(COID, 'run-c1');
    h.storeResult(agentResult({
      run: 'run-c1', ledger: COID, leftovers: [{ title: 'Cancel close leftover' }],
    }));
    const canceled = await h.postObj('record', { source: 'run-c1', status: 'canceled' }, { oid: COID });
    assert.equal(canceled.status, 200, JSON.stringify(canceled.body));
    assert.equal(canceled.body.status, 'canceled');
    const canceledSnap = snapshot(COID);
    remember(COID);
    await refuseStart(COID, 'run-c2');
    h.repo.upsertAttempt(mkAttempt(`${COID}/A2`, 'run-c2'));
    // run-end success on the newer attempt: cost stores once, row untouched.
    const cEndOk = await h.postObj('run-end', { run: 'run-c2', state: 'complete', cost_usd: 0.7 }, { oid: COID });
    assert.equal(cEndOk.status, 200, JSON.stringify(cEndOk.body));
    assert.equal(h.repo.getAttempt(`${COID}/A2`).cost_usd, 0.7, 'cost stored once on canceled objective attempt');
    await assertUnchanged(COID, canceledSnap, 'canceled run-end success');
    // run-end failure repeats with a different cost: first cost wins.
    const cEndFail = await h.postObj('run-end', { run: 'run-c2', state: 'failed', cost_usd: 9.9 }, { oid: COID });
    assert.equal(cEndFail.status, 200, JSON.stringify(cEndFail.body));
    assert.equal(h.repo.getAttempt(`${COID}/A2`).cost_usd, 0.7, 'canceled cost stored once, replay overwrites nothing');
    await assertUnchanged(COID, canceledSnap, 'canceled run-end failure');
    // run-end lost.
    const cancelLost = await h.postObj('run-end', { run: 'run-c2', state: 'lost', node: 'node-a' }, { oid: COID });
    assert.equal(cancelLost.status, 200, JSON.stringify(cancelLost.body));
    await assertUnchanged(COID, canceledSnap, 'lost run-end on canceled');
    // Repeated record of the closing source, now an older run.
    const cReplay = await h.postObj('record', { source: 'run-c1' }, { oid: COID });
    assert.equal(cReplay.status, 200, JSON.stringify(cReplay.body));
    assert.equal(cReplay.body.status, 'canceled', 'older replay reports the closed status');
    assert.equal(cReplay.body.recorded_source, 'run-c1', 'older replay echoes the closing source');
    await assertUnchanged(COID, canceledSnap, 'older replay on canceled');
    // Success record on the newer run.
    h.storeResult(agentResult({
      run: 'run-c2', ledger: COID, outcome: 'done', status: 'complete', summary: 'late success',
    }));
    const cLateOk = await h.postObj('record', { source: 'run-c2' }, { oid: COID });
    assert.equal(cLateOk.status, 200, JSON.stringify(cLateOk.body));
    assert.equal(cLateOk.body.status, 'canceled', 'late success record cannot move canceled');
    assert.equal(cLateOk.body.recorded_source, 'run-c1', 'late success does not claim the new source was recorded');
    assert.deepEqual(
      cLateOk.body.leftovers, canceledSnap.extra.last_record.leftovers,
      'late success leftovers echo the closing record',
    );
    await assertUnchanged(COID, canceledSnap, 'late success record on canceled');
    // Failure record on the newer run.
    h.storeResult(agentResult({
      run: 'run-c2', ledger: COID, outcome: 'failed', status: 'failed', summary: 'late failure',
    }));
    const lateCancelRecord = await h.postObj('record', { source: 'run-c2' }, { oid: COID });
    assert.equal(lateCancelRecord.status, 200, JSON.stringify(lateCancelRecord.body));
    assert.equal(lateCancelRecord.body.status, 'canceled', 'late failed record cannot move canceled');
    await assertUnchanged(COID, canceledSnap, 'late failed record on canceled');
    // Repeated ends: another lost run-end and another failed record.
    const cEndAgain = await h.postObj('run-end', { run: 'run-c2', state: 'lost', node: 'node-b' }, { oid: COID });
    assert.equal(cEndAgain.status, 200, JSON.stringify(cEndAgain.body));
    await assertUnchanged(COID, canceledSnap, 'repeated lost run-end on canceled');
    const cRecordAgain = await h.postObj('record', { source: 'run-c2' }, { oid: COID });
    assert.equal(cRecordAgain.status, 200, JSON.stringify(cRecordAgain.body));
    assert.equal(cRecordAgain.body.status, 'canceled');
    await assertUnchanged(COID, canceledSnap, 'repeated failed record on canceled');
    // Interrupted grading of the older (superseded) attempt on the
    // canceled objective: closed 422 (field status) before any
    // not_latest_attempt refusal, and nothing mutates.
    const cGradedOlder = await h.svc.request(
      'POST', `/v1/leaders/mara/objectives/${COID}/attempts/${cAtt1.id}/grade-interrupted`, {
        body: {}, token: WRITE,
        headers: { 'Idempotency-Key': h.key('grade'), 'If-Match': String(h.repo.getObjective(COID).version) },
      },
    );
    assert.equal(cGradedOlder.status, 422, JSON.stringify(cGradedOlder.body));
    assert.equal(cGradedOlder.body.code, 'validation_failed');
    assert.equal(cGradedOlder.body.field, 'status', 'closed guard fires before not_latest_attempt on canceled');
    await assertUnchanged(COID, canceledSnap, 'interrupted grading of older attempt on canceled');

    // --- the same ends on OPEN objectives still reach review ---
    h.repo.upsertObjective(objective('mara/O3', { waiting_on: 'none' }));
    await startRun('mara/O3', 'run-3');
    h.storeResult(agentResult({
      run: 'run-3', ledger: 'mara/O3', outcome: 'failed', status: 'failed', summary: 'failed work',
    }));
    const openRecord = await h.postObj('record', { source: 'run-3' }, { oid: 'mara/O3' });
    assert.equal(openRecord.status, 200, JSON.stringify(openRecord.body));
    assert.equal(openRecord.body.status, 'review', 'failed record on an open objective reaches review');
    h.repo.upsertObjective(objective('mara/O4', { waiting_on: 'none' }));
    await startRun('mara/O4', 'run-4');
    const openEnd = await h.postObj('run-end', { run: 'run-4', state: 'complete' }, { oid: 'mara/O4' });
    assert.equal(openEnd.status, 200, JSON.stringify(openEnd.body));
    assert.equal(openEnd.body.status, 'review', 'run-end on an open objective reaches review');

    // --- only an explicit authorized reopen restores closed work ---
    const reopen = await h.postObj('update', { status: 'active' }, { oid: DOID });
    assert.equal(reopen.status, 200, JSON.stringify(reopen.body));
    assert.equal(reopen.body.status, 'active', 'explicit update reopens the done objective');
    // After reopening, settlement applies again: the still-latest
    // failed record now lands in review.
    const afterReopen = await h.postObj('record', { source: 'run-2' }, { oid: DOID });
    assert.equal(afterReopen.status, 200, JSON.stringify(afterReopen.body));
    assert.equal(afterReopen.body.status, 'review', 'settlement applies again after explicit reopen');
  } finally { await h.svc.close(); }
});

// NOT-1930 regression (closed-grade-same-key-cache-bypass): test 26
// grades a superseded attempt on a closed objective only with a NEW
// Idempotency-Key, which reaches the handler's closed 422. Repeating
// the ORIGINAL grading request (same key/body/If-Match) after a newer
// attempt exists and the objective has closed must refuse the same
// way — the HTTP idempotency cache must not rescue it with the cached
// 200 grade. The still-latest case is preserved: a passing grade that
// itself closed the objective replays its stored grade (200) on
// same-key and new-key repeats (NOT-1678).
test('27 NOT-1930 same-key cached grade on a closed objective refuses closed, not a cached 200', async () => {
  const h = await setup();
  try {
    const gradeUrl = (oid, aid) => `/v1/leaders/mara/objectives/${oid}/attempts/${aid}/grade-interrupted`;
    const OID = 'mara/O31';
    h.repo.upsertObjective(objective(OID, {
      waiting_on: 'none', done_tier: 'file', done_check: 'fixture output file exists',
    }));
    h.repo.upsertAttempt(mkAttempt(`${OID}/A1`, 'run-31a', { state: 'failed' }));
    const gradeBody = { probes: [{ file_exists: false }] };
    const origHeaders = {
      'Idempotency-Key': 'grade-closed-samekey',
      'If-Match': String(h.repo.getObjective(OID).version),
    };
    const first = await h.svc.request('POST', gradeUrl(OID, `${OID}/A1`), {
      body: gradeBody, token: WRITE, headers: origHeaders,
    });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.outcome, 'review', 'unmet grade while open lands in review');
    assert.equal(first.body.replayed, false);
    // Same-key repeat while A1 is still latest replays the durable grade.
    const latestReplay = await h.svc.request('POST', gradeUrl(OID, `${OID}/A1`), {
      body: gradeBody, token: WRITE, headers: origHeaders,
    });
    assert.equal(latestReplay.status, 200, JSON.stringify(latestReplay.body));
    assert.equal(latestReplay.body.replayed, true, 'still-latest same-key repeat replays the stored grade');
    // A newer attempt exists, then the objective closes done from it.
    h.repo.upsertAttempt(mkAttempt(`${OID}/A2`, 'run-31b', { state: 'failed' }));
    h.storeResult(agentResult({ run: 'run-31b', ledger: OID }));
    const close = await h.postObj('record', { source: 'run-31b', status: 'done' }, { oid: OID });
    assert.equal(close.status, 200, JSON.stringify(close.body));
    assert.equal(close.body.status, 'done', 'objective closes done after A2 exists');
    const snap = structuredClone(h.repo.getObjective(OID));
    const ev = h.evidence(OID);
    // Repeating the original grading request verbatim (same key/body/
    // If-Match) must now be the handler's closed 422 (field status) —
    // never the cached 200 grade — and must mutate nothing.
    const sameKeyClosed = await h.svc.request('POST', gradeUrl(OID, `${OID}/A1`), {
      body: gradeBody, token: WRITE, headers: origHeaders,
    });
    assert.equal(sameKeyClosed.status, 422, JSON.stringify(sameKeyClosed.body));
    assert.equal(sameKeyClosed.body.code, 'validation_failed');
    assert.equal(sameKeyClosed.body.field, 'status',
      'closed guard precedes the cached same-key replay for a superseded attempt');
    assert.deepEqual(h.repo.getObjective(OID), snap, 'same-key closed replay mutates nothing');
    assert.deepEqual(h.evidence(OID), ev, 'same-key closed replay adds no evidence');
    // A new key reaches the same handler refusal.
    const newKeyClosed = await h.svc.request('POST', gradeUrl(OID, `${OID}/A1`), {
      body: gradeBody, token: WRITE,
      headers: { 'Idempotency-Key': h.key('grade'), 'If-Match': String(h.repo.getObjective(OID).version) },
    });
    assert.equal(newKeyClosed.status, 422, JSON.stringify(newKeyClosed.body));
    assert.equal(newKeyClosed.body.field, 'status', 'new-key closed grading is the closed 422');
    assert.deepEqual(h.repo.getObjective(OID), snap, 'new-key closed grading mutates nothing');

    // Still-latest preservation: a passing grade that itself closes
    // the objective (attempt remains latest) replays 200 on repeat.
    const OID2 = 'mara/O32';
    h.repo.upsertObjective(objective(OID2, {
      waiting_on: 'none', done_tier: 'file', done_check: 'fixture output file exists',
    }));
    h.repo.upsertAttempt(mkAttempt(`${OID2}/A1`, 'run-32', { state: 'failed' }));
    const passBody = { probes: [{ file_exists: true }] };
    const passHeaders = {
      'Idempotency-Key': 'grade-closed-latest',
      'If-Match': String(h.repo.getObjective(OID2).version),
    };
    const passed = await h.svc.request('POST', gradeUrl(OID2, `${OID2}/A1`), {
      body: passBody, token: WRITE, headers: passHeaders,
    });
    assert.equal(passed.status, 200, JSON.stringify(passed.body));
    assert.equal(passed.body.outcome, 'done', 'passing grade closes the objective');
    assert.equal(h.repo.getObjective(OID2).status, 'done');
    const passSameKey = await h.svc.request('POST', gradeUrl(OID2, `${OID2}/A1`), {
      body: passBody, token: WRITE, headers: passHeaders,
    });
    assert.equal(passSameKey.status, 200, JSON.stringify(passSameKey.body));
    assert.equal(passSameKey.body.replayed, true,
      'still-latest same-key replay of the closing grade stays a 200 replay');
    assert.equal(passSameKey.body.outcome, 'done');
    const passNewKey = await h.svc.request('POST', gradeUrl(OID2, `${OID2}/A1`), {
      body: passBody, token: WRITE,
      headers: { 'Idempotency-Key': h.key('grade'), 'If-Match': String(h.repo.getObjective(OID2).version) },
    });
    assert.equal(passNewKey.status, 200, JSON.stringify(passNewKey.body));
    assert.equal(passNewKey.body.replayed, true,
      'still-latest new-key repeat replays the durable closing grade in the handler');
  } finally { await h.svc.close(); }
});

// NOT-1930 criterion 2, standalone (test 26 asserts this only after
// its closed-objective legs, so a failure there masks it): attempt
// cost recording stays idempotent (stored once), the same ends on an
// OPEN objective still reach review, and only an explicit authorized
// reopen (updateObjective status patch) restores closed work to
// settlement.
test('28 NOT-1930 open objectives reach review, cost stored once, only explicit reopen restores settlement', async () => {
  const h = await setup();
  try {
    // Open: a failed record reaches review.
    h.repo.upsertObjective(objective('mara/O41', { waiting_on: 'none' }));
    h.repo.upsertAttempt(mkAttempt('mara/O41/A1', 'run-41'));
    h.storeResult(agentResult({
      run: 'run-41', ledger: 'mara/O41', outcome: 'failed', status: 'failed', summary: 'failed work',
    }));
    const openRecord = await h.postObj('record', { source: 'run-41' }, { oid: 'mara/O41' });
    assert.equal(openRecord.status, 200, JSON.stringify(openRecord.body));
    assert.equal(openRecord.body.status, 'review', 'failed record on an open objective reaches review');

    // Open: run-end reaches review and stores the attempt cost once;
    // a repeated end with a different cost overwrites nothing.
    h.repo.upsertObjective(objective('mara/O42', { waiting_on: 'none' }));
    h.repo.upsertAttempt(mkAttempt('mara/O42/A1', 'run-42'));
    const openEnd = await h.postObj('run-end', { run: 'run-42', state: 'complete', cost_usd: 0.5 }, { oid: 'mara/O42' });
    assert.equal(openEnd.status, 200, JSON.stringify(openEnd.body));
    assert.equal(openEnd.body.status, 'review', 'run-end on an open objective reaches review');
    assert.equal(h.repo.getAttempt('mara/O42/A1').cost_usd, 0.5, 'cost recorded on the attempt');
    const openEndAgain = await h.postObj('run-end', { run: 'run-42', state: 'failed', cost_usd: 9.99 }, { oid: 'mara/O42' });
    assert.equal(openEndAgain.status, 200, JSON.stringify(openEndAgain.body));
    assert.equal(h.repo.getAttempt('mara/O42/A1').cost_usd, 0.5, 'repeated end stores no second cost');

    // Closed: late ends record cost once but move nothing; only the
    // explicit authorized reopen restores settlement.
    const OID = 'mara/O43';
    h.repo.upsertObjective(objective(OID, { waiting_on: 'none' }));
    h.repo.upsertAttempt(mkAttempt(`${OID}/A1`, 'run-43a'));
    h.storeResult(agentResult({ run: 'run-43a', ledger: OID }));
    const closed = await h.postObj('record', { source: 'run-43a' }, { oid: OID });
    assert.equal(closed.status, 200, JSON.stringify(closed.body));
    assert.equal(closed.body.status, 'done');
    h.repo.upsertAttempt(mkAttempt(`${OID}/A2`, 'run-43b'));
    h.storeResult(agentResult({
      run: 'run-43b', ledger: OID, outcome: 'failed', status: 'failed', summary: 'late failure',
    }));
    const late = await h.postObj('record', { source: 'run-43b' }, { oid: OID });
    assert.equal(late.status, 200, JSON.stringify(late.body));
    assert.equal(late.body.status, 'done', 'late failed record cannot move a closed objective');
    const lateEnd = await h.postObj('run-end', { run: 'run-43b', state: 'failed', cost_usd: 1.1 }, { oid: OID });
    assert.equal(lateEnd.status, 200, JSON.stringify(lateEnd.body));
    assert.equal(h.repo.getAttempt(`${OID}/A2`).cost_usd, 1.1, 'late end still records attempt cost once');
    const lateEndAgain = await h.postObj('run-end', { run: 'run-43b', state: 'lost', node: 'node-a', cost_usd: 9.9 }, { oid: OID });
    assert.equal(lateEndAgain.status, 200, JSON.stringify(lateEndAgain.body));
    assert.equal(h.repo.getAttempt(`${OID}/A2`).cost_usd, 1.1, 'repeated late end overwrites no cost');
    assert.equal(h.repo.getObjective(OID).status, 'done', 'repeated late ends never reopen');
    const reopen = await h.postObj('update', { status: 'active' }, { oid: OID });
    assert.equal(reopen.status, 200, JSON.stringify(reopen.body));
    assert.equal(reopen.body.status, 'active', 'explicit authorized update reopens the closed objective');
    const afterReopen = await h.postObj('record', { source: 'run-43b' }, { oid: OID });
    assert.equal(afterReopen.status, 200, JSON.stringify(afterReopen.body));
    assert.equal(afterReopen.body.status, 'review', 'settlement applies again only after the explicit reopen');
  } finally { await h.svc.close(); }
});

// NOT-1930 regression, strengthened (round 4): every close route
// for a superseded same-key cached grade must be the closed 422 —
// done and canceled records from the newer attempt, a passing
// grade that closed the objective itself followed by a newer
// attempt, and a newer attempt created through the API — in the
// memory repo and on SQLite (rowid ordering), mutating nothing.
test('29 NOT-1930 same-key cached grade refuses closed across close routes and repos', async () => {
  const gradeUrl = (oid, aid) => `/v1/leaders/mara/objectives/${oid}/attempts/${aid}/grade-interrupted`;
  for (const useSqlite of [false, true]) {
    const h = await setup(useSqlite ? new SqliteRepository(':memory:') : undefined);
    try {
      const mk = (oid, run) => {
        h.repo.upsertObjective(objective(oid, {
          waiting_on: 'none', done_tier: 'file', done_check: 'fixture output file exists',
        }));
        h.repo.upsertAttempt(mkAttempt(`${oid}/A1`, run, { state: 'failed' }));
      };
      const gradeOpen = async (oid, key) => {
        const headers = { 'Idempotency-Key': key, 'If-Match': String(h.repo.getObjective(oid).version) };
        const body = { probes: [{ file_exists: false }] };
        const r = await h.svc.request('POST', gradeUrl(oid, `${oid}/A1`), { body, token: WRITE, headers });
        assert.equal(r.status, 200, JSON.stringify(r.body));
        return { headers, body };
      };
      const expectClosed422 = async (oid, orig, label) => {
        const snap = structuredClone(h.repo.getObjective(oid));
        const r = await h.svc.request('POST', gradeUrl(oid, `${oid}/A1`), {
          body: orig.body, token: WRITE, headers: orig.headers,
        });
        assert.equal(r.status, 422, `${label}: ${JSON.stringify(r.body)}`);
        assert.equal(r.body.field, 'status', `${label} field`);
        assert.deepEqual(h.repo.getObjective(oid), snap, `${label} mutates nothing`);
      };
      // B: canceled via an explicit canceled record from A2.
      mk('mara/O51', 'run-51a');
      const b = await gradeOpen('mara/O51', 'probe-b');
      h.repo.upsertAttempt(mkAttempt('mara/O51/A2', 'run-51b', { state: 'failed' }));
      h.storeResult(agentResult({ run: 'run-51b', ledger: 'mara/O51' }));
      const bc = await h.postObj('record', { source: 'run-51b', status: 'canceled' }, { oid: 'mara/O51' });
      assert.equal(bc.status, 200, JSON.stringify(bc.body));
      assert.equal(bc.body.status, 'canceled');
      await expectClosed422('mara/O51', b, 'B canceled record');
      // C: done via an explicit done record from A2.
      mk('mara/O52', 'run-52a');
      const c = await gradeOpen('mara/O52', 'probe-c');
      h.repo.upsertAttempt(mkAttempt('mara/O52/A2', 'run-52b', { state: 'failed' }));
      h.storeResult(agentResult({ run: 'run-52b', ledger: 'mara/O52' }));
      const cc = await h.postObj('record', { source: 'run-52b', status: 'done' }, { oid: 'mara/O52' });
      assert.equal(cc.status, 200, JSON.stringify(cc.body));
      assert.equal(cc.body.status, 'done');
      await expectClosed422('mara/O52', c, 'C done record');
      // D: passing grade closes itself; newer attempt after close.
      mk('mara/O53', 'run-53a');
      const passHeaders = { 'Idempotency-Key': 'probe-d', 'If-Match': String(h.repo.getObjective('mara/O53').version) };
      const passBody = { probes: [{ file_exists: true }] };
      const passed = await h.svc.request('POST', gradeUrl('mara/O53', 'mara/O53/A1'), {
        body: passBody, token: WRITE, headers: passHeaders,
      });
      assert.equal(passed.status, 200, JSON.stringify(passed.body));
      assert.equal(h.repo.getObjective('mara/O53').status, 'done');
      h.repo.upsertAttempt(mkAttempt('mara/O53/A2', 'run-53b', { state: 'failed' }));
      await expectClosed422('mara/O53', { headers: passHeaders, body: passBody }, 'D closing grade then newer');
      // F: newer attempt created through the API after grading, close via record.
      mk('mara/O54', 'run-54a');
      const f = await gradeOpen('mara/O54', 'probe-f');
      // The unmet grade left it in review; return it to active so the
      // API may create the newer attempt (insertion order, as seeded).
      const fActive = await h.postObj('update', { status: 'active' }, { oid: 'mara/O54' });
      assert.equal(fActive.status, 200, JSON.stringify(fActive.body));
      const created = await h.svc.request('POST', '/v1/leaders/mara/objectives/mara/O54/attempts', {
        body: { kind: 'automatic', run: 'run-54b' }, token: WRITE,
        headers: { 'Idempotency-Key': h.key('att'), 'If-Match': String(h.repo.getObjective('mara/O54').version) },
      });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      h.storeResult(agentResult({ run: 'run-54b', ledger: 'mara/O54' }));
      const fc = await h.postObj('record', { source: 'run-54b', status: 'done' }, { oid: 'mara/O54' });
      assert.equal(fc.status, 200, JSON.stringify(fc.body));
      await expectClosed422('mara/O54', f, 'F API-created newer attempt');
    } finally { await h.svc.close(); }
  }
});

// NOT-1655: ported test_work_view.py read projections and the
// service.py getBoard cases, over the Node serve runtime.
// Admission writes (claim/createAttempt) remain stubbed by the
// frozen boundary, so the ported cases assert their read-side
// authorization surface (candidates, blocked reasons, auto
// flags, dispatchable verdicts) exactly as Python serves it.
// Run: node --test runtime/test/work.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FixedClock } from '../src/clock.mjs';
import { startService } from '../src/harness.mjs';

const MAIN = 'claude:main-1';
const SIDE = 'claude:side-1';
const NOW = '2026-01-20T12:00:00-08:00';
const MAIN_WRITE = 't-main-write';
const SIDE_WRITE = 't-side-write';
const MAIN_READ = 't-main-read';
const NOSESSION_READ = 't-nosession-read';
const SIGNALS = 't-signals';

function objective(oid, over = {}) {
  const leader = oid.split('/')[0];
  return {
    id: oid, leader, title: oid, label: null,
    owner: `leader:${leader}`, session: MAIN, raised_in: MAIN,
    status: 'active', waiting_on: 'none', check_by: null,
    goal_id: null, quest: 'misc', no_goal_reason: 'misc fixture',
    parent: null, depends_on: [], keys: [], skip: false,
    action_class: 'internal', done_tier: null, done_check: null,
    client: null, wake: false, handed_over: false,
    reported: false, ask: null, asked_at: null,
    proposal_ids: [], recommendations: null, dealer_issue: null,
    routine_id: null, routine_firing_id: null, form: 'new',
    version: 1, extra: {},
    ...over,
  };
}

async function makeCase() {
  const svc = await startService({ mode: 'serve', clock: new FixedClock(NOW) });
  const repo = svc.repo;
  const seedToken = (secret, leader, scopes, session) => repo.putToken({
    id: `tok-${secret}`, leader, label: secret, scopes, session,
    run: null, revoked: false, _secret: secret, version: 1,
  });
  seedToken(MAIN_WRITE, 'mara', ['write:mara', 'read:mara'], MAIN);
  seedToken(SIDE_WRITE, 'mara', ['write:mara', 'read:mara'], SIDE);
  seedToken(MAIN_READ, 'mara', ['read:mara'], MAIN);
  seedToken(NOSESSION_READ, 'mara', ['read:mara'], null);
  seedToken(SIGNALS, null, ['signals'], null);

  const api = {
    svc,
    repo,
    addObj: (oid, over) => repo.upsertObjective(objective(oid, over)),
    addGoal: (gid = 'mara/G1', over = {}) => repo.upsertGoal({
      id: gid, leader: gid.split('/')[0], title: gid, why: null, priority: 1,
      review_date: null, state: 'active', banner: null, color: null,
      version: 1, extra: {}, ...over,
    }),
    addQuest: (qid = 'mara/G1/Q1', over = {}) => repo.upsertQuest({
      id: qid, leader: qid.split('/')[0], goal_id: qid.split('/').slice(0, 2).join('/'),
      title: qid, summary: null, state: 'active', done_when: 'done line',
      by: '2026-02-01', done: null, version: 1, extra: {}, ...over,
    }),
    signal: (kind, key, body, leader = 'mara') => repo.putSignal({
      kind, key, leader, body, observed_at: NOW, version: 1, extra: {},
    }),
    evidence: (oid) => repo.putObjectiveEvent({
      id: `${oid}/E1`, objective_id: oid, leader: 'mara', kind: 'evidence', body: 'proof', at: NOW,
    }),
    addAttempt: (oid, aid, run, state = 'complete') => repo.upsertAttempt({
      id: aid, objective_id: oid, leader: 'mara', kind: 'manual', state, run,
      version: 1, created_at: NOW, updated_at: NOW, extra: {},
    }),
    addResult: (run, extra = {}) => repo.putResult({
      run, leader: 'mara',
      result: {
        schema: 'agent-result/1', run, status: 'complete', summary: 'fixture result',
      },
      received_at: NOW, extra,
    }),
    answer: (oid, date, text = 'fixture answer') => repo.putObjectiveEvent({
      id: `${oid}/A1`, objective_id: oid, leader: 'mara', kind: 'answer', body: text,
      at: `${date}T09:00:00-08:00`, extra: { date },
    }),
    async work(token = MAIN_WRITE) {
      const res = await svc.request('GET', '/v1/leaders/mara/work', { token });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      return res.body;
    },
    async asks(token = MAIN_READ) {
      const res = await svc.request('GET', '/v1/leaders/mara/asks', { token });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      return res.body.asks;
    },
    async context(oid, token = MAIN_READ) {
      const res = await svc.request('GET', `/v1/leaders/mara/objectives/${oid}/context`, { token });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      return res.body;
    },
    async board(token = MAIN_READ, headers = {}) {
      return svc.request('GET', '/v1/leaders/mara/board', { token, headers });
    },
    candIds: (w) => w.candidates.map((c) => c.objective_id),
    cand: (w, oid) => w.candidates.find((c) => c.objective_id === oid) ?? null,
    blockedReasons: (w, oid) => w.blocked.find((b) => b.objective_id === oid)?.reasons ?? [],
    async putAutoStart(enabled) {
      const res = await svc.request('PUT', '/v1/auto-start', {
        body: { leader: 'mara', enabled }, token: SIGNALS,
        headers: { 'Idempotency-Key': `auto-${enabled}-${Math.random()}` },
      });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      return res.body;
    },
    async putSignalApi(kind, key, body) {
      const res = await svc.request('PUT', `/v1/signals/${kind}/${key}`, {
        body: { body }, token: SIGNALS,
        headers: { 'Idempotency-Key': `sig-${kind}-${key}-${Math.random()}` },
      });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      return res.body;
    },
  };
  return api;
}

// NOT-1913 finished_open fixture: one objective per objective reason
// (all signal/answer times are older than the 3600s signal TTL, so a
// fresh-only read would miss them) plus one quest per quest reason.
// Expected rows, in (since, id) order, are asserted by the tests
// below. NOW is 2026-01-20T12:00:00-08:00 (20:00Z) in this file.
function finishedOpenFixture(c) {
  c.addGoal('mara/G1');
  // run_ended: terminal run signal observed 2026-01-19T09:00-08:00.
  c.addObj('mara/O-run', { title: 'Run ended fixture' });
  c.addAttempt('mara/O-run', 'mara/O-run/A1', 'run-ended-1', 'accepted');
  c.repo.putSignal({
    kind: 'run', key: 'run-ended-1', leader: 'mara', body: { state: 'complete' },
    observed_at: '2026-01-19T09:00:00-08:00', version: 1, extra: {},
  });
  // dealer_done: dealer signal done observed 2026-01-18T09:00-08:00.
  c.addObj('mara/O-dealer', { title: 'Dealer done fixture', dealer_issue: 'dealer-1' });
  c.repo.putSignal({
    kind: 'dealer-issue', key: 'dealer-1', leader: 'mara', body: { state: 'done' },
    observed_at: '2026-01-18T09:00:00-08:00', version: 1, extra: {},
  });
  // owner_answered: answer 2026-01-18T10:00-08:00 newer than the ask.
  c.addObj('mara/O-answered', {
    title: 'Owner answered fixture', waiting_on: 'owner', check_by: '2026-02-01',
    ask: 'Fixture question?', asked_at: '2026-01-17T09:00:00-08:00',
  });
  c.repo.putObjectiveEvent({
    id: 'mara/O-answered/A1', objective_id: 'mara/O-answered', leader: 'mara',
    kind: 'answer', body: 'fixture answer', at: '2026-01-18T10:00:00-08:00',
    extra: { date: '2026-01-18' },
  });
  // wait_date_passed: check_by 2026-01-19 is before today (01-20 PT).
  c.addObj('mara/O-wait', { title: 'Wait passed fixture', waiting_on: 'other', check_by: '2026-01-19' });
  // quest_idle: newest close/cancel among its objectives is the
  // cancel at 2026-01-16T09:00-08:00; its open objective has a failed
  // attempt (no live attempt) and no named wait.
  c.addQuest('mara/G1/Q-idle', { by: '2026-03-01' });
  c.addObj('mara/O-idle-done', {
    goal_id: 'mara/G1', quest: 'mara/G1/Q-idle', status: 'done', title: 'Idle done',
    extra: { done_date: '2026-01-15' },
  });
  c.addObj('mara/O-idle-canceled', {
    goal_id: 'mara/G1', quest: 'mara/G1/Q-idle', status: 'canceled', title: 'Idle canceled',
    extra: { canceled_at: '2026-01-16T09:00:00-08:00' },
  });
  c.addObj('mara/O-idle-open', {
    goal_id: 'mara/G1', quest: 'mara/G1/Q-idle', title: 'Idle open',
  });
  c.addAttempt('mara/O-idle-open', 'mara/O-idle-open/A1', 'idle-run', 'failed');
  // quest_past_date: by 2026-01-10 has passed; its open objective has
  // a named future wait, so the quest is not also idle.
  c.addQuest('mara/G1/Q-past', { by: '2026-01-10' });
  c.addObj('mara/O-past-open', {
    goal_id: 'mara/G1', quest: 'mara/G1/Q-past', title: 'Past open',
    waiting_on: 'other', check_by: '2026-02-01',
  });
}

const FINISHED_OPEN_SIX = [
  { kind: 'quest', id: 'mara/G1/Q-past', reason: 'quest_past_date', since: '2026-01-11T00:00:00Z' },
  { kind: 'quest', id: 'mara/G1/Q-idle', reason: 'quest_idle', since: '2026-01-16T17:00:00Z' },
  { kind: 'objective', id: 'mara/O-dealer', reason: 'dealer_done', since: '2026-01-18T17:00:00Z' },
  { kind: 'objective', id: 'mara/O-answered', reason: 'owner_answered', since: '2026-01-18T18:00:00Z' },
  { kind: 'objective', id: 'mara/O-wait', reason: 'wait_date_passed', since: '2026-01-19T00:00:00Z' },
  { kind: 'objective', id: 'mara/O-run', reason: 'run_ended', since: '2026-01-19T17:00:00Z' },
];

const finishedRows = (w) => (w.finished_open ?? []).map(
  ({ kind, id, reason, since }) => ({ kind, id, reason, since }),
);

test('1 candidates: eligible auto/client/tier, missing and non-internal action class, shape', async () => {
  const c = await makeCase();
  try {
    c.addObj('mara/O1', { keys: ['k1'], title: 'Plain eligible work' });
    c.addObj('mara/O2', { action_class: null, title: 'No class' });
    c.addObj('mara/O3', { action_class: 'money', title: 'Money class' });
    const w = await c.work();
    const cand = c.cand(w, 'mara/O1');
    assert.ok(cand);
    assert.equal(cand.auto, true);
    assert.deepEqual(cand.auto_reasons, []);
    assert.equal(cand.tier, 3);
    assert.equal(cand.assigned_client, 'codex');
    assert.ok(w.groups['left-to-do'].some((e) => e.objective_id === 'mara/O1'));
    // Missing class: still a candidate, never auto, listed missing.
    const noClass = c.cand(w, 'mara/O2');
    assert.ok(noClass);
    assert.equal(noClass.auto, false);
    assert.ok(noClass.auto_reasons.includes('missing action_class'));
    assert.ok(w.missing_action_class.some((m) => m.objective_id === 'mara/O2'));
    // Non-internal class: not auto, not "missing".
    const money = c.cand(w, 'mara/O3');
    assert.ok(money);
    assert.equal(money.auto, false);
    assert.ok(money.auto_reasons.some((r) => r.includes('money')));
    assert.ok(!w.missing_action_class.some((m) => m.objective_id === 'mara/O3'));
    // Shape (test_work_view_shape_no_quarantine_quest_close_empty).
    for (const field of [
      'returned', 'due_checks', 'candidates', 'blocked', 'missing_action_class',
      'handovers_to_accept', 'miscellaneous', 'groups', 'auto_start',
      'quest_close', 'objectives', 'claims', 'attempts',
    ]) assert.ok(field in w, field);
    assert.ok(!('quarantined' in w));
    assert.deepEqual(w.quest_close, []);
  } finally { await c.svc.close(); }
});

test('2 blocked matrix: dependencies, hold, skip, waits, inactive goal, closed quest', async () => {
  const c = await makeCase();
  try {
    c.addObj('mara/OD', { status: 'done' });
    c.evidence('mara/OD');
    c.addObj('mara/O-ok', { depends_on: ['mara/OD'] });
    c.addObj('mara/OA', { status: 'done' }); // done, no evidence
    c.addObj('mara/OB', { status: 'active' });
    c.addObj('mara/OX', { status: 'canceled' });
    c.addObj('mara/O1', { depends_on: ['mara/OB'] });
    c.addObj('mara/O2', { depends_on: ['mara/GHOST'] });
    c.addObj('mara/O3', { depends_on: ['mara/OX'] });
    c.addObj('mara/O4', { depends_on: ['mara/OA'] });
    c.addObj('mara/O5', { depends_on: ['mara/O6'] });
    c.addObj('mara/O6', { depends_on: ['mara/O5'] });
    c.addGoal();
    c.addGoal('mara/G2', { state: 'inactive' });
    c.addObj('mara/Ohold', { status: 'hold' });
    c.addObj('mara/Oskip', { skip: true });
    c.addObj('mara/Owait', { waiting_on: 'owner' });
    c.addObj('mara/Ogoal', { goal_id: 'mara/G2', quest: 'misc' });
    c.addQuest('mara/G1/Qd', { state: 'done', done: '2026-01-10' });
    c.addObj('mara/Oclosed', { goal_id: 'mara/G1', quest: 'mara/G1/Qd' });

    const w = await c.work();
    assert.ok(c.candIds(w).includes('mara/O-ok'), 'done dependency with evidence is eligible');
    assert.ok(c.blockedReasons(w, 'mara/O1').includes('depends_on mara/OB not done'));
    assert.ok(c.blockedReasons(w, 'mara/O2').includes('depends_on mara/GHOST missing'));
    assert.ok(c.blockedReasons(w, 'mara/O3').some((r) => r.includes('mara/OX invalid')));
    assert.ok(c.blockedReasons(w, 'mara/O4').includes('depends_on mara/OA done without evidence'));
    assert.ok(c.blockedReasons(w, 'mara/O5').some((r) => r.includes('cycle')));
    for (const oid of ['mara/O1', 'mara/O2', 'mara/O3', 'mara/O4', 'mara/O5']) {
      assert.ok(!c.candIds(w).includes(oid), oid);
    }
    assert.ok(c.blockedReasons(w, 'mara/Ohold').some((r) => r.includes('on hold')));
    assert.ok(c.blockedReasons(w, 'mara/Oskip').some((r) => r.includes('skipped for today')));
    assert.ok(c.blockedReasons(w, 'mara/Owait').some((r) => r.includes('waiting_on: owner')));
    assert.ok(c.blockedReasons(w, 'mara/Ogoal').some((r) => r.includes('not active')));
    assert.ok(c.blockedReasons(w, 'mara/Oclosed').some((r) => r.includes('closed')));
    assert.ok(!c.candIds(w).includes('mara/Oclosed'));
  } finally { await c.svc.close(); }
});

test('3 misc goal-none rows are never candidates (main and scoped), reason preserved', async () => {
  const c = await makeCase();
  try {
    const reason = 'No goal: one-off fixture chore';
    c.signal('session', MAIN, { state: 'live', main: true });
    c.addGoal();
    c.addObj('mara/O1', { goal_id: 'none', quest: 'misc', no_goal_reason: reason, title: 'Misc active' });
    c.addObj('mara/O2', { goal_id: 'none', quest: 'misc', no_goal_reason: reason, check_by: '2026-01-19', title: 'Misc due' });
    c.addObj('mara/O6', { goal_id: 'none', quest: 'misc', no_goal_reason: reason, check_by: '2026-01-19', waiting_on: 'owner', title: 'Misc due waiting' });
    c.addObj('mara/O3', { goal_id: 'none', quest: 'misc', no_goal_reason: reason, session: null, raised_in: null, title: 'Misc unassigned' });
    c.addObj('mara/O4', { goal_id: 'none', quest: 'misc', no_goal_reason: reason, session: SIDE, raised_in: SIDE, title: 'Misc side scoped' });
    c.addObj('mara/O5', { goal_id: 'mara/G1', quest: 'misc', no_goal_reason: null, title: 'Misc with goal' });

    const w = await c.work(MAIN_WRITE);
    for (const oid of ['mara/O1', 'mara/O2', 'mara/O6', 'mara/O3']) {
      assert.ok(!c.candIds(w).includes(oid), oid);
      assert.ok(c.blockedReasons(w, oid).includes('goal none is missing'), oid);
    }
    assert.ok(c.candIds(w).includes('mara/O5'));
    const blk = w.blocked.find((b) => b.objective_id === 'mara/O1');
    assert.ok(blk.blockers.some((b) => b.code === 'invalid_quest'));
    assert.equal(blk.objective.no_goal_reason, reason);
    const miscMain = Object.fromEntries(w.miscellaneous.map((o) => [o.id, o]));
    for (const oid of ['mara/O1', 'mara/O2', 'mara/O6', 'mara/O3']) {
      assert.equal(miscMain[oid].no_goal_reason, reason, oid);
    }
    assert.ok(!('mara/O4' in miscMain));
    assert.ok(!c.candIds(w).includes('mara/O4'));
    assert.ok(w.due_checks.some((o) => o.id === 'mara/O2'));
    // No-goal rows cannot be dispatched: the context verdict agrees.
    const ctx = await c.context('mara/O1');
    assert.equal(ctx.dispatchable, false);
    assert.ok(ctx.dispatchable_reasons.includes('goal none is missing'));

    const wSide = await c.work(SIDE_WRITE);
    assert.ok(!c.candIds(wSide).includes('mara/O4'));
    assert.ok(c.blockedReasons(wSide, 'mara/O4').includes('goal none is missing'));
    const miscSide = Object.fromEntries(wSide.miscellaneous.map((o) => [o.id, o]));
    assert.equal(miscSide['mara/O4'].no_goal_reason, reason);
    for (const oid of ['mara/O1', 'mara/O3', 'mara/O5']) {
      assert.ok(!c.candIds(wSide).includes(oid), oid);
      assert.ok(!(oid in miscSide), oid);
      assert.deepEqual(c.blockedReasons(wSide, oid), [], oid);
    }
  } finally { await c.svc.close(); }
});

test('4 review status is not a return until the current attempt has a stored result', async () => {
  const c = await makeCase();
  try {
    c.addObj('mara/O1', { status: 'review', waiting_on: 'owner', title: 'Returned run work' });
    c.addAttempt('mara/O1', 'mara/O1/A1', 'fixture-run-1');
    c.signal('run', 'fixture-run-1', { state: 'complete' });
    let w = await c.work();
    assert.ok(c.candIds(w).includes('mara/O1'), 'review stays a tier-0 candidate without a result');
    assert.equal(c.cand(w, 'mara/O1').tier, 0);
    assert.ok(w.groups['needs-verification'].some((e) => e.objective_id === 'mara/O1'));
    assert.ok(!w.returned.some((o) => o.id === 'mara/O1'), 'no stored result: not returned');
    c.addResult('fixture-run-1');
    w = await c.work();
    assert.deepEqual(w.returned.map((o) => o.id), ['mara/O1'], 'current result: returned exactly once');

    // A newer attempt makes the previous result obsolete.
    c.addAttempt('mara/O1', 'mara/O1/A2', 'fixture-run-new');
    c.signal('run', 'fixture-run-new', { state: 'complete' });
    w = await c.work();
    assert.ok(!w.returned.some((o) => o.id === 'mara/O1'), 'previous attempt result is obsolete');
    assert.ok(w.groups['needs-verification'].some((e) => e.objective_id === 'mara/O1'));
    c.addResult('fixture-run-new');
    w = await c.work();
    assert.deepEqual(w.returned.map((o) => o.id), ['mara/O1']);

    // Idempotency-linked result (submitted against the attempt id).
    c.addObj('mara/O2', { status: 'review', waiting_on: 'owner', title: 'Idem linked' });
    c.addAttempt('mara/O2', 'mara/O2/A1', null);
    w = await c.work();
    assert.ok(!w.returned.some((o) => o.id === 'mara/O2'));
    c.addResult('runner-idem-1', { idempotency_key: 'mara/O2/A1' });
    w = await c.work();
    assert.ok(w.returned.some((o) => o.id === 'mara/O2'), 'idempotency link counts for its attempt');
    c.addAttempt('mara/O2', 'mara/O2/A2', null);
    w = await c.work();
    assert.ok(!w.returned.some((o) => o.id === 'mara/O2'), 'link obsolete under a newer attempt');

    // Claim-run-linked result on the latest attempt.
    c.addObj('mara/O3', { status: 'review', waiting_on: 'owner', title: 'Claim linked' });
    c.addAttempt('mara/O3', 'mara/O3/A1', 'attempt-run-3');
    c.signal('run', 'attempt-run-3', { state: 'complete' });
    c.repo.upsertClaim({
      key: 'fixture-claim-3', leader: 'mara', objective_id: 'mara/O3',
      attempt_id: 'mara/O3/A1', run: 'claimed-run-3', version: 1, created_at: NOW, extra: {},
    });
    c.signal('run', 'claimed-run-3', { state: 'complete' });
    w = await c.work();
    assert.ok(!w.returned.some((o) => o.id === 'mara/O3'), 'claim run has no stored result yet');
    c.addResult('claimed-run-3');
    w = await c.work();
    assert.ok(w.returned.some((o) => o.id === 'mara/O3'), 'latest attempt claim-run result counts');

    // Closed items are never returns.
    c.addObj('mara/O4', { status: 'done', title: 'Closed return' });
    c.addAttempt('mara/O4', 'mara/O4/A1', 'done-run');
    c.signal('run', 'done-run', { state: 'complete' });
    c.addResult('done-run');
    w = await c.work();
    assert.ok(!w.returned.some((o) => o.id === 'mara/O4'));
  } finally { await c.svc.close(); }
});

test('5 due waits are due checks not fresh work; overdue active keeps its normal tier', async () => {
  const c = await makeCase();
  try {
    c.addGoal('mara/G1', { extra: { confirmed: '2026-01-01' }, review_date: '2026-02-01' });
    c.addQuest();
    const underQuest = { goal_id: 'mara/G1', quest: 'mara/G1/Q1', action_class: 'internal' };
    c.addObj('mara/Owait-none', { status: 'waiting', waiting_on: 'none', check_by: '2026-01-19', title: 'Waiting on nobody', ...underQuest });
    c.addObj('mara/Owait-other', { status: 'waiting', waiting_on: 'other', check_by: '2026-01-18', title: 'Waiting on another party', ...underQuest });
    c.addObj('mara/Odue-other', { status: 'active', waiting_on: 'other', check_by: '2026-01-18', title: 'Due other wait', ...underQuest });
    c.addObj('mara/Ofuture-wait', { status: 'waiting', waiting_on: 'other', check_by: '2026-02-01', title: 'Not yet due', ...underQuest });
    c.addObj('mara/Oeligible', { status: 'active', waiting_on: 'none', check_by: null, title: 'Fresh eligible work', ...underQuest });
    c.addObj('mara/Oreview', { status: 'review', waiting_on: 'owner', ask: 'Please verify', check_by: '2026-01-19', title: 'Returned for review', ...underQuest });
    c.addAttempt('mara/Oreview', 'mara/Oreview/A1', 'due-review-run');
    c.signal('run', 'due-review-run', { state: 'complete' });
    c.addResult('due-review-run');
    // NOT-1623 controls: overdue ordinary active items keep tiers 2/3.
    c.addObj('mara/Ooverdue', { check_by: '2026-01-19', title: 'Due check', ...underQuest });
    c.addObj('mara/Onotdue', { check_by: '2026-02-01', title: 'Not due', ...underQuest });
    c.addObj('mara/Odue-wait-today', { waiting_on: 'other', check_by: '2026-01-20', title: 'Due wait today' });
    c.addObj('mara/Ofuture-wait2', { waiting_on: 'other', check_by: '2026-01-21', title: 'Future wait' });

    const w = await c.work();
    const dueIds = w.due_checks.map((o) => o.id);
    const leftToDo = w.groups['left-to-do'].map((e) => e.objective_id);
    const planned = new Set([
      ...leftToDo,
      ...w.candidates.filter((x) => x.action === 'start').map((x) => x.objective_id),
    ]);
    for (const oid of ['mara/Owait-none', 'mara/Owait-other', 'mara/Odue-other']) {
      assert.ok(dueIds.includes(oid), `${oid} stays a visible due follow-up`);
      assert.ok(!planned.has(oid), `${oid} must not read as planned/fresh work`);
      assert.ok(!leftToDo.includes(oid), oid);
    }
    assert.ok(!c.candIds(w).includes('mara/Owait-none'));
    assert.ok(!c.candIds(w).includes('mara/Owait-other'));
    assert.ok(c.blockedReasons(w, 'mara/Owait-none').some((r) => r.includes('status waiting is not a fresh start')));
    assert.ok(c.blockedReasons(w, 'mara/Owait-other').some((r) => r.includes('waiting_on: other')));
    const dueOther = c.cand(w, 'mara/Odue-other');
    assert.equal(dueOther.tier, 0);
    assert.equal(dueOther.action, 'handle');
    assert.equal(dueOther.auto, false);
    assert.equal(dueOther.assigned_client, null);
    assert.ok(!dueIds.includes('mara/Ofuture-wait'));
    assert.ok(!c.candIds(w).includes('mara/Ofuture-wait'));
    const eligible = c.cand(w, 'mara/Oeligible');
    assert.ok(eligible?.auto);
    assert.ok(leftToDo.includes('mara/Oeligible'));
    assert.ok(w.returned.some((o) => o.id === 'mara/Oreview'));
    assert.equal(c.cand(w, 'mara/Oreview').tier, 0);
    assert.ok(!leftToDo.includes('mara/Oreview'));
    // Overdue ordinary active: visible due check, normal tier 3.
    assert.ok(dueIds.includes('mara/Ooverdue'));
    assert.ok(!dueIds.includes('mara/Onotdue'));
    assert.equal(c.cand(w, 'mara/Ooverdue').tier, 3);
    // Due wait keeps tier 0; future wait blocks.
    assert.equal(c.cand(w, 'mara/Odue-wait-today').tier, 0);
    assert.ok(!c.candIds(w).includes('mara/Ofuture-wait2'));
    assert.ok(c.blockedReasons(w, 'mara/Ofuture-wait2').some((r) => r.includes('other')));
    // Dispatch verdicts agree on the read side.
    const ctxWait = await c.context('mara/Owait-none');
    assert.equal(ctxWait.dispatchable, false);
    assert.ok(ctxWait.dispatchable_reasons.some((r) => r.includes('status waiting is not a fresh start')));
  } finally { await c.svc.close(); }
});

test('6 session scope: unknown liveness never releases, blank is main-only, gone releases', async () => {
  const c = await makeCase();
  try {
    c.signal('session', MAIN, { state: 'live', main: true });
    c.addObj('mara/O1', { session: SIDE, title: 'Side session work' });
    c.addObj('mara/O2', { session: null, raised_in: null, title: 'Blank work' });
    c.addObj('mara/O3', { session: MAIN, title: 'Main work' });
    c.addObj('mara/O4', {
      status: 'review', waiting_on: 'owner', session: SIDE, title: 'Side return',
    });
    c.addAttempt('mara/O4', 'mara/O4/A1', 'side-run');
    c.signal('run', 'side-run', { state: 'complete' });
    c.addResult('side-run');

    let w = await c.work(MAIN_WRITE);
    const mainIds = [...c.candIds(w), ...w.blocked.map((b) => b.objective_id)];
    assert.ok(!mainIds.includes('mara/O1'), 'unknown liveness never releases to main');
    assert.ok(c.candIds(w).includes('mara/O2'), 'blank goes to verified main');
    assert.ok(c.candIds(w).includes('mara/O3'));
    assert.ok(!w.returned.some((o) => o.id === 'mara/O4'), "another session's return is invisible to main");

    w = await c.work(SIDE_WRITE);
    assert.ok(c.candIds(w).includes('mara/O1'));
    assert.ok(!c.candIds(w).includes('mara/O2'));
    assert.deepEqual(w.returned.map((o) => o.id), ['mara/O4']);

    w = await c.work(NOSESSION_READ);
    assert.deepEqual(w.candidates, []);
    assert.deepEqual(w.blocked, []);

    c.signal('session', SIDE, { state: 'confirmed_gone' });
    w = await c.work(MAIN_WRITE);
    assert.ok(c.candIds(w).includes('mara/O1'), 'confirmed gone releases the side item to main');
  } finally { await c.svc.close(); }
});

test('7 signals: missing/stale stays unknown and blocks dispatch; fresh signal changes next read', async () => {
  const c = await makeCase();
  try {
    c.addObj('mara/O1', { title: 'Running work' });
    c.repo.upsertAttempt({
      id: 'mara/O1/A1', objective_id: 'mara/O1', leader: 'mara', kind: 'manual',
      state: 'accepted', run: 'run-1', version: 1, created_at: NOW, updated_at: NOW, extra: {},
    });
    let w = await c.work();
    assert.ok(!c.candIds(w).includes('mara/O1'));
    const blk = w.blocked.find((b) => b.objective_id === 'mara/O1');
    assert.ok(blk.reasons.some((r) => r.includes('run-1 in flight') && r.includes('unknown')), blk.reasons);
    assert.equal(w.signal_status.session, 'unknown');
    assert.equal(w.signal_status.run, 'unknown');
    assert.ok(w.unknown_inputs.includes('session'));
    assert.ok(w.unknown_inputs.includes('run'));
    assert.ok(blk.unknowns.includes('run'));
    // Unknown run signal cannot authorize dispatch on the context either.
    let ctx = await c.context('mara/O1');
    assert.equal(ctx.dispatchable, false);
    assert.ok(ctx.unknowns.includes('run'));

    // A fresh terminal run signal changes the next read.
    await c.putSignalApi('run', 'run-1', { state: 'complete' });
    w = await c.work();
    const blk2 = w.blocked.find((b) => b.objective_id === 'mara/O1');
    assert.ok(!blk2.unknowns.includes('run'));
    assert.equal(w.signal_status.run, 'known');

    // A stale terminal run signal stays unknown: it must not clear
    // the in-flight blocker or authorize dispatch, on work or on
    // the objective context. Only a fresh terminal signal does.
    c.addObj('mara/O-stale', { title: 'Stale terminal signal' });
    c.repo.upsertAttempt({
      id: 'mara/O-stale/A1', objective_id: 'mara/O-stale', leader: 'mara', kind: 'manual',
      state: 'accepted', run: 'run-stale', version: 1, created_at: NOW, updated_at: NOW, extra: {},
    });
    c.repo.putSignal({
      kind: 'run', key: 'run-stale', leader: 'mara', body: { state: 'complete' },
      observed_at: '2026-01-01T12:00:00-08:00', version: 1, extra: {},
    });
    w = await c.work();
    assert.ok(!c.candIds(w).includes('mara/O-stale'), 'stale complete signal cannot authorize dispatch');
    const staleBlk = w.blocked.find((b) => b.objective_id === 'mara/O-stale');
    assert.ok(staleBlk.reasons.some((r) => r.includes('run-stale in flight') && r.includes('unknown')), staleBlk.reasons);
    assert.ok(staleBlk.unknowns.includes('run'), 'stale run signal stays unknown');
    assert.equal(w.signal_status.run, 'unknown');
    let staleCtx = await c.context('mara/O-stale');
    assert.equal(staleCtx.dispatchable, false, 'stale terminal signal cannot make context dispatchable');
    assert.ok(staleCtx.unknowns.includes('run'));
    // A run signal with no observed_at is likewise unproven, never fresh.
    c.addObj('mara/O-noobs', { title: 'Unobserved terminal signal' });
    c.repo.upsertAttempt({
      id: 'mara/O-noobs/A1', objective_id: 'mara/O-noobs', leader: 'mara', kind: 'manual',
      state: 'accepted', run: 'run-noobs', version: 1, created_at: NOW, updated_at: NOW, extra: {},
    });
    c.repo.putSignal({
      kind: 'run', key: 'run-noobs', leader: 'mara', body: { state: 'complete' },
      version: 1, extra: {},
    });
    const noobsCtx = await c.context('mara/O-noobs');
    assert.equal(noobsCtx.dispatchable, false, 'terminal signal without observed_at cannot authorize dispatch');
    assert.ok(noobsCtx.unknowns.includes('run'));
    // A fresh terminal signal changes the next read: no longer unknown.
    await c.putSignalApi('run', 'run-stale', { state: 'complete' });
    w = await c.work();
    const freshBlk = w.blocked.find((b) => b.objective_id === 'mara/O-stale');
    assert.ok(freshBlk, 'unresolved accepted attempt still blocks');
    assert.ok(!freshBlk.unknowns.includes('run'), 'fresh terminal signal clears the unknown');
    staleCtx = await c.context('mara/O-stale');
    assert.ok(!staleCtx.unknowns.includes('run'));

    // Stale client-cap (past until) is ignored; fresh caps fall back.
    c.signal('client-cap', 'cursor', { until: '2026-01-19T00:00:00-08:00' });
    c.addObj('mara/O2', { client: 'cursor', title: 'Wants cursor' });
    w = await c.work();
    assert.equal(c.cand(w, 'mara/O2').assigned_client, 'cursor', 'past-until cap does not hold');
    assert.equal(w.signal_status['client-cap'], 'known');

    c.signal('client-cap', 'codex', { until: '2026-01-21T00:00:00-08:00' });
    c.addObj('mara/O3', { client: 'codex', title: 'Wants codex' });
    c.addObj('mara/O4', { client: 'any', title: 'Any client' });
    c.signal('client-cap', 'claude', { until: '2026-01-21T00:00:00-08:00' });
    c.addObj('mara/O5', { client: 'claude', title: 'Wants claude' });
    w = await c.work();
    assert.equal(c.cand(w, 'mara/O3').assigned_client, 'cursor', 'capped codex -> cursor (R29)');
    assert.equal(c.cand(w, 'mara/O4').assigned_client, 'cursor', 'any: codex/claude capped -> cursor');
    assert.equal(c.cand(w, 'mara/O5').assigned_client, 'cursor', 'capped claude -> cursor first');

    // Dealer-linked rows: live/queued block fresh starts, needs_human
    // stays ranked but never auto, review stays listed not returned.
    c.addObj('mara/OD1', { status: 'review', waiting_on: 'owner', dealer_issue: 'dealer-1', title: 'Returned dealer work' });
    c.signal('dealer-issue', 'dealer-1', { state: 'live' });
    c.addObj('mara/OD2', { dealer_issue: 'dealer-2', title: 'Queued dealer work' });
    c.signal('dealer-issue', 'dealer-2', { state: 'queued' });
    c.addObj('mara/OD3', { dealer_issue: 'dealer-9', title: 'Dealer returned' });
    c.signal('dealer-issue', 'dealer-9', { state: 'needs_human' });
    w = await c.work();
    assert.ok(!w.returned.some((o) => o.id === 'mara/OD1'));
    assert.ok(w.groups['needs-verification'].some((e) => e.objective_id === 'mara/OD1'));
    assert.ok(!c.candIds(w).includes('mara/OD1'));
    assert.ok(!c.candIds(w).includes('mara/OD2'));
    assert.ok(c.blockedReasons(w, 'mara/OD2').some((r) => r.includes('dealer')));
    assert.ok(c.candIds(w).includes('mara/OD3'));
    assert.equal(c.cand(w, 'mara/OD3').auto, false);
  } finally { await c.svc.close(); }
});

test('7b signals: stale/missing dealer terminal stays unknown and cannot authorize dispatch; fresh clears', async () => {
  const c = await makeCase();
  try {
    const staleAt = '2026-01-01T12:00:00-08:00';
    // Missing dealer signal: linked field with no stored signal.
    c.addObj('mara/OD-missing', { dealer_issue: 'dealer-missing', title: 'Missing dealer signal' });
    // Stale terminal dealer signal: an old 'done' must not clear the link.
    c.addObj('mara/OD-stale', { dealer_issue: 'dealer-stale', title: 'Stale dealer terminal' });
    c.repo.putSignal({
      kind: 'dealer-issue', key: 'dealer-stale', leader: 'mara',
      body: { state: 'done' }, observed_at: staleAt, version: 1, extra: {},
    });
    // Terminal dealer signal with no observed_at is likewise unproven.
    c.addObj('mara/OD-noobs', { dealer_issue: 'dealer-noobs', title: 'Unobserved dealer terminal' });
    c.repo.putSignal({
      kind: 'dealer-issue', key: 'dealer-noobs', leader: 'mara',
      body: { state: 'done' }, version: 1, extra: {},
    });
    // A stale live dealer signal stays unknown too (not known-live).
    c.addObj('mara/OD-stale-live', { dealer_issue: 'dealer-stale-live', title: 'Stale dealer live' });
    c.repo.putSignal({
      kind: 'dealer-issue', key: 'dealer-stale-live', leader: 'mara',
      body: { state: 'live' }, observed_at: staleAt, version: 1, extra: {},
    });

    let w = await c.work();
    for (const oid of ['mara/OD-missing', 'mara/OD-stale', 'mara/OD-noobs', 'mara/OD-stale-live']) {
      assert.ok(!c.candIds(w).includes(oid), `${oid} cannot authorize dispatch on a missing/stale dealer signal`);
      const blk = w.blocked.find((b) => b.objective_id === oid);
      assert.ok(blk, `${oid} is blocked`);
      assert.ok(blk.reasons.some((r) => r.includes('dealer')), `${oid} blocked for dealer link: ${blk.reasons}`);
      assert.ok(blk.unknowns.includes('dealer-issue'), `${oid} dealer signal stays unknown`);
    }
    assert.equal(w.signal_status['dealer-issue'], 'unknown', 'missing/stale dealer signals report unknown');
    assert.ok(w.unknown_inputs.includes('dealer-issue'));
    for (const oid of ['mara/OD-stale', 'mara/OD-noobs']) {
      const ctx = await c.context(oid);
      assert.equal(ctx.dispatchable, false, `${oid} context cannot authorize dispatch on stale/unobserved dealer terminal`);
      assert.ok(ctx.unknowns.includes('dealer-issue'), `${oid} context dealer signal stays unknown`);
    }

    // Fresh terminal dealer signals change the next read: the link
    // clears, dispatch is authorized again, and the signal is known.
    for (const key of ['dealer-missing', 'dealer-stale', 'dealer-noobs', 'dealer-stale-live']) {
      await c.putSignalApi('dealer-issue', key, { state: 'done' });
    }
    w = await c.work();
    for (const oid of ['mara/OD-missing', 'mara/OD-stale', 'mara/OD-noobs', 'mara/OD-stale-live']) {
      assert.ok(c.candIds(w).includes(oid), `${oid} fresh terminal dealer signal clears the link`);
      assert.equal(c.cand(w, oid).auto, true, `${oid} fresh terminal dealer signal clears auto block`);
    }
    assert.equal(w.signal_status['dealer-issue'], 'known');
    const freshCtx = await c.context('mara/OD-stale');
    assert.equal(freshCtx.dispatchable, true);
    assert.ok(!freshCtx.unknowns.includes('dealer-issue'));
  } finally { await c.svc.close(); }
});

test('7c signals: mixed/future/stale dealer signals stay unknown on work, context and board', async () => {
  const c = await makeCase();
  try {
    const staleAt = '2026-01-01T12:00:00-08:00';
    // Mixed matches: a fresh terminal on the dealer key plus a stale
    // terminal matched by objective id must not clear the link.
    c.addObj('mara/OD-mixed', { dealer_issue: 'dealer-mixed', title: 'Mixed dealer signals' });
    c.signal('dealer-issue', 'dealer-mixed', { state: 'done' });
    c.repo.putSignal({
      kind: 'dealer-issue', key: 'mara/OD-mixed', leader: 'mara',
      body: { state: 'done' }, observed_at: staleAt, version: 1, extra: {},
    });
    // A terminal signal observed in the future is unproven, not fresh.
    c.addObj('mara/OD-future', { dealer_issue: 'dealer-future', title: 'Future dealer terminal' });
    c.repo.putSignal({
      kind: 'dealer-issue', key: 'dealer-future', leader: 'mara',
      body: { state: 'done' }, observed_at: '2026-01-21T12:00:00-08:00', version: 1, extra: {},
    });
    // A stale needs_human is likewise unproven: it neither clears the
    // link nor proves the dealer handed the work back.
    c.addObj('mara/OD-stale-nh', { dealer_issue: 'dealer-stale-nh', title: 'Stale dealer needs_human' });
    c.repo.putSignal({
      kind: 'dealer-issue', key: 'dealer-stale-nh', leader: 'mara',
      body: { state: 'needs_human' }, observed_at: staleAt, version: 1, extra: {},
    });

    const w = await c.work();
    for (const oid of ['mara/OD-mixed', 'mara/OD-future', 'mara/OD-stale-nh']) {
      assert.ok(!c.candIds(w).includes(oid), `${oid} cannot authorize dispatch on an unproven dealer signal`);
      const blk = w.blocked.find((b) => b.objective_id === oid);
      assert.ok(blk, `${oid} is blocked`);
      assert.ok(blk.reasons.some((r) => r.includes('dealer')), `${oid} blocked for dealer link: ${blk.reasons}`);
      assert.ok(blk.unknowns.includes('dealer-issue'), `${oid} dealer signal stays unknown`);
      const ctx = await c.context(oid);
      assert.equal(ctx.dispatchable, false, `${oid} context stays non-dispatchable`);
      assert.ok(ctx.unknowns.includes('dealer-issue'), `${oid} context dealer signal stays unknown`);
    }
    assert.equal(w.signal_status['dealer-issue'], 'unknown');

    // Board surface: a stale dealer terminal reports unknown, not its
    // stored state, per-objective, per-signal and at the top level.
    c.addObj('mara/OD-board', { dealer_issue: 'dealer-board', title: 'Board dealer work' });
    c.repo.putSignal({
      kind: 'dealer-issue', key: 'dealer-board', leader: 'mara',
      body: { state: 'done' }, observed_at: staleAt, version: 1, extra: {},
    });
    let res = await c.board();
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const boardObj = res.body.goals.flatMap((g) => g.objectives)
      .find((o) => o.id === 'mara/OD-board');
    assert.ok(boardObj, 'dealer objective is on the board');
    assert.equal(boardObj.signal_state, 'unknown', 'stale dealer terminal stays unknown on the board');
    const boardSig = res.body.signals.find((s) => s.kind === 'dealer-issue' && s.key === 'dealer-board');
    assert.equal(boardSig.state, 'unknown', 'stale dealer signal reports unknown in board signals');
    assert.equal(res.body.signal_state, 'unknown', 'stale signals keep the board signal_state unknown');

    // A fresh terminal dealer signal changes the next board read.
    await c.putSignalApi('dealer-issue', 'dealer-board', { state: 'done' });
    res = await c.board();
    const boardObjAfter = res.body.goals.flatMap((g) => g.objectives)
      .find((o) => o.id === 'mara/OD-board');
    assert.equal(boardObjAfter.signal_state, 'done', 'fresh dealer terminal shows on the next board read');
  } finally { await c.svc.close(); }
});

test('8 asks: only outstanding owner waits, answered/fresh/closed/cross-session rules', async () => {
  const c = await makeCase();
  try {
    const text = 'Approve the fixture plan? I recommend yes.';
    c.addObj('mara/O-none', { waiting_on: 'none', ask: text, label: 'none wait', asked_at: '2026-01-19T00:00:00-08:00' });
    c.addObj('mara/O-other', { waiting_on: 'other', check_by: '2026-01-25', ask: text, label: 'other wait', asked_at: '2026-01-19T00:00:00-08:00' });
    c.addObj('mara/O-owner', { waiting_on: 'owner', check_by: '2026-01-25', ask: text, label: 'owner wait', reported: false, asked_at: '2026-01-19T00:00:00-08:00' });
    c.addObj('mara/O-reported', { waiting_on: 'owner', ask: 'Already told?', label: 'done-ask', reported: true, asked_at: '2026-01-18T00:00:00-08:00' });
    let byId = Object.fromEntries((await c.asks()).map((a) => [a.objective_id, a]));
    assert.deepEqual(Object.keys(byId).sort(), ['mara/O-owner', 'mara/O-reported']);
    assert.equal(byId['mara/O-owner'].ask, text);
    assert.equal(byId['mara/O-owner'].label, 'owner wait');
    assert.equal(byId['mara/O-owner'].not_yet_reported, true);
    assert.equal(byId['mara/O-reported'].not_yet_reported, false);
    // Historical ask text survives in context for none/other waits.
    assert.equal((await c.context('mara/O-none')).objective.ask, text);
    assert.equal((await c.context('mara/O-other')).objective.ask, text);

    c.addObj('mara/O-answered', { waiting_on: 'owner', check_by: '2026-01-25', ask: 'Old fixture question?', label: 'answered', asked_at: '2026-01-18T00:00:00-08:00' });
    c.answer('mara/O-answered', '2026-01-19');
    c.addObj('mara/O-fresh', { waiting_on: 'owner', check_by: '2026-01-25', ask: 'Fresh fixture question?', label: 'fresh', asked_at: '2026-01-20T00:00:00-08:00' });
    c.answer('mara/O-fresh', '2026-01-19');
    c.addObj('mara/O-done', { waiting_on: 'owner', status: 'done', ask: 'Closed question?', check_by: '2026-01-25', asked_at: '2026-01-19T00:00:00-08:00' });
    c.addObj('mara/O-canceled', { waiting_on: 'owner', status: 'canceled', ask: 'Canceled question?', check_by: '2026-01-25', asked_at: '2026-01-19T00:00:00-08:00' });
    c.addObj('mara/O-side', { waiting_on: 'owner', session: SIDE, raised_in: SIDE, check_by: '2026-01-25', ask: 'Side-only question?', asked_at: '2026-01-19T00:00:00-08:00' });

    const mainAsks = await c.asks();
    const mainIds = mainAsks.map((a) => a.objective_id);
    assert.ok(mainIds.includes('mara/O-fresh'), 'question asked after the answer is open again');
    assert.ok(!mainIds.includes('mara/O-answered'), 'answer newer than the ask settles it');
    assert.ok(!mainIds.includes('mara/O-done'));
    assert.ok(!mainIds.includes('mara/O-canceled'));
    assert.ok(!mainIds.includes('mara/O-side'), 'cross-session asks are never disclosed');
    assert.equal((await c.context('mara/O-answered')).objective.ask, 'Old fixture question?');
    const sideIds = (await c.asks(SIDE_WRITE)).map((a) => a.objective_id);
    assert.ok(sideIds.includes('mara/O-side'));
    assert.ok(!sideIds.includes('mara/O-fresh'));
    assert.deepEqual(await c.asks(NOSESSION_READ), []);
  } finally { await c.svc.close(); }
});

test('9 context: dispatchable verdict, goal/quest/finish line, parent and dependencies', async () => {
  const c = await makeCase();
  try {
    c.addGoal();
    c.addQuest();
    c.addObj('mara/O0', { status: 'done', goal_id: 'mara/G1', quest: 'mara/G1/Q1' });
    c.evidence('mara/O0');
    c.addObj('mara/O1', {
      goal_id: 'mara/G1', quest: 'mara/G1/Q1', parent: 'mara/O0',
      depends_on: ['mara/O0'], done_check: 'jig record', title: 'Context work',
    });
    c.addObj('mara/O2', { goal_id: 'mara/G1', quest: 'mara/G1/Q1', depends_on: ['mara/O1'], title: 'Blocked context work' });
    c.repo.putObjectiveEvent({
      id: 'gr-ctx-1', objective_id: 'mara/O1', leader: 'mara', kind: 'grade', body: 'pass', at: NOW,
    });
    const ctx = await c.context('mara/O1');
    assert.equal(ctx.dispatchable, true, JSON.stringify(ctx.dispatchable_reasons));
    assert.deepEqual(ctx.dispatchable_reasons, []);
    assert.equal(ctx.goal.id, 'mara/G1');
    assert.equal(ctx.quest.done_when, 'done line');
    assert.equal(ctx.finish_line, 'done line');
    assert.equal(ctx.deadline, '2026-02-01');
    assert.equal(ctx.objective.done_check, 'jig record');
    assert.equal(ctx.done_check, 'jig record');
    assert.equal(ctx.parent.id, 'mara/O0');
    assert.deepEqual(ctx.depends_on.map((d) => d.id), ['mara/O0']);
    assert.deepEqual(ctx.grades.map((g) => g.id), ['gr-ctx-1']);
    assert.equal(ctx.verdict.dispatchable, true);

    const blocked = await c.context('mara/O2');
    assert.equal(blocked.dispatchable, false);
    assert.ok(blocked.dispatchable_reasons.some((r) => r.includes('not done')));
    assert.equal(blocked.verdict.dispatchable, false);

    // Handed-over rows are blocked until accepted; accepting in extra clears it.
    c.addObj('mara/O3', { handed_over: true, title: 'Handed to me' });
    const handed = await c.context('mara/O3');
    assert.equal(handed.dispatchable, false);
    assert.ok(handed.dispatchable_reasons.some((r) => r.includes('handed over')));

    // Cross-leader context is a 404 in serve mode.
    c.repo.upsertObjective(objective('jin/O1', { session: 'codex:jin-1', raised_in: 'codex:jin-1' }));
    const res = await c.svc.request('GET', '/v1/leaders/mara/objectives/jin/O1/context', { token: MAIN_READ });
    assert.equal(res.status, 404);
    assert.equal(res.body.code, 'not_found');
  } finally { await c.svc.close(); }
});

test('10 ranking: tiers, focus order, date ties, capped clients, stability, auto-start', async () => {
  const c = await makeCase();
  try {
    c.addGoal('mara/G1', { priority: 2, review_date: '2026-03-01' });
    c.addQuest('mara/G1/Q1');
    c.addQuest('mara/G1/Q2');
    c.repo.setFocus('mara', ['mara/G1/Q2', 'mara/G1/Q1']);
    c.addQuest('mara/G1/Q3');
    c.signal('client-cap', 'codex', { until: '2026-01-21T00:00:00-08:00' });
    const unfocused = { goal_id: 'mara/G1', quest: 'mara/G1/Q3' };
    c.addObj('mara/Orev', { status: 'review', waiting_on: 'owner', title: 'Returned', ...unfocused });
    c.addObj('mara/Odue', { check_by: '2026-01-19', title: 'Due', ...unfocused });
    c.addObj('mara/Oup', { keys: ['box:uptime'], title: 'Plain', ...unfocused });
    c.addObj('mara/Of2', { quest: 'mara/G1/Q2', goal_id: 'mara/G1', title: 'Focused second quest' });
    c.addObj('mara/Of1', { title: 'Focused first quest', goal_id: 'mara/G1', quest: 'mara/G1/Q1' });
    c.addObj('mara/2026-01-05-zlate', { check_by: '2026-02-01', client: 'any', title: 'Late id', ...unfocused });
    c.addObj('mara/2026-01-02-aearly', { check_by: '2026-02-01', client: 'codex', title: 'Early id', ...unfocused });

    const w = await c.work();
    const order = c.candIds(w);
    assert.deepEqual(order, [
      'mara/Orev', 'mara/Oup', 'mara/Of2', 'mara/Of1', 'mara/Odue',
      'mara/2026-01-02-aearly', 'mara/2026-01-05-zlate',
    ], order.join(','));
    const tiers = Object.fromEntries(w.candidates.map((x) => [x.objective_id, x.tier]));
    assert.deepEqual(order.map((id) => tiers[id]), [0, 1, 2, 2, 3, 3, 3]);
    assert.equal(c.cand(w, 'mara/2026-01-02-aearly').assigned_client, 'cursor');
    assert.equal(c.cand(w, 'mara/2026-01-05-zlate').assigned_client, 'claude');
    for (let i = 0; i < 9; i += 1) assert.deepEqual(c.candIds(await c.work()), order);

    // Bulk proof: 150 objectives all ranked, no outbound calls needed.
    for (let i = 0; i < 150; i += 1) {
      c.addObj(`mara/B${String(i).padStart(3, '0')}`, { title: `Bulk work ${i}`, keys: [`bulk-${i}`] });
    }
    const started = Date.now();
    const big = await c.work();
    assert.ok(Date.now() - started < 2000, 'bulk work read stays fast');
    assert.equal(big.candidates.length, 150 + order.length);

    // Auto-start switch flips the next read (both directions).
    await c.putAutoStart(false);
    let stopped = await c.work();
    assert.equal(stopped.auto_start.stopped, true);
    assert.equal(stopped.auto_start.enabled, false);
    assert.ok(c.cand(stopped, 'mara/B000').auto_reasons.includes('auto-start stopped'));
    assert.equal(c.cand(stopped, 'mara/B000').auto, false);
    await c.putAutoStart(true);
    const resumed = await c.work();
    assert.equal(resumed.auto_start.stopped, false);
    assert.equal(c.cand(resumed, 'mara/B000').auto, true);
  } finally { await c.svc.close(); }
});

test('11 groups and stale flags: needs-me, needs-verification, in-flight, left-to-do, handovers, misc', async () => {
  const c = await makeCase();
  try {
    c.addObj('mara/O1', { waiting_on: 'owner', ask: 'which colour?', asked_at: '2026-01-01T00:00:00-08:00', check_by: '2026-01-01' });
    c.addObj('mara/O2', { status: 'review', waiting_on: 'owner', title: 'Verify me' });
    c.addObj('mara/O3', { title: 'Fresh candidate' });
    c.addObj('mara/O4', { handed_over: true, title: 'Handed to me' });
    c.addObj('mara/O5', { quest: 'misc', title: 'Misc work' });
    c.addObj('mara/O6', { waiting_on: 'run', title: 'Waiting on run' });
    const w = await c.work();
    const g = w.groups;
    assert.ok(g['needs-me'].some((e) => e.objective_id === 'mara/O1'));
    assert.ok(g['needs-verification'].some((e) => e.objective_id === 'mara/O2'));
    assert.ok(g['left-to-do'].some((e) => e.objective_id === 'mara/O3'));
    assert.ok(g['in-flight'].some((e) => e.objective_id === 'mara/O6'));
    const staleEntry = g['needs-me'].find((e) => e.objective_id === 'mara/O1');
    assert.equal(staleEntry.stale, true, 'older than 7 days is stale');
    const fresh = g['left-to-do'].find((e) => e.objective_id === 'mara/O3');
    assert.equal(fresh.stale, false);
    assert.ok(w.handovers_to_accept.some((o) => o.id === 'mara/O4'));
    assert.ok(w.miscellaneous.some((o) => o.id === 'mara/O5'));
    assert.ok(!c.candIds(w).includes('mara/O4'), 'own handed-over work is not a candidate (R09)');
  } finally { await c.svc.close(); }
});

test('12 live board reads: ETag/304, signal state, unlinked bucket, done, evidence, focus', async () => {
  const c = await makeCase();
  try {
    c.repo.setFocus('mara', ['mara/G1/Q1']);
    c.repo.putSetting('focus_history', 'mara', {
      leader: 'mara', diagnostics: [{ quest: 'mara/G1/Q9', code: 'invalid_quest', message: 'not a quest of this leader' }],
    });
    c.addGoal();
    c.addGoal('mara/G2', { state: 'inactive', why: 'paused why', priority: 5 });
    c.addQuest();
    c.addObj('mara/O1', { goal_id: 'mara/G1', quest: 'mara/G1/Q1', title: 'Board work', extra: { run: 'board-run' } });
    c.evidence('mara/O1');
    c.addObj('mara/O2', { goal_id: 'mara/G1', quest: 'mara/G1/Q1', status: 'done', title: 'Finished', extra: { done_date: '2026-01-14' } });
    c.addObj('mara/O3', { goal_id: null, quest: 'misc', no_goal_reason: 'No goal: board orphan', title: 'Orphan' });
    c.addObj('mara/O4', { goal_id: 'none', quest: 'misc', no_goal_reason: 'No goal: literal none', status: 'done', title: 'Orphan done' });

    let res = await c.board();
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const board = res.body;
    // No signals stored yet: board-level and per-objective state is
    // unknown, never "known" by default.
    assert.equal(board.signal_state, 'unknown');
    assert.deepEqual(board.signals, []);
    assert.deepEqual(board.focus, ['mara/G1/Q1']);
    assert.deepEqual(board.focus_diagnostics, [
      { quest: 'mara/G1/Q9', code: 'invalid_quest', message: 'not a quest of this leader' },
    ]);
    const g1 = board.goals.find((g) => g.id === 'mara/G1');
    assert.equal(g1.state, 'active');
    assert.deepEqual(g1.quests[0].evidence, ['proof']);
    assert.equal(g1.quests[0].status, 'active');
    assert.equal(g1.quests[0].group, 'left-to-do');
    assert.equal(g1.quests[0].signal_state, 'unknown');
    const o1 = g1.objectives.find((o) => o.id === 'mara/O1');
    assert.equal(o1.signal_state, 'unknown', 'missing run signal stays unknown');
    assert.deepEqual(g1.done, [{ id: 'mara/O2', title: 'Finished', date: '2026-01-14' }]);
    const g2 = board.goals.find((g) => g.id === 'mara/G2');
    assert.equal(g2.state, 'paused', 'inactive goal maps to paused');
    const bucket = board.goals.at(-1);
    assert.equal(bucket.id, 'none');
    assert.equal(bucket.title, 'No goal');
    assert.equal(bucket.unlinked, true);
    assert.deepEqual(bucket.objectives.map((o) => o.id).sort(), ['mara/O3', 'mara/O4']);
    assert.deepEqual(bucket.done, [{ id: 'mara/O4', title: 'Orphan done' }]);
    // Every objective id appears exactly once across the board.
    const allIds = board.goals.flatMap((g) => g.objectives.map((o) => o.id));
    assert.equal(new Set(allIds).size, allIds.length);
    assert.deepEqual([...allIds].sort(), ['mara/O1', 'mara/O2', 'mara/O3', 'mara/O4']);

    // ETag / 304 round-trip at this revision.
    const etag = res.headers.etag;
    assert.equal(etag, `"${board.revision}"`);
    const cached = await c.board(MAIN_READ, { 'If-None-Match': etag });
    assert.equal(cached.status, 304);

    // A fresh signal changes the next board read and moves the revision.
    await c.putSignalApi('run', 'board-run', { state: 'running' });
    res = await c.board(MAIN_READ, { 'If-None-Match': etag });
    assert.equal(res.status, 200, 'stale ETag no longer matches after the write');
    assert.ok(res.body.revision > board.revision);
    assert.equal(res.body.signal_state, 'known');
    const sig = res.body.signals.find((s) => s.kind === 'run' && s.key === 'board-run');
    assert.equal(sig.state, 'running');
    const o1After = res.body.goals.find((g) => g.id === 'mara/G1')
      .objectives.find((o) => o.id === 'mara/O1');
    assert.equal(o1After.signal_state, 'running');
  } finally { await c.svc.close(); }
});

test('13 one read transaction: a write landing mid-read cannot mix revisions; claims are active-only', async () => {
  const c = await makeCase();
  try {
    c.addObj('mara/O1', { title: 'Before', keys: ['k1'] });
    c.addObj('mara/O2', { title: 'Other', keys: ['k2'] });
    c.repo.upsertClaim({
      key: 'k1', leader: 'mara', objective_id: 'mara/O1', attempt_id: 'mara/O1/A1',
      run: 'run-live', version: 1, created_at: NOW, extra: {},
    });
    c.repo.upsertAttempt({
      id: 'mara/O1/A1', objective_id: 'mara/O1', leader: 'mara', kind: 'manual',
      state: 'accepted', run: 'run-live', version: 1, created_at: NOW, updated_at: NOW, extra: {},
    });
    c.signal('run', 'run-live', { state: 'running' });
    // A claim whose attempt failed is no longer active.
    c.repo.upsertAttempt({
      id: 'mara/O2/A1', objective_id: 'mara/O2', leader: 'mara', kind: 'manual',
      state: 'failed', run: null, version: 1, created_at: NOW, updated_at: NOW, extra: {},
    });
    c.repo.upsertClaim({
      key: 'k2', leader: 'mara', objective_id: 'mara/O2', attempt_id: 'mara/O2/A1',
      run: null, version: 1, created_at: NOW, extra: {},
    });

    const claimsRes = await c.svc.request('GET', '/v1/claims?key=k2', { token: MAIN_READ });
    assert.equal(claimsRes.status, 200);
    assert.deepEqual(claimsRes.body.items, [], 'failed-attempt claim is not active in serve claims');
    const liveRes = await c.svc.request('GET', '/v1/claims?key=k1', { token: MAIN_READ });
    assert.deepEqual(liveRes.body.items.map((x) => x.objective_id), ['mara/O1']);
    let w = await c.work();
    assert.deepEqual(w.claims.map((x) => x.key), ['k1'], 'work claims carry active claims only');

    // Simulate a concurrent write landing while the read snapshot
    // is being captured: hijack the first getSetting call inside
    // the transaction to rename O1. The in-flight response must
    // keep the captured revision and title; the next read sees it.
    const repo = c.repo;
    const original = repo.getSetting.bind(repo);
    let fired = false;
    repo.getSetting = (name, key) => {
      if (!fired) {
        fired = true;
        const cur = repo.getObjective('mara/O1');
        repo.upsertObjective({ ...cur, title: 'After' });
      }
      return original(name, key);
    };
    try {
      w = await c.work();
    } finally {
      repo.getSetting = original;
    }
    assert.equal(fired, true);
    const seen = w.objectives.find((o) => o.id === 'mara/O1');
    assert.equal(seen.title, 'Before', 'mid-read write must not leak into the captured response');
    assert.ok(w.objectives.every((o) => (o.revision ?? 0) <= w.revision),
      'no record in the response carries a revision past the response revision');
    const next = await c.work();
    assert.equal(next.objectives.find((o) => o.id === 'mara/O1').title, 'After');
    assert.ok(next.revision > w.revision);

    // Concurrent HTTP reads/writes keep every response consistent.
    const responses = await Promise.all([
      c.work(), c.work(), c.board(), c.work(),
      c.putSignalApi('run', 'run-live', { state: 'complete' }),
      c.work(),
    ]);
    const workBodies = responses.filter((r) => r && r.candidates);
    assert.equal(workBodies.length, 4, 'every concurrent work read is checked');
    for (const body of workBodies) {
      assert.ok(body.objectives.every((o) => (o.revision ?? 0) <= body.revision));
    }
    // c.board() resolves to the response wrapper; the projection is
    // its body. Unwrap it (and prove one board was really collected,
    // so this loop can never pass vacuously again).
    const boards = responses.filter((r) => r && r.body && r.body.goals).map((r) => r.body);
    assert.equal(boards.length, 1, 'the concurrent board read is actually checked');
    for (const body of boards) {
      assert.ok(Number.isInteger(body.revision), 'board body carries its revision');
      for (const goal of body.goals) {
        for (const o of goal.objectives) {
          assert.ok((o.revision ?? 0) <= body.revision,
            `board objective ${o.id} revision ${o.revision} past board revision ${body.revision}`);
        }
      }
    }
  } finally { await c.svc.close(); }
});

test('13b absent focus is captured as empty: a focus write landing after capture cannot re-tier the in-flight read', async () => {
  const c = await makeCase();
  try {
    c.addGoal();
    c.addQuest();
    c.addObj('mara/O1', { goal_id: 'mara/G1', quest: 'mara/G1/Q1', title: 'Focus probe' });
    // No focus record exists for mara at capture time. Hijack the
    // first getSetting call inside the snapshot (which runs after
    // getFocus has already captured the absence) to set focus
    // concurrently: the in-flight response must keep the captured
    // empty focus (tier 3), and only the next read may see tier 2.
    assert.equal(c.repo.getFocus('mara'), null, 'precondition: focus is absent');
    const repo = c.repo;
    const original = repo.getSetting.bind(repo);
    let fired = false;
    repo.getSetting = (name, key) => {
      if (!fired) {
        fired = true;
        repo.setFocus('mara', ['mara/G1/Q1']);
      }
      return original(name, key);
    };
    let w;
    try {
      w = await c.work();
    } finally {
      repo.getSetting = original;
    }
    assert.equal(fired, true, 'concurrent focus write landed during capture');
    assert.deepEqual(repo.getFocus('mara').focus, ['mara/G1/Q1'], 'focus write really landed');
    const inflight = c.cand(w, 'mara/O1');
    assert.ok(inflight, 'objective is a candidate in the in-flight read');
    assert.equal(inflight.tier, 3, 'captured absent focus stays empty for this read, not reread as tier 2');
    assert.equal(w.revision < (repo.getFocus('mara').revision ?? Infinity), true,
      'response revision predates the concurrent focus write');
    const next = await c.work();
    assert.equal(c.cand(next, 'mara/O1').tier, 2, 'fresh focus changes the next read');
  } finally { await c.svc.close(); }
});

test('14 missing objective context keeps the prior wire message naming the id', async () => {
  const c = await makeCase();
  try {
    const missing = await c.svc.request(
      'GET', '/v1/leaders/mara/objectives/mara/NOPE/context', { token: MAIN_READ },
    );
    assert.equal(missing.status, 404, JSON.stringify(missing.body));
    assert.equal(missing.body.code, 'not_found');
    assert.equal(missing.body.message, 'objective mara/NOPE not found');
    assert.equal(missing.body.field, 'id');
    // Cross-leader reads stay the frozen generic 404 (NOT-1650 case
    // serve-objective-context-cross-leader-404): existence of another
    // leader's objective is not disclosed by the message.
    c.addObj('jin/O1', { title: "Another leader's work" });
    const cross = await c.svc.request(
      'GET', '/v1/leaders/mara/objectives/jin/O1/context', { token: MAIN_READ },
    );
    assert.equal(cross.status, 404, JSON.stringify(cross.body));
    assert.equal(cross.body.message, 'objective not found');
  } finally { await c.svc.close(); }
});

test('15 board snapshot projects client-cap readiness; service cap rule matches the board derivation', async () => {
  const c = await makeCase();
  try {
    const SECRET_BODY = 'sk-fixture-tool-secret-9';
    c.signal('client-cap', 'claude-code', {
      client: 'claude-code', label: 'Claude Code', state: 'ready', capped: false,
      plan: 'Owner subscription', used: 40, limit: 100,
      reset_at: '2026-01-21T00:00:00-08:00', api_token: SECRET_BODY,
    });
    c.signal('client-cap', 'codex', {
      client: 'codex', state: 'capped', capped: true,
      plan: 'Owner subscription', used: 100, limit: 100,
      until: '2026-01-21T00:00:00-08:00',
    });
    // Past informational reset_at, no until: still capped here,
    // so a board must never read this shape as spendable/reset.
    c.signal('client-cap', 'cursor', {
      client: 'cursor', state: 'capped', capped: true,
      used: 100, limit: 100, reset_at: '2026-01-19T00:00:00-08:00',
    });
    // Past service-recognized until: released here.
    c.signal('client-cap', 'gemini-cli', {
      client: 'gemini-cli', state: 'capped', capped: true,
      used: 100, limit: 100,
      until: '2026-01-19T00:00:00-08:00', reset_at: '2026-01-19T00:00:00-08:00',
    });
    // Exhausted by the numbers alone: capped here too.
    c.signal('client-cap', 'windsurf', {
      client: 'windsurf', state: 'ready', capped: false, used: 100, limit: 100,
    });

    const res = await c.board();
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const byKey = Object.fromEntries(
      res.body.signals.filter((s) => s.kind === 'client-cap').map((s) => [s.key, s]));
    assert.equal(byKey['claude-code'].body.plan, 'Owner subscription',
      'board projection carries the plan');
    assert.equal(byKey['claude-code'].body.used, 40, 'board projection carries used');
    assert.equal(byKey['claude-code'].body.limit, 100, 'board projection carries limit');
    assert.equal(byKey['claude-code'].body.capped, false, 'board projection carries capped');
    assert.equal(byKey['claude-code'].body.reset_at, '2026-01-21T00:00:00-08:00');
    assert.equal(byKey['codex'].body.until, '2026-01-21T00:00:00-08:00',
      'board projection carries the hold-until');
    assert.ok(!JSON.stringify(byKey['claude-code']).includes(SECRET_BODY),
      'board projection drops credential body fields');

    const w = await c.work();
    assert.ok(w.capped_clients.includes('codex'), 'future until caps at the service');
    assert.ok(w.capped_clients.includes('cursor'),
      'past reset_at without until still caps at the service');
    assert.ok(!w.capped_clients.includes('gemini-cli'),
      'past until releases at the service');
    assert.ok(w.capped_clients.includes('windsurf'),
      'used >= limit caps at the service');
    assert.ok(!w.capped_clients.includes('claude-code'),
      'ready tool under its limit is not capped');
  } finally { await c.svc.close(); }
});

test('SQLite projections reuse validated reads but respect filters, expiry, authorization and writes', async (t) => {
  const { SqliteRepository } = await import('../src/sqlite_repository.mjs');
  const repo = new SqliteRepository(':memory:');
  const clock = new FixedClock(NOW);
  const svc = await startService({ mode: 'serve', clock, repo });
  t.after(async () => { await svc.close(); repo.close(); });
  const token = { id: 'reader', leader: 'mara', scopes: ['read:mara'], _secret: 'reader' };
  repo.putToken(token);
  repo.upsertObjective(objective('mara/A', { dealer_issue: 'issue' }));
  repo.putSignal({ kind: 'dealer-issue', key: 'issue', leader: 'mara', observed_at: NOW, body: { state: 'live' } });
  const get = (path, headers = {}) => svc.request('GET', '/v1/leaders/mara/' + path, { token: 'reader', headers });
  const first = await get('board');
  assert.equal(first.status, 200);
  assert.equal(first.body.signals[0].state, 'live');
  const rows = repo.projectionRows('objectives');
  assert.throws(() => { rows[0].title = 'poison'; });
  clock._ms += 1000;
  const second = await get('board');
  assert.equal(second.body.generated_at, clock.nowIso());
  assert.equal((await get('board', { 'If-None-Match': first.headers.etag })).status, 304);
  clock._ms += 3600000;
  assert.equal((await get('board')).body.signals[0].state, 'unknown');
  assert.equal((await get('objectives')).body.items.length, 1);
  assert.equal((await get('objectives?status=done')).body.items.length, 0);
  repo.putObjectiveEvent({ objective_id: 'mara/A', kind: 'evidence', body: 'proof' });
  assert.equal(repo.projectionRows('objectives'), rows);
  assert.equal(repo.projectionRows('objective_events').length, 1);
  assert.throws(() => repo.atomic(() => {
    repo.upsertObjective(objective('mara/B'));
    assert.equal(repo.projectionRows('objectives').length, 2);
    throw new Error('rollback');
  }), /rollback/);
  assert.equal((await get('objectives')).body.items.length, 1);
  repo.upsertObjective(objective('mara/B'));
  assert.equal((await get('objectives')).body.items.length, 2);
  assert.equal((await get('board')).body.goals[0].objectives.length, 2);
  repo.putToken({ ...token, revoked: true });
  assert.equal((await get('board')).status, 401);
});

test('16 finished_open: one row per reason with right kind and since (NOT-1913)', async () => {
  const c = await makeCase();
  try {
    finishedOpenFixture(c);
    const w = await c.work();
    assert.ok(Array.isArray(w.finished_open), 'work view carries finished_open');
    assert.deepEqual(finishedRows(w), FINISHED_OPEN_SIX);
    for (const row of w.finished_open) {
      assert.equal(typeof row.detail, 'string', row.reason);
      assert.ok(row.detail.length > 0 && !row.detail.includes('\n'), row.reason);
    }
  } finally { await c.svc.close(); }
});

test('17 finished_open: rows leave on close, cancel, and a leader evidence line at/after since (NOT-1913)', async () => {
  const c = await makeCase();
  try {
    finishedOpenFixture(c);
    const write = async (path, body, oid) => {
      const res = await c.svc.request('POST', path, {
        body, token: MAIN_WRITE,
        headers: {
          'Idempotency-Key': `fo-${oid}-${Math.random()}`,
          'If-Match': String(c.repo.getObjective(oid).version),
        },
      });
      assert.ok(res.status < 400, `${path}: ${JSON.stringify(res.body)}`);
      return res;
    };
    // An evidence line dated before the row's since (run ended
    // 2026-01-19T17:00Z; this line is 16:00Z) does not clear it.
    c.repo.putObjectiveEvent({
      id: 'mara/O-run/E-before', objective_id: 'mara/O-run', leader: 'mara',
      kind: 'evidence', body: 'earlier fixture note', at: '2026-01-19T08:00:00-08:00',
    });
    let w = await c.work();
    assert.deepEqual(finishedRows(w), FINISHED_OPEN_SIX);

    // One leader evidence line written at NOW (after O-dealer's
    // since) saying why it stays open clears that row.
    await write(
      '/v1/leaders/mara/objectives/mara/O-dealer/evidence',
      { body: 'fixture: stays open, awaiting review' }, 'mara/O-dealer',
    );
    w = await c.work();
    assert.ok(!finishedRows(w).some((r) => r.id === 'mara/O-dealer'), 'evidence at/after since clears');

    // A done close and a cancel each remove their row.
    const closed = await write(
      '/v1/leaders/mara/objectives/mara/O-wait/record',
      { status: 'done', source: 'fixture-close', summary: 'fixture close' }, 'mara/O-wait',
    );
    assert.equal(closed.body.status, 'done');
    await write(
      '/v1/leaders/mara/objectives/mara/O-run/record',
      { status: 'canceled', source: 'fixture-cancel', summary: 'fixture cancel' }, 'mara/O-run',
    );
    w = await c.work();
    assert.deepEqual(finishedRows(w), [
      FINISHED_OPEN_SIX[0], // quest_past_date
      FINISHED_OPEN_SIX[1], // quest_idle
      FINISHED_OPEN_SIX[3], // owner_answered (earlier evidence did not clear the list)
    ]);
  } finally { await c.svc.close(); }
});

test('19 finished_open repairs: leader wording clears, settlement does not, unrelated dealer signal ignored, journal failure diagnosed (NOT-1913)', async () => {
  const c = await makeCase();
  try {
    finishedOpenFixture(c);
    // A done dealer signal keyed by the objective id (and one naming
    // it in its body) for an objective with no dealer_issue is not
    // that objective's dealer signal and must not create a row.
    c.addObj('mara/O-dealer-unrelated', { title: 'Unrelated dealer fixture' });
    c.repo.putSignal({
      kind: 'dealer-issue', key: 'mara/O-dealer-unrelated', leader: 'mara',
      body: { state: 'done' }, observed_at: '2026-01-18T09:00:00-08:00',
      version: 1, extra: {},
    });
    c.repo.putSignal({
      kind: 'dealer-issue', key: 'dealer-unrelated-2', leader: 'mara',
      body: { state: 'merged', objective_id: 'mara/O-dealer-unrelated' },
      observed_at: '2026-01-18T09:00:00-08:00', version: 1, extra: {},
    });
    let w = await c.work();
    assert.deepEqual(finishedRows(w), FINISHED_OPEN_SIX,
      'unrelated dealer signals create no dealer_done row');

    const post = async (path, body, oid) => {
      const res = await c.svc.request('POST', path, {
        body, token: MAIN_WRITE,
        headers: {
          'Idempotency-Key': `fo19-${oid}-${Math.random()}`,
          'If-Match': String(c.repo.getObjective(oid).version),
        },
      });
      assert.ok(res.status < 400, `${path}: ${JSON.stringify(res.body)}`);
      return res;
    };

    // Settlement's own run-end evidence (recorded origin settlement)
    // does not clear the row it creates: since moves to the run end.
    await post(
      '/v1/leaders/mara/objectives/mara/O-run/run-end',
      { run: 'run-ended-1', state: 'complete' }, 'mara/O-run',
    );
    w = await c.work();
    assert.deepEqual(
      finishedRows(w).find((r) => r.id === 'mara/O-run'),
      {
        kind: 'objective', id: 'mara/O-run', reason: 'run_ended',
        since: '2026-01-20T20:00:00Z',
      },
      'settlement evidence does not clear its own row',
    );

    // A leader evidence line whose wording starts like a settlement
    // line clears the row: the wording is the leader's, the origin
    // (leader endpoint) is what counts.
    await post(
      '/v1/leaders/mara/objectives/mara/O-run/evidence',
      { body: 'run-end review pending: stays open for a fixture reason' },
      'mara/O-run',
    );
    w = await c.work();
    assert.ok(!finishedRows(w).some((r) => r.id === 'mara/O-run'),
      'leader evidence clears regardless of its wording');

    // A failed journal read is diagnosed with its cause and the
    // unaffected rows still return (the list is partial, not silent).
    const repo = c.repo;
    const original = repo.listEvents.bind(repo);
    repo.listEvents = () => { throw new Error('fixture journal unreadable'); };
    try {
      w = await c.work();
    } finally {
      repo.listEvents = original;
    }
    assert.ok(
      (w.diagnostics ?? []).some(
        (d) => d.code === 'journal_events_unreadable'
          && String(d.message).includes('fixture journal unreadable'),
      ),
      JSON.stringify(w.diagnostics),
    );
    assert.ok(finishedRows(w).some((r) => r.id === 'mara/O-dealer'),
      'unaffected rows still return when the journal cannot be read');
    assert.ok(finishedRows(w).some((r) => r.reason === 'quest_past_date'),
      'quest rows still return when the journal cannot be read');
  } finally { await c.svc.close(); }
});

test('20 finished_open: a normal answer through the endpoint still rows owner_answered (NOT-1913)', async () => {
  const c = await makeCase();
  try {
    // A normal owner answer stores an answer event and clears the
    // stored ask (state.test.mjs test 9). The owner_answered row
    // must survive that: the ask time remains as asked_at (and the
    // ask_updated stamp), so the answer is still newer than the ask.
    c.addObj('mara/O-normal-answer', {
      title: 'Normal answer fixture', waiting_on: 'owner', check_by: '2026-02-01',
      ask: 'Fixture question?', asked_at: '2026-01-17T09:00:00-08:00',
    });
    let w = await c.work();
    assert.deepEqual(finishedRows(w), [], 'no row before the answer');
    const ans = await c.svc.request(
      'POST', '/v1/leaders/mara/objectives/mara/O-normal-answer/answer',
      {
        body: { body: 'fixture normal answer' }, token: MAIN_WRITE,
        headers: {
          'Idempotency-Key': `fo20-${Math.random()}`,
          'If-Match': String(c.repo.getObjective('mara/O-normal-answer').version),
        },
      },
    );
    assert.equal(ans.status, 200, JSON.stringify(ans.body));
    const stored = c.repo.getObjective('mara/O-normal-answer');
    assert.equal(stored.ask, null, 'the answer endpoint clears the stored ask');
    assert.equal(stored.waiting_on, 'none');
    w = await c.work();
    assert.deepEqual(finishedRows(w), [{
      kind: 'objective', id: 'mara/O-normal-answer', reason: 'owner_answered',
      since: '2026-01-20T20:00:00Z',
    }], 'the triggering answer does not clear its own row');
    // A leader evidence line at/after the answer still clears it.
    const ev = await c.svc.request(
      'POST', '/v1/leaders/mara/objectives/mara/O-normal-answer/evidence',
      {
        body: { body: 'fixture: stays open after the normal answer' },
        token: MAIN_WRITE,
        headers: {
          'Idempotency-Key': `fo20-ev-${Math.random()}`,
          'If-Match': String(c.repo.getObjective('mara/O-normal-answer').version),
        },
      },
    );
    assert.equal(ev.status, 200, JSON.stringify(ev.body));
    w = await c.work();
    assert.deepEqual(finishedRows(w), [], 'leader evidence at/after since clears');
  } finally { await c.svc.close(); }
});

test('18 finished_open: unreadable events are diagnosed, other rows return, start and done close still succeed (NOT-1913)', async () => {
  const c = await makeCase();
  try {
    finishedOpenFixture(c);
    // A startable listed objective: its run ended fresh at NOW.
    c.addObj('mara/O-startable', { title: 'Startable listed fixture' });
    c.addAttempt('mara/O-startable', 'mara/O-startable/A1', 'start-run', 'complete');
    c.signal('run', 'start-run', { state: 'complete' });
    c.addResult('start-run');
    let w = await c.work();
    const startableRow = finishedRows(w).find((r) => r.id === 'mara/O-startable');
    assert.deepEqual(startableRow, {
      kind: 'objective', id: 'mara/O-startable', reason: 'run_ended',
      since: '2026-01-20T20:00:00Z',
    });

    // Events that cannot be read: named under diagnostics, and
    // every other row still returns.
    const repo = c.repo;
    const original = repo.listObjectiveEvents.bind(repo);
    repo.listObjectiveEvents = (oid, kind) => {
      if (oid === 'mara/O-run') throw new Error('fixture unreadable');
      return original(oid, kind);
    };
    try {
      w = await c.work();
    } finally {
      repo.listObjectiveEvents = original;
    }
    assert.ok(
      (w.diagnostics ?? []).some(
        (d) => d.objective_id === 'mara/O-run' && d.code === 'objective_events_unreadable',
      ),
      JSON.stringify(w.diagnostics),
    );
    assert.ok(finishedRows(w).some((r) => r.id === 'mara/O-dealer'), 'other rows still return');
    assert.ok(finishedRows(w).some((r) => r.reason === 'quest_idle'), 'quest rows still return');

    // The list never refuses or delays a write: a start and then a
    // done close on the listed objective both succeed.
    const start = await c.svc.request(
      'POST', '/v1/leaders/mara/objectives/mara/O-startable/attempts',
      {
        body: {}, token: MAIN_WRITE,
        headers: {
          'Idempotency-Key': `fo-start-${Math.random()}`,
          'If-Match': String(repo.getObjective('mara/O-startable').version),
        },
      },
    );
    assert.equal(start.status, 201, JSON.stringify(start.body));
    const close = await c.svc.request(
      'POST', '/v1/leaders/mara/objectives/mara/O-startable/record',
      {
        body: { status: 'done', source: 'start-run' }, token: MAIN_WRITE,
        headers: {
          'Idempotency-Key': `fo-close-${Math.random()}`,
          'If-Match': String(repo.getObjective('mara/O-startable').version),
        },
      },
    );
    assert.equal(close.status, 200, JSON.stringify(close.body));
    assert.equal(close.body.status, 'done');
    w = await c.work();
    assert.ok(!finishedRows(w).some((r) => r.id === 'mara/O-startable'), 'closed row leaves the list');
  } finally { await c.svc.close(); }
});

// Clearance-first counterpart to test 17: every clearance write runs
// before the first finished_open assertion, so the assertion that
// fails without the feature is the clearance assertion itself (the
// expected list contains only the uncleared rows), not a row-presence
// check earlier in the test.
test('21 finished_open clearance: close, cancel and at/after evidence remove rows; before-since evidence does not (NOT-1913)', async () => {
  const c = await makeCase();
  try {
    finishedOpenFixture(c);
    const write = async (path, body, oid) => {
      const res = await c.svc.request('POST', path, {
        body, token: MAIN_WRITE,
        headers: {
          'Idempotency-Key': `fo21-${oid}-${Math.random()}`,
          'If-Match': String(c.repo.getObjective(oid).version),
        },
      });
      assert.ok(res.status < 400, `${path}: ${JSON.stringify(res.body)}`);
      return res;
    };
    // Before-since evidence on O-answered (17:00Z, before its 18:00Z
    // answer): must not clear its row.
    c.repo.putObjectiveEvent({
      id: 'mara/O-answered/E-before', objective_id: 'mara/O-answered', leader: 'mara',
      kind: 'evidence', body: 'earlier fixture note', at: '2026-01-18T09:00:00-08:00',
    });
    // At/after-since leader evidence clears O-dealer; a done close
    // removes O-wait; a cancel removes O-run.
    await write(
      '/v1/leaders/mara/objectives/mara/O-dealer/evidence',
      { body: 'fixture: stays open, awaiting review' }, 'mara/O-dealer',
    );
    await write(
      '/v1/leaders/mara/objectives/mara/O-wait/record',
      { status: 'done', source: 'fixture-close', summary: 'fixture close' }, 'mara/O-wait',
    );
    await write(
      '/v1/leaders/mara/objectives/mara/O-run/record',
      { status: 'canceled', source: 'fixture-cancel', summary: 'fixture cancel' }, 'mara/O-run',
    );
    const w = await c.work();
    assert.deepEqual(finishedRows(w), [
      FINISHED_OPEN_SIX[0], // quest_past_date
      FINISHED_OPEN_SIX[1], // quest_idle
      FINISHED_OPEN_SIX[3], // owner_answered: before-since evidence did not clear it
    ], 'rows leave on close, cancel and at/after evidence; before-since evidence does not clear');
  } finally { await c.svc.close(); }
});

// NOT-1919: a nonempty Quest lead routes every Objective in the Quest
// first (work reads and the attempt gate share workLeadOf), ahead of a
// live Objective lead. Empty/lead-less Quest leads and misc keep the
// previous fallbacks: live Objective lead, then main fallback for a
// present-but-empty/dead owner, legacy pool for unlabelled misc rows.
// A confirmed-ended Quest lead falls to main (never to the Objective
// lead); an unknown Quest lead stays queued to that lead.
test('22 NOT-1919 nonempty Quest lead routes every Objective first; versioned change moves routing without rewriting Objectives', async () => {
  const A = 'claude:quest-a';
  const B = 'claude:obj-b';
  const C = 'claude:quest-c';
  const oid = 'mara/O1919';
  const qid = 'mara/G1/Q1';

  async function routingCase({ questOver = {}, objOver = {}, signals = {}, withQuest = true } = {}) {
    const c = await makeCase();
    c.signal('session', MAIN, { state: 'live', main: true });
    for (const [k, v] of Object.entries(signals)) c.signal('session', k, v);
    if (withQuest) {
      c.addGoal('mara/G1');
      c.addQuest(qid, questOver);
    }
    c.addObj(oid, {
      goal_id: withQuest ? 'mara/G1' : null,
      quest: withQuest ? qid : 'misc',
      no_goal_reason: withQuest ? null : 'misc fixture',
      session: B, raised_in: B,
      ...objOver,
    });
    const workAs = async (s) => {
      const r = await c.svc.request('GET',
        `/v1/leaders/mara/work?session=${encodeURIComponent(s)}`, { token: MAIN_WRITE });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      return r.body;
    };
    const sees = async (s) => c.candIds(await workAs(s)).includes(oid);
    return { c, workAs, sees };
  }

  async function expectOnly(opts, expected, label) {
    const { c, sees } = await routingCase(opts);
    try {
      for (const s of [A, B, C, MAIN]) {
        assert.equal(await sees(s), s === expected, `${label}: ${s} sees=${s === expected}`);
      }
    } finally { await c.svc.close(); }
  }

  // Quest lead A with live Objective lead B: A gets the work.
  // Dispatch is not gated by that route (NOT-1984): B's admission
  // succeeds and leaves the Quest lead at A; a versioned change to C
  // (stale refused) moves the next route to C without rewriting the
  // Objective.
  {
    const { c, sees } = await routingCase({
      questOver: { lead: A },
      objOver: { lead: B },
      signals: { [A]: { state: 'live' }, [B]: { state: 'live' }, [C]: { state: 'live' } },
    });
    try {
      assert.equal(await sees(A), true, 'Quest lead A selects work over live Objective lead B');
      assert.equal(await sees(B), false, 'Objective lead B does not select work under Quest lead A');
      assert.equal(await sees(MAIN), false, 'main gets no duplicate while Quest lead is live');
      const setLead = (lead, version) => c.svc.request('POST',
        `/v1/leaders/mara/quests/${qid}/update`, {
          body: { lead, session: C }, token: MAIN_WRITE,
          headers: { 'Idempotency-Key': `not1919-${lead}-${version}`, 'If-Match': String(version) },
        });
      const stale = await setLead(C, 99);
      assert.equal(stale.status, 409, JSON.stringify(stale.body));
      assert.equal(stale.body.code, 'version_conflict');
      assert.equal(c.repo.getQuest(qid).lead, A, 'stale version refuses overwrite');
      const fresh = await setLead(C, c.repo.getQuest(qid).version);
      assert.equal(fresh.status, 200, JSON.stringify(fresh.body));
      assert.equal(fresh.body.lead, C);
      assert.equal(c.repo.getObjective(oid).lead, B, 'Objective lead is not rewritten by the Quest change');
      assert.equal(await sees(C), true, 'new Quest lead C receives the next work');
      assert.equal(await sees(A), false, 'previous Quest lead no longer selects work');
      assert.equal(await sees(B), false, 'Objective lead B still does not select work');
      assert.equal(await sees(MAIN), false, 'main still gets no duplicate under live Quest lead C');
      // NOT-1984, after the routing checks above (a created attempt
      // would block the Objective): B may dispatch despite the route
      // to C, and the Quest lead is unchanged.
      const otherLaunch = await c.svc.request('POST', `/v1/leaders/mara/objectives/${oid}/attempts`, {
        body: { session: B }, token: MAIN_WRITE,
        headers: {
          'Idempotency-Key': 'not1919-denied',
          'If-Match': String(c.repo.getObjective(oid).version),
        },
      });
      assert.equal(otherLaunch.status, 201, JSON.stringify(otherLaunch.body));
      assert.equal(c.repo.getQuest(qid).lead, C, 'non-routed dispatch leaves the Quest lead unchanged');
    } finally { await c.svc.close(); }
  }

  await expectOnly({
    withQuest: false, objOver: { lead: B },
    signals: { [B]: { state: 'live' } },
  }, B, 'misc with live Objective lead B');
  await expectOnly({
    questOver: { lead: null }, objOver: { lead: B },
    signals: { [B]: { state: 'live' } },
  }, B, 'empty Quest lead with live Objective lead B');
  await expectOnly({
    questOver: { lead: null }, objOver: { lead: null },
    signals: { [B]: { state: 'live' } },
  }, MAIN, 'empty Quest lead with no Objective lead');
  await expectOnly({
    questOver: { lead: null }, objOver: { lead: B },
    signals: { [B]: { state: 'ended' } },
  }, MAIN, 'empty Quest lead with ended Objective lead B');
  await expectOnly({
    questOver: { lead: null }, objOver: { lead: B },
    signals: {},
  }, B, 'empty Quest lead with unknown Objective lead B stays queued to B');
  await expectOnly({
    questOver: { lead: A }, objOver: { lead: B },
    signals: { [A]: { state: 'ended' }, [B]: { state: 'live' } },
  }, MAIN, 'confirmed-ended Quest lead falls to main, not to live Objective lead B');
  await expectOnly({
    questOver: { lead: A }, objOver: { lead: B },
    signals: { [B]: { state: 'live' } },
  }, A, 'unknown Quest lead stays queued to A (no main fallback, no Objective lead)');
  await expectOnly({
    questOver: {}, objOver: { lead: B },
    signals: { [B]: { state: 'live' } },
  }, B, 'lead-less (legacy) Quest with live Objective lead B');
  await expectOnly({
    questOver: { extra: { lead: A } }, objOver: { lead: B },
    signals: { [A]: { state: 'live' }, [B]: { state: 'live' } },
  }, A, 'legacy Quest lead in extra.lead routes first');

  // Misc with no Objective lead keeps the legacy unlabeled pool: an
  // explicit caller still selects the unlabelled row.
  {
    const { c, sees } = await routingCase({
      withQuest: false,
      objOver: { lead: null, session: null, raised_in: null },
      signals: { [B]: { state: 'live' } },
    });
    try {
      assert.equal(await sees(B), true, 'misc with no Objective lead keeps legacy pool selection');
    } finally { await c.svc.close(); }
  }
});

// NOT-1932: before the owner yes the work view shows the missing
// answer while still accepting the quest's work; recording the yes
// clears the notice without changing quest state. Misc work keeps
// its semantics (no quest, no yes notice).
test('23 NOT-1932 work shows missing owner yes, accepts work, recording clears notice', async () => {
  const c = await makeCase();
  try {
    c.addGoal('mara/G1');
    const qid = 'mara/G1/Q1';
    c.addQuest(qid, { why: 'fixture why', by: '2026-03-01' });
    c.addObj('mara/O-yes', {
      title: 'Quest work before yes', goal_id: 'mara/G1', quest: qid, no_goal_reason: null,
    });
    c.addObj('mara/O-misc', { title: 'Misc fixture work' });
    let w = await c.work();
    assert.ok(
      (w.missing_owner_yes ?? []).some((r) => r.quest_id === qid && r.reason === 'owner_yes_missing'),
      `missing owner yes notice, got ${JSON.stringify(w.missing_owner_yes)}`,
    );
    assert.ok(!(w.missing_owner_yes ?? []).some((r) => r.quest_id === 'misc'));
    assert.ok(c.candIds(w).includes('mara/O-yes'), 'work is accepted before the yes');
    assert.ok(w.miscellaneous.some((o) => o.id === 'mara/O-misc'), 'misc semantics preserved');

    const res = await c.svc.request('POST', `/v1/leaders/mara/quests/${qid}/update`, {
      body: { owner_yes: { answer: 'Yes, go ahead', source: 'owner chat' } },
      token: MAIN_WRITE,
      headers: {
        'Idempotency-Key': 'owner-yes',
        'If-Match': String(c.repo.getQuest(qid).version),
      },
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(c.repo.getQuest(qid).state, 'active', 'recording the yes changes no state');

    w = await c.work();
    assert.ok(!(w.missing_owner_yes ?? []).some((r) => r.quest_id === qid),
      'recording the yes clears the notice');
    assert.ok(c.candIds(w).includes('mara/O-yes'), 'work still accepted after the yes');
  } finally { await c.svc.close(); }
});

// NOT-1932: a paused quest stays off finished-but-open even when its
// date has passed and all its objectives are finished; resume
// restores finished-but-open eligibility.
test('24 NOT-1932 paused quest stays off finished_open; resume restores it', async () => {
  const c = await makeCase();
  try {
    c.addGoal('mara/G1');
    const qid = 'mara/G1/Q7';
    c.addQuest(qid, { by: '2026-01-10' });
    c.addObj('mara/O-paused-done', {
      goal_id: 'mara/G1', quest: qid, status: 'done', title: 'Paused quest done work',
      extra: { done_date: '2026-01-15' },
    });
    const questCall = async (body, key) => {
      const res = await c.svc.request('POST', `/v1/leaders/mara/quests/${qid}/update`, {
        body, token: MAIN_WRITE,
        headers: { 'Idempotency-Key': key, 'If-Match': String(c.repo.getQuest(qid).version) },
      });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      return res.body;
    };
    // Sanity: active + overdue + all-finished rows the quest.
    let w = await c.work();
    assert.ok(finishedRows(w).some((r) => r.id === qid && r.reason === 'quest_past_date'),
      'active overdue quest rows finished_open');

    const paused = await questCall(
      { state: 'paused', pause_reason: 'owner asked to park it' }, 'not1932-pause');
    assert.equal(paused.state, 'paused');
    w = await c.work();
    assert.ok(!finishedRows(w).some((r) => r.id === qid),
      `paused quest stays off finished_open, got ${JSON.stringify(finishedRows(w))}`);
    assert.ok(!(w.quest_close ?? []).some((r) => r.quest_id === qid),
      'paused quest stays off quest_close too');

    const resumed = await questCall({ state: 'active' }, 'not1932-resume');
    assert.equal(resumed.state, 'active');
    assert.equal(resumed.pause_reason, null);
    w = await c.work();
    assert.ok(finishedRows(w).some((r) => r.id === qid && r.reason === 'quest_past_date'),
      'resume restores finished_open eligibility');
  } finally { await c.svc.close(); }
});

// NOT-1932: dropping a quest reads back a distinct outcome from a
// done close; open objectives are unchanged and appear on
// finished-but-open (quest_closed) for leader action; the owner word
// reopens and the row leaves.
test('25 NOT-1932 dropped vs done outcomes distinct; open objectives row quest_closed', async () => {
  const c = await makeCase();
  try {
    c.addGoal('mara/G1');
    const droppedQ = 'mara/G1/Q8';
    const doneQ = 'mara/G1/Q9';
    c.addQuest(droppedQ, { by: '2026-03-01' });
    c.addObj('mara/O-drop-open', {
      goal_id: 'mara/G1', quest: droppedQ, title: 'Still open on dropped quest',
      waiting_on: 'other', check_by: '2026-03-01',
    });
    c.addQuest(doneQ, { done_when: 'finish line met' });
    c.addObj('mara/O-done1932', {
      goal_id: 'mara/G1', quest: doneQ, status: 'done', title: 'Done quest work',
    });
    c.addObj('mara/O-done-open', {
      goal_id: 'mara/G1', quest: doneQ, title: 'Still open on done quest',
      waiting_on: 'other', check_by: '2026-03-01',
    });
    // Done close with evidence reads back its own outcome. Closing
    // never refuses for open objectives and never touches them:
    // they stay open for leader action on finished-but-open.
    let res = await c.svc.request('POST', `/v1/leaders/mara/quests/${doneQ}/close`, {
      body: { evidence: 'finish line met by fixture' }, token: MAIN_WRITE,
      headers: { 'Idempotency-Key': 'not1932-close-done', 'If-Match': String(c.repo.getQuest(doneQ).version) },
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.state, 'done');
    assert.equal(res.body.outcome, 'done');
    assert.equal(c.repo.getObjective('mara/O-done-open').status, 'active',
      'open objective unchanged by the done close');

    res = await c.svc.request('POST', `/v1/leaders/mara/quests/${droppedQ}/close`, {
      body: {
        outcome: 'dropped', reason: 'owner agreed: scope moved elsewhere',
        owner_quote: 'drop the old quest', source: 'owner chat',
      },
      token: MAIN_WRITE,
      headers: { 'Idempotency-Key': 'not1932-drop', 'If-Match': String(c.repo.getQuest(droppedQ).version) },
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.state, 'dropped');
    assert.equal(res.body.outcome, 'dropped');
    assert.notEqual(res.body.outcome, c.repo.getQuest(doneQ).outcome);
    assert.equal(res.body.drop_reason, 'owner agreed: scope moved elsewhere');
    assert.equal(c.repo.getObjective('mara/O-drop-open').status, 'active',
      'open objective unchanged by the drop');

    let w = await c.work();
    assert.ok(finishedRows(w).some(
      (r) => r.kind === 'objective' && r.id === 'mara/O-done-open' && r.reason === 'quest_closed',
    ), `open objective on done-closed quest rows finished_open, got ${JSON.stringify(finishedRows(w))}`);
    assert.ok(finishedRows(w).some(
      (r) => r.kind === 'objective' && r.id === 'mara/O-drop-open' && r.reason === 'quest_closed',
    ), `open objective on dropped quest rows finished_open, got ${JSON.stringify(finishedRows(w))}`);
    assert.ok(!c.candIds(w).includes('mara/O-drop-open'), 'closed quest takes no fresh work');

    // Owner reopen: the quest_closed row leaves with the drop outcome.
    res = await c.svc.request('POST', `/v1/leaders/mara/quests/${droppedQ}/update`, {
      body: { state: 'active', owner_quote: 'bring it back', source: 'owner chat' },
      token: MAIN_WRITE,
      headers: { 'Idempotency-Key': 'not1932-reopen', 'If-Match': String(c.repo.getQuest(droppedQ).version) },
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.state, 'active');
    w = await c.work();
    assert.ok(!finishedRows(w).some((r) => r.id === 'mara/O-drop-open' && r.reason === 'quest_closed'),
      'reopen clears the quest_closed row');
  } finally { await c.svc.close(); }
});

// NOT-1932 repair: the quest_closed row's `since` derives from the
// actual close fact, never from the quest's update stamp. A leader
// touch on the open objective after closure dismisses the row; a
// later unrelated edit to the closed quest (why) must not restore it.
test('26 NOT-1932 quest_closed since is the actual close, not a later quest edit', async () => {
  const c = await makeCase();
  try {
    c.addGoal('mara/G1');
    const qid = 'mara/G1/Q26';
    c.addQuest(qid, {
      state: 'dropped', outcome: 'dropped', drop_reason: 'fixture drop',
      done: '2026-01-15', why: 'fixture why',
      extra: { closed_date: '2026-01-15' },
    });
    c.repo.appendEvent({
      type: 'quest.closed', leader: 'mara', entity_id: qid,
      at: '2026-01-15T12:00:00-08:00', body: { outcome: 'dropped' },
    });
    // Leader handled the open objective on 2026-01-17, after the close:
    // its stored update stamp is the touch that dismisses the row.
    c.addObj('mara/O26closed', {
      goal_id: 'mara/G1', quest: qid, title: 'Handled after close',
      waiting_on: 'other', check_by: '2026-03-01',
      updated_at: '2026-01-17T12:00:00-08:00',
    });
    const rowFor = (w) => finishedRows(w).find(
      (r) => r.id === 'mara/O26closed' && r.reason === 'quest_closed');
    let w = await c.work();
    assert.equal(rowFor(w), undefined,
      `leader touch after close dismisses quest_closed, got ${JSON.stringify(finishedRows(w))}`);

    // An unrelated edit to the closed quest changes its why. The
    // stored quest record after that edit carries a fresh
    // updated_at (2026-01-20, the fixed clock) — that stamp must
    // not become a synthetic close time restoring the row.
    const res = await c.svc.request('POST', `/v1/leaders/mara/quests/${qid}/update`, {
      body: { why: 'edited after handling the objective' }, token: MAIN_WRITE,
      headers: { 'Idempotency-Key': 'not1932-closed-since-edit', 'If-Match': String(c.repo.getQuest(qid).version) },
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.why, 'edited after handling the objective');
    c.repo.upsertQuest({
      ...c.repo.getQuest(qid), updated_at: '2026-01-20T12:00:00-08:00',
    });
    w = await c.work();
    assert.equal(rowFor(w), undefined,
      `quest edit does not restore a dismissed quest_closed row, got ${JSON.stringify(finishedRows(w))}`);
  } finally { await c.svc.close(); }
});

test('NOT-1927 work view warnings name each wait/merged code for visible rows and stay absent when clean', async () => {
  const c = await makeCase();
  try {
    c.addObj('mara/WARN1', { waiting_on: 'owner', ask: null, check_by: '2026-02-01' });
    c.addObj('mara/WARN2', { waiting_on: 'other', check_by: null });
    c.addObj('mara/WARN3', {
      waiting_on: 'none', ask: 'Approve?', asked_at: '2026-01-10T12:00:00-08:00',
      check_by: '2026-02-01',
    });
    c.addObj('mara/WARN4', {
      waiting_on: 'owner', ask: 'Approve?', asked_at: '2026-01-10T12:00:00-08:00',
      check_by: '2026-02-01',
    });
    c.answer('mara/WARN4', '2026-01-12');
    c.addObj('mara/WARN5', {
      done_tier: 'merged', done_check: 'work looks merged', waiting_on: 'none',
      check_by: '2026-02-01',
    });
    c.addObj('mara/CLEAN1', { waiting_on: 'none', check_by: '2026-02-01' });

    const w = await c.work();
    const codesFor = (oid) => (w.warnings ?? [])
      .filter((row) => row.objective_id === oid).map((row) => row.code);
    assert.deepEqual(codesFor('mara/WARN1'), ['ask_required']);
    assert.deepEqual(codesFor('mara/WARN2'), ['check_by_required']);
    assert.deepEqual(codesFor('mara/WARN3'), ['ask_needs_owner_wait']);
    assert.deepEqual(codesFor('mara/WARN4'), ['stale_ask']);
    assert.deepEqual(codesFor('mara/WARN5'), ['merged_check_unresolvable']);
    assert.deepEqual(codesFor('mara/CLEAN1'), []);
    // Every warning row names its objective in the shared shape.
    for (const row of w.warnings ?? []) {
      assert.equal(row.group, row.objective_id);
      assert.deepEqual(row.objective_ids, [row.objective_id]);
      assert.ok(typeof row.message === 'string' && row.message.length > 0);
    }
    // The existing read-side reviews are unchanged by the new list.
    assert.ok((w.status_reviews ?? []).some(
      (r) => r.code === 'owner_wait_without_ask' && r.objective_ids.includes('mara/WARN1')));
  } finally { await c.svc.close(); }
});

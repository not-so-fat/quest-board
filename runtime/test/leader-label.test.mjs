// NOT-1695 (HF-1): one shared leader credential, explicit chat labels.
//
// A single personal credential (no session bound to the token) must let
// chat A create and chat B update the same Objective: the optional
// `session` in leader mutation JSON (and the /work query) is an opaque
// `runtime:id` label that wins over any legacy token session, raised_in
// is stamped once on create and never changes, absent labels preserve
// the stored chat, and no caller is ever inferred to be main. Scoped
// service callbacks (signals/result tokens) can never drive leader
// writes or restamp the chat. Settlement accepts a bare ledger id as
// well as the qualified Objective id for the authorized Objective, and
// refuses every other leader, ledger, run or malformed prefix without
// mutation.
// Run: node --test runtime/test/leader-label.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FixedClock } from '../src/clock.mjs';
import { startService } from '../src/harness.mjs';

const NOW = '2026-01-20T12:00:00-08:00';
const CHAT_A = 'claude:chat-a';
const CHAT_B = 'claude:chat-b';
const MAIN = 'claude:main-1';
const RUN = 'rrun-2ff968706c385a1e9bfd7e28a0320a3b';
const SHARED = 't-shared-personal'; // write+read personal, no session bound
const MAINBOUND = 't-mainbound-personal'; // same scopes, legacy main session bound
const SIGNALS = 't-signals-only';
const RESULT = 't-result-run'; // bound to RUN only
const OTHER_RESULT = 't-result-other';

function fullObjective(oid, over = {}) {
  return {
    id: oid, leader: 'personal', title: `Title ${oid}`, label: null,
    owner: 'leader:personal', session: CHAT_A, raised_in: CHAT_A,
    status: 'active', waiting_on: 'none', check_by: null,
    goal_id: 'personal/G1', quest: 'personal/G1/Q1', no_goal_reason: null,
    parent: null, depends_on: [], keys: [], skip: false,
    action_class: 'internal', done_tier: null, done_check: null, client: null,
    wake: false, handed_over: false, reported: false, ask: null,
    asked_at: null, proposal_ids: [], recommendations: null,
    dealer_issue: null, routine_id: null, routine_firing_id: null,
    form: 'new', version: 1, extra: {}, ...over,
  };
}

async function setup() {
  const svc = await startService({ mode: 'serve', clock: new FixedClock(NOW) });
  const repo = svc.repo;
  const tok = (id, secret, leader, scopes, session, run = null) => repo.putToken({
    id, leader, label: id, scopes, session, run, revoked: false,
    _secret: secret, created_at: NOW, version: 1,
  });
  tok('tok-shared', SHARED, 'personal', ['write:personal', 'read:personal'], null);
  tok('tok-mainbound', MAINBOUND, 'personal', ['write:personal', 'read:personal'], MAIN);
  tok('tok-signals', SIGNALS, null, ['signals'], null);
  tok('tok-result', RESULT, null, [`result:${RUN}`], null, RUN);
  tok('tok-result-other', OTHER_RESULT, null, ['result:other-run'], null, 'other-run');
  repo.upsertGoal({
    id: 'personal/G1', leader: 'personal', title: 'Personal goal', why: null,
    priority: 1, review_date: null, state: 'active', banner: null, color: null,
    version: 1, extra: {},
  });
  repo.upsertQuest({
    id: 'personal/G1/Q1', leader: 'personal', goal_id: 'personal/G1',
    title: 'Personal quest', summary: null, state: 'active',
    done_when: 'done line', by: '2026-02-01', done: null, version: 1, extra: {},
  });
  repo.putSignal({
    kind: 'session', key: MAIN, leader: 'personal',
    body: { state: 'live', main: true }, observed_at: NOW, version: 1, extra: {},
  });
  let n = 0;
  const call = async (method, path, body = null, { token = SHARED, version = null } = {}) => {
    n += 1;
    const headers = {};
    if (method !== 'GET') headers['Idempotency-Key'] = `ll-${n}`;
    if (version != null) headers['If-Match'] = String(version);
    return svc.request(method, path, { body, token, headers });
  };
  const versionOf = (oid) => repo.getObjective(oid)?.version;
  return { svc, repo, call, versionOf };
}

test('1 shared credential: A creates, B updates/child/leftover/work, raised_in immutable, no main fallback', async () => {
  const { svc, repo, call, versionOf } = await setup();
  try {
    // A creates under the shared credential with an explicit chat label.
    const created = await call('POST', '/v1/leaders/personal/objectives', {
      form: 'new', title: 'Shared objective', goal_id: 'personal/G1',
      quest: 'personal/G1/Q1', session: CHAT_A,
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.session, CHAT_A);
    assert.equal(created.body.raised_in, CHAT_A);
    const oid = created.body.id;

    // B updates the same Objective under the same credential.
    const updated = await call('POST', `/v1/leaders/personal/objectives/${oid}/update`, {
      title: 'Shared objective renamed', session: CHAT_B,
    }, { version: versionOf(oid) });
    assert.equal(updated.status, 200, JSON.stringify(updated.body));
    assert.equal(updated.body.session, CHAT_B);
    assert.equal(updated.body.raised_in, CHAT_A, 'raised_in is stamped once on create');

    // Absent label on update preserves the stored chat history.
    const preserved = await call('POST', `/v1/leaders/personal/objectives/${oid}/update`, {
      title: 'Shared objective again',
    }, { version: versionOf(oid) });
    assert.equal(preserved.status, 200, JSON.stringify(preserved.body));
    assert.equal(preserved.body.session, CHAT_B, 'absent label preserves the existing chat');
    assert.equal(preserved.body.raised_in, CHAT_A);

    // raised_in can never be written by a client.
    const rev = repo.revision;
    const badRaised = await call('POST', `/v1/leaders/personal/objectives/${oid}/update`, {
      raised_in: CHAT_B, title: 'Hijack raised_in',
    }, { version: versionOf(oid) });
    assert.equal(badRaised.status, 422, JSON.stringify(badRaised.body));
    assert.equal(badRaised.body.code, 'immutable_field');
    assert.equal(badRaised.body.field, 'raised_in');
    assert.equal(repo.revision, rev);

    // Malformed (non runtime:id) labels are refused without mutation.
    const badLabel = await call('POST', '/v1/leaders/personal/objectives', {
      form: 'new', title: 'Bad label objective', quest: 'misc', session: 'no-colon-here',
    });
    assert.equal(badLabel.status, 422, JSON.stringify(badLabel.body));
    assert.equal(badLabel.body.field, '/session');
    assert.equal(repo.revision, rev);

    // B files a child and a leftover on A's anchored objective.
    const child = await call('POST', '/v1/leaders/personal/objectives', {
      form: 'child', title: 'B child item', parent: oid, session: CHAT_B, lead: CHAT_B,
    });
    assert.equal(child.status, 201, JSON.stringify(child.body));
    assert.equal(child.body.session, CHAT_B);
    assert.equal(child.body.raised_in, CHAT_B);
    assert.equal(child.body.parent, oid);

    const leftover = await call('POST', '/v1/leaders/personal/objectives', {
      form: 'leftover', title: 'B leftover item', parent: oid, session: CHAT_B, lead: CHAT_B,
    });
    assert.equal(leftover.status, 201, JSON.stringify(leftover.body));
    assert.equal(leftover.body.session, CHAT_B);
    assert.equal(leftover.body.raised_in, CHAT_B);

    // Unlabeled creation under the shared credential is allowed.
    const unlabeled = await call('POST', '/v1/leaders/personal/objectives', {
      form: 'new', title: 'Unlabeled shared objective', goal_id: 'personal/G1',
      quest: 'personal/G1/Q1',
    });
    assert.equal(unlabeled.status, 201, JSON.stringify(unlabeled.body));
    assert.equal(unlabeled.body.session, null);
    assert.equal(unlabeled.body.raised_in, null);

    // An A-labelled objective stays A-labelled until B updates it.
    const aOnly = await call('POST', '/v1/leaders/personal/objectives', {
      form: 'new', lead: CHAT_A, title: 'A only objective', goal_id: 'personal/G1',
      quest: 'personal/G1/Q1', session: CHAT_A,
    });
    assert.equal(aOnly.status, 201, JSON.stringify(aOnly.body));

    // Work reads: explicit label wins even over old main metadata on the
    // token, and no main-ness is inferred for the labelled caller.
    const workB = await call('GET', `/v1/leaders/personal/work?session=${CHAT_B}`, null, { token: MAINBOUND });
    assert.equal(workB.status, 200, JSON.stringify(workB.body));
    assert.equal(workB.body.session, CHAT_B);
    assert.equal(workB.body.main, false, 'explicit label wins over the token main session');
    const candB = workB.body.candidates.map((c) => c.objective_id);
    assert.ok(candB.includes(child.body.id), 'B sees its child');
    assert.ok(candB.includes(leftover.body.id), 'B sees its leftover');
    assert.ok(!candB.includes(unlabeled.body.id), 'unled Quest work is reserved for main');
    const mainWork = await call('GET', `/v1/leaders/personal/work?session=${MAIN}`);
    assert.ok(mainWork.body.candidates.some(c => c.objective_id === unlabeled.body.id));
    assert.ok(!candB.includes(aOnly.body.id), 'B does not get A-labelled work as a candidate');
    assert.ok(workB.body.objectives.some((o) => o.id === aOnly.body.id), 'leader scope still lists every objective');

    const workA = await call('GET', `/v1/leaders/personal/work?session=${CHAT_A}`, null, { token: SHARED });
    assert.equal(workA.status, 200, JSON.stringify(workA.body));
    assert.ok(workA.body.candidates.some((c) => c.objective_id === aOnly.body.id), 'A sees its own objective');

    // Legacy token-bound main visibility is preserved only when no
    // explicit label is supplied (the token session drives the view).
    const workLegacy = await call('GET', '/v1/leaders/personal/work', null, { token: MAINBOUND });
    assert.equal(workLegacy.status, 200, JSON.stringify(workLegacy.body));
    assert.equal(workLegacy.body.session, MAIN);
    assert.equal(workLegacy.body.main, true);

    // Admission honours the leader credential, not the label
    // (NOT-1984): B may claim A's objective under the same shared
    // credential, and A's later claim is refused by B's unresolved
    // attempt, named in the refusal.
    const claimedForeign = await call('POST', `/v1/leaders/personal/objectives/${aOnly.body.id}/claim`, {
      session: CHAT_B,
    }, { version: versionOf(aOnly.body.id) });
    assert.equal(claimedForeign.status, 200, JSON.stringify(claimedForeign.body));
    const claimedOwn = await call('POST', `/v1/leaders/personal/objectives/${aOnly.body.id}/claim`, {
      session: CHAT_A,
    }, { version: versionOf(aOnly.body.id) });
    assert.equal(claimedOwn.status, 409, JSON.stringify(claimedOwn.body));
    assert.equal(claimedOwn.body.code, 'attempt_unresolved');
    assert.ok(claimedOwn.body.message.includes(claimedForeign.body.attempt_id), claimedOwn.body.message);
  } finally { await svc.close(); }
});

test('4 work query labels are validated (no malformed/empty fallback to token main) and recording creates no settlement children (NOT-1917)', async () => {
  const { svc, repo, call, versionOf } = await setup();
  try {
    // A malformed or empty explicit /work (and /asks) query label is
    // refused, never silently accepted and never falling back to the
    // token's legacy main session.
    for (const suffix of ['chat-b', '', 'claude:', ':chat-b', 'a b:c']) {
      const q = encodeURIComponent(suffix);
      const badWork = await call('GET', `/v1/leaders/personal/work?session=${q}`, null, { token: MAINBOUND });
      assert.equal(badWork.status, 422, `${JSON.stringify(suffix)}: ${JSON.stringify(badWork.body)}`);
      assert.equal(badWork.body.code, 'validation_failed', JSON.stringify(suffix));
      const badAsks = await call('GET', `/v1/leaders/personal/asks?session=${q}`, null, { token: MAINBOUND });
      assert.equal(badAsks.status, 422, `asks ${JSON.stringify(suffix)}: ${JSON.stringify(badAsks.body)}`);
      assert.equal(badAsks.body.code, 'validation_failed', `asks ${JSON.stringify(suffix)}`);
    }

    // NOT-1917: recording a result with a leftover creates NO
    // settlement child, whatever label the recorder carries; the
    // leftover stays readable on the response/event/evidence and
    // the recorded parent is never restamped.
    const seedChildRun = (oid, run, leftoverTitle) => {
      repo.upsertObjective(fullObjective(oid, { session: CHAT_A, raised_in: CHAT_A }));
      repo.upsertAttempt({
        id: `${oid}/A1`, objective_id: oid, leader: 'personal', kind: 'manual',
        state: 'accepted', run, version: 1, created_at: NOW, updated_at: NOW, extra: {},
      });
      repo.putResult({
        run, leader: 'personal',
        result: {
          schema: 'agent-result/1', run, status: 'complete',
          summary: 'result with a leftover', ledger: oid, outcome: 'done',
          leftovers: [{ title: leftoverTitle }],
        },
        received_at: NOW, revision: 1,
      });
    };
    const childOf = (oid) => repo.listObjectives().filter((o) => o.parent === oid);

    seedChildRun('personal/O-settle-b', 'rrun-settle-b', 'B settlement leftover');
    const recB = await call('POST', '/v1/leaders/personal/objectives/personal/O-settle-b/record', {
      source: 'rrun-settle-b', session: CHAT_B,
    }, { version: versionOf('personal/O-settle-b') });
    assert.equal(recB.status, 200, JSON.stringify(recB.body));
    assert.equal(childOf('personal/O-settle-b').length, 0, 'no settlement child created from the leftover');
    assert.deepEqual(recB.body.leftovers.map((l) => l.title), ['B settlement leftover']);
    assert.equal(repo.getObjective('personal/O-settle-b').session, CHAT_A, 'record never restamps the recorded objective');
    assert.equal(repo.getObjective('personal/O-settle-b').raised_in, CHAT_A);

    seedChildRun('personal/O-settle-null', 'rrun-settle-null', 'Null settlement leftover');
    const recNull = await call('POST', '/v1/leaders/personal/objectives/personal/O-settle-null/record', {
      source: 'rrun-settle-null', session: null,
    }, { version: versionOf('personal/O-settle-null') });
    assert.equal(recNull.status, 200, JSON.stringify(recNull.body));
    assert.equal(childOf('personal/O-settle-null').length, 0, 'unlabeled record also creates no child');
    assert.deepEqual(recNull.body.leftovers.map((l) => l.title), ['Null settlement leftover']);
  } finally { await svc.close(); }
});

test('2 robotics denied with a personal credential, signals/result cannot write, matching run submits, supervisor evidence leaves chat unchanged', async () => {
  const { svc, repo, call, versionOf } = await setup();
  try {
    // Seed directly through the repo: this criterion is about
    // scope/callback denial, not the create-label path (test 1 owns
    // that). Fixture setup must not depend on HF-1 accepting a body
    // label under a sessionless shared token — pre-fix that create
    // failed with session_required/immutable_field and masked every
    // scope and callback assertion below.
    repo.upsertObjective(fullObjective('personal/O-scope'));
    const oid = 'personal/O-scope';
    const rev = repo.revision;

    // A robotics label does not widen a personal credential.
    const roboticsRead = await call('GET', `/v1/leaders/robotics/work?session=${CHAT_A}`);
    assert.equal(roboticsRead.status, 403, JSON.stringify(roboticsRead.body));
    const roboticsWrite = await call('POST', '/v1/leaders/robotics/objectives', {
      form: 'new', title: 'Robotics hijack', quest: 'misc', session: CHAT_A,
    });
    assert.equal(roboticsWrite.status, 403, JSON.stringify(roboticsWrite.body));
    assert.equal(repo.revision, rev, 'refusals mutate nothing');

    // Signals and result credentials cannot drive leader writes.
    for (const token of [SIGNALS, RESULT]) {
      const denied = await call('POST', `/v1/leaders/personal/objectives/${oid}/update`, {
        title: 'Scoped hijack', session: CHAT_B,
      }, { token, version: versionOf(oid) });
      assert.equal(denied.status, 403, `${token}: ${JSON.stringify(denied.body)}`);
    }
    assert.equal(repo.revision, rev);
    assert.equal(repo.getObjective(oid).session, CHAT_A);

    // Only the matching run can submit its result.
    repo.upsertObjective(fullObjective('personal/O-run'));
    repo.upsertAttempt({
      id: 'personal/O-run/A1', objective_id: 'personal/O-run', leader: 'personal',
      kind: 'manual', state: 'accepted', run: RUN, version: 1,
      created_at: NOW, updated_at: NOW, extra: {},
    });
    const goodResult = {
      schema: 'agent-result/1', run: RUN, status: 'complete',
      summary: 'run finished the objective', ledger: 'personal/O-run',
    };
    const wrongRun = await call('POST', '/v1/runs/other-run/result', {
      ...goodResult, run: 'other-run',
    }, { token: RESULT });
    assert.equal(wrongRun.status, 403, JSON.stringify(wrongRun.body));
    const matched = await call('POST', `/v1/runs/${RUN}/result`, goodResult, { token: RESULT });
    assert.equal(matched.status, 201, JSON.stringify(matched.body));

    // Supervisor (signals) evidence appends run-end evidence but leaves
    // the objective chat exactly as it was, even when it sends a label.
    repo.upsertObjective(fullObjective('personal/O-sup'));
    repo.upsertAttempt({
      id: 'personal/O-sup/A1', objective_id: 'personal/O-sup', leader: 'personal',
      kind: 'manual', state: 'accepted', run: 'run-sup-1', version: 1,
      created_at: NOW, updated_at: NOW, extra: {},
    });
    const sup = await call('POST', '/v1/leaders/personal/objectives/personal/O-sup/run-end', {
      run: 'run-sup-1', state: 'complete', session: 'claude:supervisor',
    }, { token: SIGNALS, version: versionOf('personal/O-sup') });
    assert.equal(sup.status, 200, JSON.stringify(sup.body));
    assert.equal(repo.getObjective('personal/O-sup').session, CHAT_A, 'scoped callback never restamps the chat');
    assert.equal(repo.getObjective('personal/O-sup').raised_in, CHAT_A);
    const evidence = repo.listObjectiveEvents('personal/O-sup', 'evidence').map((e) => e.body);
    assert.ok(evidence.some((l) => l.includes('run-sup-1')), 'supervisor evidence is preserved');
  } finally { await svc.close(); }
});

test('3 bare and full ledger ids settle rrun-2ff968706c385a1e9bfd7e28a0320a3b; other leader/ledger/run and malformed prefixes refuse without mutation', async () => {
  const { svc, repo, call, versionOf } = await setup();
  try {
    const seedRun = (oid, run, ledger) => {
      repo.upsertObjective(fullObjective(oid));
      repo.upsertAttempt({
        id: `${oid}/A1`, objective_id: oid, leader: 'personal', kind: 'manual',
        state: 'accepted', run, version: 1, created_at: NOW, updated_at: NOW, extra: {},
      });
      repo.putResult({
        run, leader: 'personal',
        result: {
          schema: 'agent-result/1', run, status: 'complete',
          summary: 'isolated fixture result', ledger, outcome: 'done',
        },
        received_at: NOW, revision: 1,
      });
    };
    // Use a session-bound token and no body label here: pre-fix the
    // session_required / immutable-session gate rejected a
    // sessionless shared token (or any body session) before settlement
    // ever compared the stored ledger, masking the bare-id defect
    // this criterion isolates. Record never restamps the recorded
    // Objective's own chat — the label only names settlement children.
    const record = (oid, run) => call('POST', `/v1/leaders/personal/objectives/${oid}/record`, {
      source: run,
    }, { token: MAINBOUND, version: versionOf(oid) });

    // Bare ledger id settles the run for personal/<id>.
    seedRun('personal/O-bare', RUN, 'O-bare');
    const bare = await record('personal/O-bare', RUN);
    assert.equal(bare.status, 200, JSON.stringify(bare.body));
    assert.equal(bare.body.status, 'done');
    assert.equal(repo.getResult(RUN).result.ledger, 'O-bare', 'submitted evidence is preserved verbatim');
    const bareEvidence = repo.listObjectiveEvents('personal/O-bare', 'evidence').map((e) => e.body);
    assert.ok(bareEvidence.some((l) => l.includes(RUN)), 'record evidence appended');

    // The fully qualified ledger id settles the same way.
    seedRun('personal/O-full', 'rrun-full-1', 'personal/O-full');
    const full = await record('personal/O-full', 'rrun-full-1');
    assert.equal(full.status, 200, JSON.stringify(full.body));
    assert.equal(full.body.status, 'done');

    // Every other leader / ledger / run / malformed prefix refuses
    // without mutation.
    const refusals = [
      ['robotics/O-bad', '/ledger'],
      ['O-other', '/ledger'],
      ['personal/O-other', '/ledger'],
      ['personal//O-bad', '/ledger'],
      ['/O-bad', '/ledger'],
      ['personal/O-bad/extra', '/ledger'],
      ['personal/', '/ledger'],
    ];
    for (const [i, [ledger, field]] of refusals.entries()) {
      const oid = 'personal/O-bad';
      const run = `rrun-bad-${i}`;
      seedRun(oid, run, ledger);
      const rev = repo.revision;
      const res = await record(oid, run);
      assert.equal(res.status, 422, `${ledger}: ${JSON.stringify(res.body)}`);
      assert.equal(res.body.code, 'result_invalid', ledger);
      assert.equal(res.body.field, field, ledger);
      assert.equal(repo.revision, rev, `${ledger} must not mutate`);
      assert.equal(repo.getObjective(oid).status, 'active', ledger);
    }

    // A stored result naming a different run refuses at record too.
    seedRun('personal/O-badrun', 'rrun-badrun-1', 'O-badrun');
    const stored = repo.getResult('rrun-badrun-1');
    repo.putResult({ ...stored, result: { ...stored.result, run: 'rrun-different' } });
    {
      const rev = repo.revision;
      const res = await record('personal/O-badrun', 'rrun-badrun-1');
      assert.equal(res.status, 422, JSON.stringify(res.body));
      assert.equal(res.body.field, '/run');
      assert.equal(repo.revision, rev);
    }

    // Another leader cannot record this Objective at all (scope denial
    // names no mutation, and the stored result stays untouched).
    {
      const oid = 'personal/O-bare';
      const rev = repo.revision;
      const cross = await call('POST', `/v1/leaders/robotics/objectives/${oid}/record`, {
        source: RUN, session: CHAT_A,
      }, { version: versionOf(oid) });
      assert.equal(cross.status, 403, JSON.stringify(cross.body));
      assert.equal(repo.revision, rev);
      assert.equal(repo.getResult(RUN).result.ledger, 'O-bare');
    }
  } finally { await svc.close(); }
});

test('5 promoted follow-ups route to their owning chat (NOT-1734 ownership via explicit promotion, NOT-1917): /work + prepare without override, Quest-lead precedence, unlabeled and ended-lead fallback', async () => {
  const { svc, repo, call, versionOf } = await setup();
  try {
    const SIDE = 'orca:side';
    const OTHER = 'claude:chat-other';
    const QUESTLEAD = 'claude:quest-lead';
    const ENDED = 'orca:ended';
    for (const [key, body] of [
      [SIDE, { state: 'live' }],
      [OTHER, { state: 'live' }],
      [QUESTLEAD, { state: 'live' }],
      [ENDED, { state: 'ended' }],
    ]) {
      repo.putSignal({
        kind: 'session', key, leader: 'personal',
        body, observed_at: NOW, version: 1, extra: {},
      });
    }
    const workAs = async (session) => {
      const res = await call('GET', `/v1/leaders/personal/work?session=${encodeURIComponent(session)}`);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      return res.body;
    };
    const candIds = (w) => w.candidates.map((c) => c.objective_id);
    const prepare = (oid, session) => call('POST', `/v1/leaders/personal/objectives/${oid}/claim`, {
      session,
    }, { version: versionOf(oid) });

    // A stored result on a main parent under a Quest with no lead,
    // recorded twice as orca:side (replay included).
    const seedParent = (oid, run, questId, leftoverTitle) => {
      // These cases deliberately seed NO live parent lead (lead
      // null), so the promoting chat remains the fallback owner.
      // The live-parent-lead precedence case is added at the end.
      repo.upsertObjective(fullObjective(oid, {
        session: MAIN, raised_in: MAIN, lead: null, quest: questId,
        goal_id: 'personal/G1',
      }));
      repo.upsertAttempt({
        id: `${oid}/A1`, objective_id: oid, leader: 'personal', kind: 'manual',
        state: 'accepted', run, version: 1, created_at: NOW, updated_at: NOW, extra: {},
      });
      repo.putResult({
        run, leader: 'personal',
        result: {
          schema: 'agent-result/1', run, status: 'complete',
          summary: 'result with a follow-up', ledger: oid, outcome: 'done',
          leftovers: [{ title: leftoverTitle }],
        },
        received_at: NOW, revision: 1,
      });
    };
    const recordAs = (oid, run, session, extra = {}) => call(
      'POST', `/v1/leaders/personal/objectives/${oid}/record`,
      { source: run, session, ...extra },
      { version: versionOf(oid) },
    );
    const childrenOf = (oid) => repo.listObjectives().filter((o) => o.parent === oid);
    const assertStamped = (kid, label) => {
      assert.equal(kid.session, label, `${kid.id} session`);
      assert.equal(kid.raised_in, label, `${kid.id} raised_in`);
      assert.equal(kid.lead, label, `${kid.id} lead is the recording chat`);
    };
    // NOT-1917: record creates nothing; the leader promotes a
    // leftover selectively through the real explicit create path
    // (form leftover under the parent), stamping the promoting
    // chat as session/raised_in/lead.
    const promote = async (parentOid, title, { session, lead } = {}) => {
      const body = { form: 'leftover', title, parent: parentOid };
      if (session !== undefined) body.session = session;
      if (lead !== undefined) body.lead = lead;
      const res = await call('POST', '/v1/leaders/personal/objectives', body);
      assert.equal(res.status, 201, JSON.stringify(res.body));
      return res.body;
    };

    // --- no Quest lead: the recording side chat keeps its follow-up ---
    seedParent('personal/O-follow', 'rrun-follow-1', 'personal/G1/Q1', 'Fix the paint peeling');
    for (let i = 0; i < 2; i += 1) {
      const rec = await recordAs('personal/O-follow', 'rrun-follow-1', SIDE, {
        scratch_flagged: ['tmp/scratch.txt'],
      });
      assert.equal(rec.status, 200, JSON.stringify(rec.body));
      assert.deepEqual(rec.body.created_children, [], 'record creates no children');
    }
    assert.deepEqual(childrenOf('personal/O-follow'), [], 'no settlement children after records');
    // The leader promotes the leftover and the scratch cleanup
    // selectively, as the side chat.
    const promoted = await promote('personal/O-follow', 'Fix the paint peeling', { session: SIDE, lead: SIDE });
    const promotedScratch = await promote('personal/O-follow', 'Clean up scratch leftover tmp/scratch.txt', { session: SIDE, lead: SIDE });
    const kids = childrenOf('personal/O-follow');
    assert.deepEqual(kids.map((k) => k.id).sort(), [promoted.id, promotedScratch.id].sort());
    kids.forEach((k) => assertStamped(k, SIDE));
    assert.equal(repo.getObjective('personal/O-follow').session, MAIN, 'parent stays main');
    assert.equal(repo.getObjective('personal/O-follow').lead, null, 'parent lead stays null (fallback case)');

    const leftoverId = promoted.id;
    assert.ok(candIds(await workAs(SIDE)).includes(leftoverId), 'side sees its follow-up in /work');
    assert.ok(!candIds(await workAs(OTHER)).includes(leftoverId), 'another live chat does not see it in /work');
    // NOT-1984: /work routing above is unchanged, but dispatch is
    // not gated by it — any chat of the leader may prepare, and a
    // second prepare is refused by the unresolved attempt.
    const otherPrepared = await prepare(leftoverId, OTHER);
    assert.equal(otherPrepared.status, 200, JSON.stringify(otherPrepared.body));
    assert.ok(otherPrepared.body.attempt_id, 'another chat prepares the follow-up with no override');
    const prepared = await prepare(leftoverId, SIDE);
    assert.equal(prepared.status, 409, JSON.stringify(prepared.body));
    assert.equal(prepared.body.code, 'attempt_unresolved');
    assert.ok(prepared.body.message.includes(otherPrepared.body.attempt_id), prepared.body.message);

    // --- a different live Quest lead: the Quest lead owns the follow-up ---
    repo.upsertQuest({
      id: 'personal/G1/Q2', leader: 'personal', goal_id: 'personal/G1',
      title: 'Led quest', summary: null, state: 'active',
      done_when: 'done line', by: '2026-02-01', done: null,
      lead: QUESTLEAD, version: 1, extra: {},
    });
    seedParent('personal/O-follow-led', 'rrun-follow-2', 'personal/G1/Q2', 'Zebra quantum archive');
    const recLed = await recordAs('personal/O-follow-led', 'rrun-follow-2', SIDE);
    assert.equal(recLed.status, 200, JSON.stringify(recLed.body));
    assert.deepEqual(childrenOf('personal/O-follow-led'), [], 'record created no child');
    const ledKid = await promote('personal/O-follow-led', 'Zebra quantum archive', { session: SIDE, lead: SIDE });
    const ledKids = childrenOf('personal/O-follow-led');
    assert.equal(ledKids.length, 1);
    assert.equal(ledKids[0].id, ledKid.id);
    // NOT-1917 + NOT-1919: the promoted objective is an explicit
    // create by SIDE, so its stored session/raised_in/lead stamp
    // SIDE; delivery routing below still goes to the nonempty
    // Quest lead, which outranks the Objective lead (NOT-1919).
    assertStamped(ledKids[0], SIDE);
    assert.equal(repo.getQuest('personal/G1/Q2').lead, QUESTLEAD, 'Quest lead itself is unchanged');
    assert.ok(candIds(await workAs(QUESTLEAD)).includes(ledKids[0].id),
      'Quest lead takes precedence over the recording Objective lead in /work');
    assert.ok(!candIds(await workAs(SIDE)).includes(ledKids[0].id),
      'recording chat does not select a Quest-led follow-up');
    // NOT-1984: routing goes to the Quest lead, dispatch does not.
    const ledPrepared = await prepare(ledKids[0].id, SIDE);
    assert.equal(ledPrepared.status, 200, JSON.stringify(ledPrepared.body));
    assert.equal(repo.getQuest('personal/G1/Q2').lead, QUESTLEAD, 'dispatch leaves the Quest lead unchanged');
    const ledSecond = await prepare(ledKids[0].id, QUESTLEAD);
    assert.equal(ledSecond.status, 409, JSON.stringify(ledSecond.body));
    assert.equal(ledSecond.body.code, 'attempt_unresolved');
    assert.ok(ledSecond.body.message.includes(ledPrepared.body.attempt_id), ledSecond.body.message);

    // --- unlabeled record: no synthetic lead, main fallback preserved ---
    seedParent('personal/O-follow-unlabeled', 'rrun-follow-3', 'personal/G1/Q1', 'Mango river ledger');
    const recUnlabeled = await recordAs('personal/O-follow-unlabeled', 'rrun-follow-3', null);
    assert.equal(recUnlabeled.status, 200, JSON.stringify(recUnlabeled.body));
    assert.deepEqual(childrenOf('personal/O-follow-unlabeled'), [], 'record created no child');
    const unlabeledPromoted = await promote('personal/O-follow-unlabeled', 'Mango river ledger');
    const unlabeledKids = childrenOf('personal/O-follow-unlabeled');
    assert.equal(unlabeledKids.length, 1);
    assert.equal(unlabeledKids[0].id, unlabeledPromoted.id);
    assert.equal(unlabeledKids[0].session, null);
    assert.equal(unlabeledKids[0].raised_in, null);
    assert.ok(!unlabeledKids[0].lead, 'unlabeled promotion creates no synthetic active lead');
    assert.ok(candIds(await workAs(MAIN)).includes(unlabeledKids[0].id),
      'main fallback still selects the unlabeled follow-up');
    assert.ok(!candIds(await workAs(SIDE)).includes(unlabeledKids[0].id));
    // NOT-1984: SIDE dispatches despite main's /work fallback; the
    // second prepare is refused by the unresolved attempt.
    const unlabeledPrepared = await prepare(unlabeledKids[0].id, SIDE);
    assert.equal(unlabeledPrepared.status, 200, JSON.stringify(unlabeledPrepared.body));
    const unlabeledSecond = await prepare(unlabeledKids[0].id, MAIN);
    assert.equal(unlabeledSecond.status, 409, JSON.stringify(unlabeledSecond.body));
    assert.equal(unlabeledSecond.body.code, 'attempt_unresolved');
    assert.ok(unlabeledSecond.body.message.includes(unlabeledPrepared.body.attempt_id), unlabeledSecond.body.message);

    // --- confirmed-ended recording chat: existing fallback preserved ---
    seedParent('personal/O-follow-ended', 'rrun-follow-4', 'personal/G1/Q1', 'Velvet harbor ticket');
    const recEnded = await recordAs('personal/O-follow-ended', 'rrun-follow-4', ENDED);
    assert.equal(recEnded.status, 200, JSON.stringify(recEnded.body));
    assert.deepEqual(childrenOf('personal/O-follow-ended'), [], 'record created no child');
    const endedPromoted = await promote('personal/O-follow-ended', 'Velvet harbor ticket', { session: ENDED, lead: ENDED });
    const endedKids = childrenOf('personal/O-follow-ended');
    assert.equal(endedKids.length, 1);
    assert.equal(endedKids[0].id, endedPromoted.id);
    assertStamped(endedKids[0], ENDED);
    assert.ok(candIds(await workAs(MAIN)).includes(endedKids[0].id),
      'confirmed-ended child lead falls back to main (no Quest lead here)');
    assert.ok(!candIds(await workAs(ENDED)).includes(endedKids[0].id),
      'the ended chat no longer selects its follow-up');
    assert.ok(!candIds(await workAs(OTHER)).includes(endedKids[0].id));
    // NOT-1984: the ended chat may still dispatch under the leader
    // credential; main's second prepare meets the unresolved attempt.
    const endedPrepared = await prepare(endedKids[0].id, ENDED);
    assert.equal(endedPrepared.status, 200, JSON.stringify(endedPrepared.body));
    const endedSecond = await prepare(endedKids[0].id, MAIN);
    assert.equal(endedSecond.status, 409, JSON.stringify(endedSecond.body));
    assert.equal(endedSecond.body.code, 'attempt_unresolved');
    assert.ok(endedSecond.body.message.includes(endedPrepared.body.attempt_id), endedSecond.body.message);

    // --- a LIVE parent lead owns the follow-up the leader promotes ---
    const PARENTCHAT = 'orca:parent-live';
    repo.putSignal({
      kind: 'session', key: PARENTCHAT, leader: 'personal',
      body: { state: 'live' }, observed_at: NOW, version: 1, extra: {},
    });
    repo.upsertObjective(fullObjective('personal/O-follow-liveparent', {
      session: PARENTCHAT, raised_in: PARENTCHAT, lead: PARENTCHAT, quest: 'personal/G1/Q1',
      goal_id: 'personal/G1',
    }));
    repo.upsertAttempt({
      id: 'personal/O-follow-liveparent/A1', objective_id: 'personal/O-follow-liveparent',
      leader: 'personal', kind: 'manual', state: 'accepted', run: 'rrun-follow-5',
      version: 1, created_at: NOW, updated_at: NOW, extra: {},
    });
    repo.putResult({
      run: 'rrun-follow-5', leader: 'personal',
      result: {
        schema: 'agent-result/1', run: 'rrun-follow-5', status: 'complete',
        summary: 'result with a live-parent follow-up', ledger: 'personal/O-follow-liveparent',
        outcome: 'done', leftovers: [{ title: 'Live parent follow-up' }],
      },
      received_at: NOW, revision: 1,
    });
    const recLive = await recordAs('personal/O-follow-liveparent', 'rrun-follow-5', SIDE);
    assert.equal(recLive.status, 200, JSON.stringify(recLive.body));
    assert.deepEqual(childrenOf('personal/O-follow-liveparent'), [], 'record created no child');
    // The owning chat promotes the leftover selectively.
    const livePromoted = await promote('personal/O-follow-liveparent', 'Live parent follow-up', {
      session: PARENTCHAT, lead: PARENTCHAT,
    });
    const liveKids = childrenOf('personal/O-follow-liveparent');
    assert.equal(liveKids.length, 1);
    assert.equal(liveKids[0].id, livePromoted.id);
    assert.equal(liveKids[0].lead, PARENTCHAT, 'live parent lead owns the promoted follow-up');
    assert.equal(liveKids[0].session, PARENTCHAT, 'live parent session owns the promoted follow-up');
    assert.equal(liveKids[0].raised_in, PARENTCHAT, 'raised_in stamps the promoting chat');
    assert.ok(candIds(await workAs(PARENTCHAT)).includes(liveKids[0].id),
      'owning parent chat selects its follow-up in /work');
    assert.ok(!candIds(await workAs(SIDE)).includes(liveKids[0].id),
      'recording chat does not own a live-parent follow-up');
    // NOT-1984: SIDE dispatches despite the live parent lead owning
    // /work; the parent chat's second prepare is refused unresolved.
    const livePrepared = await prepare(liveKids[0].id, SIDE);
    assert.equal(livePrepared.status, 200, JSON.stringify(livePrepared.body));
    const liveSecond = await prepare(liveKids[0].id, PARENTCHAT);
    assert.equal(liveSecond.status, 409, JSON.stringify(liveSecond.body));
    assert.equal(liveSecond.body.code, 'attempt_unresolved');
    assert.ok(liveSecond.body.message.includes(livePrepared.body.attempt_id), liveSecond.body.message);
  } finally { await svc.close(); }
});

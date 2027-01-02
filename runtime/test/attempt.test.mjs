// NOT-1656 focused scenarios (budget: 10) for admission and
// cross-leader attempt claims, ported from tests/test_work_view.py
// (ServeCase over serve mode). Run:
//   node --test runtime/test/attempt.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startService } from '../src/harness.mjs';
import { FixedClock } from '../src/clock.mjs';
import { createAttemptHandlers, releaseRunClaims } from '../src/attempt.mjs';

const NOW = '2026-01-20T12:00:00-08:00';
const OLD = '2026-01-20T09:00:00-08:00'; // 3h before NOW: past the 3600s TTL
const MAIN = 'claude:main-1';
const SIDE = 'claude:side-1';
const JIN_SESS = 'codex:jin-1';

function objective(oid, over = {}) {
  const leader = oid.split('/')[0];
  return {
    id: oid, leader, title: oid, label: null, owner: `leader:${leader}`,
    session: MAIN, raised_in: MAIN, status: 'active', waiting_on: 'none',
    check_by: null, goal_id: null, quest: 'misc',
    no_goal_reason: 'misc fixture', parent: null, depends_on: [], keys: [],
    skip: false, action_class: 'internal', done_tier: null, done_check: null,
    client: null, wake: false, handed_over: false, reported: false,
    ask: null, asked_at: null, proposal_ids: [], recommendations: null,
    dealer_issue: null, routine_id: null, routine_firing_id: null,
    form: 'new', version: 1, extra: {}, ...over,
  };
}

async function setup(repoArg = null) {
  const svc = await startService({
    mode: 'serve', clock: new FixedClock(NOW), ...(repoArg ? { repo: repoArg } : {}),
  });
  const { repo } = svc;
  const token = (id, secret, leader, scopes, session) => repo.putToken({
    id, leader, label: id, scopes, session, run: null, revoked: false,
    _secret: secret, created_at: NOW, version: 1,
  });
  token('tok-main-write', 't-main-write', 'mara', ['write:mara', 'read:mara'], MAIN);
  token('tok-side-write', 't-side-write', 'mara', ['write:mara', 'read:mara'], SIDE);
  token('tok-jin-write', 't-jin-write', 'jin', ['write:jin', 'read:jin'], JIN_SESS);
  token('tok-signals', 't-signals', null, ['signals'], null);
  let n = 0;
  const key = (tag) => `${tag}-${++n}`;
  const addObj = (oid, over) => repo.upsertObjective(objective(oid, over));
  const signal = (kind, k, body, leader = 'mara') => repo.putSignal({
    kind, key: k, leader, body, observed_at: NOW, version: 1, extra: {},
  });
  const evidence = (oid) => repo.putObjectiveEvent({
    id: `${oid}/E1`, objective_id: oid, leader: 'mara', kind: 'evidence',
    body: 'proof', at: NOW,
  });
  const claim = (oid, { leader = 'mara', token: tok = 't-main-write', body = {} } = {}) => {
    const o = repo.getObjective(oid);
    return svc.request('POST', `/v1/leaders/${leader}/objectives/${oid}/claim`, {
      body, token: tok,
      headers: { 'Idempotency-Key': key('claim'), 'If-Match': String(o?.version ?? 1) },
    });
  };
  const createAttempt = (oid, { leader = 'mara', token: tok = 't-main-write', body = {} } = {}) => {
    const o = repo.getObjective(oid);
    return svc.request('POST', `/v1/leaders/${leader}/objectives/${oid}/attempts`, {
      body, token: tok,
      headers: { 'Idempotency-Key': key('att'), 'If-Match': String(o?.version ?? 1) },
    });
  };
  const transition = (action, oid, aid, { token: tok = 't-main-write', body = {}, leader = 'mara' } = {}) => {
    const a = repo.getAttempt(aid);
    return svc.request('POST', `/v1/leaders/${leader}/objectives/${oid}/attempts/${aid}/${action}`, {
      body, token: tok,
      headers: { 'Idempotency-Key': key(action), 'If-Match': String(a?.version ?? 1) },
    });
  };
  return { svc, repo, addObj, signal, evidence, claim, createAttempt, transition };
}

// NOT-1752 helpers: seed stored attempt history directly (imports and
// pre-fix rows can hold shapes the API transitions no longer produce),
// read the serve work view through the real service, and inspect its
// per-objective blocker reasons.
function seedAttempt(h, oid, n, run, state, over = {}) {
  return h.repo.upsertAttempt({
    id: `${oid}/A${n}`, objective_id: oid, leader: oid.split('/')[0],
    kind: 'manual', state, run, version: 1,
    created_at: NOW, updated_at: NOW, extra: {}, ...over,
  });
}

async function workView(h, leader = 'mara') {
  const res = await h.svc.request('GET', `/v1/leaders/${leader}/work`, { token: 't-main-write' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body;
}

const blockedReasons = (w, oid) =>
  w.blocked.find((b) => b.objective_id === oid)?.reasons ?? [];
const isCandidate = (w, oid) => w.candidates.some((c) => c.objective_id === oid);
const runBlockerOf = (w, oid) =>
  blockedReasons(w, oid).filter((r) => /^run .* in flight/.test(r));

test('1 automatic admission claims all keys with attempt id as idempotency key', async () => {
  const h = await setup();
  try {
    h.addObj('mara/O1', { keys: ['k1', 'k2'], title: 'Plain eligible work' });
    const res = await h.createAttempt('mara/O1');
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.kind, 'automatic');
    assert.equal(res.body.state, 'pending');
    assert.equal(res.body.extra.idempotency_key, res.body.id);
    for (const k of ['k1', 'k2']) {
      const c = h.repo.getClaim(k);
      assert.equal(c.objective_id, 'mara/O1', k);
      assert.equal(c.attempt_id, res.body.id, k);
    }
    // Manual claim likewise opens a manual attempt taking every key.
    h.addObj('mara/O2', { keys: ['k3', 'k4'] });
    const manual = await h.claim('mara/O2');
    assert.equal(manual.status, 200, JSON.stringify(manual.body));
    assert.equal(manual.body.key, 'k3');
    assert.equal(manual.body.claims.length, 2);
    assert.equal(h.repo.getAttempt(manual.body.attempt_id).kind, 'manual');
    assert.equal(h.repo.getClaim('k4').objective_id, 'mara/O2');
  } finally { await h.svc.close(); }
});

test('2 any chat of the leader may dispatch: foreign-session admission and claim succeed, a second launch is refused by the unresolved attempt, title overlap still refused by name', async () => {
  const h = await setup();
  try {
    // NOT-1984: the leader write credential is the whole dispatch
    // permission. Main's token may prepare (automatic admission) and
    // claim (manual) an Objective whose session is the side chat.
    h.addObj('mara/O1', { session: SIDE, raised_in: SIDE, keys: ['k1'] });
    const att = await h.createAttempt('mara/O1');
    assert.equal(att.status, 201, JSON.stringify(att.body));
    // A second launch from any chat is refused by the unresolved
    // attempt itself, naming that attempt — never by session.
    const secondAtt = await h.createAttempt('mara/O1', { token: 't-side-write' });
    assert.equal(secondAtt.status, 409, JSON.stringify(secondAtt.body));
    assert.equal(secondAtt.body.code, 'attempt_unresolved');
    assert.ok(secondAtt.body.message.includes(att.body.id), secondAtt.body.message);
    assert.ok(!secondAtt.body.message.includes('belongs to session'), secondAtt.body.message);
    const secondClaim = await h.claim('mara/O1', { token: 't-side-write' });
    assert.equal(secondClaim.status, 409, JSON.stringify(secondClaim.body));
    assert.equal(secondClaim.body.code, 'attempt_unresolved');
    assert.ok(secondClaim.body.message.includes(att.body.id), secondClaim.body.message);
    // The manual claim path likewise admits a foreign session, and
    // an explicit session_override is still recorded when given.
    h.addObj('mara/O1-claim', {
      session: SIDE, raised_in: SIDE, keys: ['k1-claim'], title: 'Claimable side work',
    });
    const ok = await h.claim('mara/O1-claim', { body: { session_override: 'side session handed over' } });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(
      h.repo.getAttempt(ok.body.attempt_id).extra.session_override,
      'side session handed over',
    );
    // Title overlap with another live session keeps its refusal,
    // naming the overlapping Objective and its session.
    h.signal('session', SIDE, { state: 'live' });
    h.addObj('mara/O2', { session: SIDE, raised_in: SIDE, title: 'Fix the paint colour picker' });
    h.addObj('mara/O3', { session: MAIN, keys: ['k9'], title: 'Fix the paint colour picker now' });
    const overlap = await h.claim('mara/O3');
    assert.equal(overlap.status, 409);
    assert.equal(overlap.body.code, 'other_session');
    assert.ok(overlap.body.message.includes('mara/O2'), overlap.body.message);
    assert.ok(overlap.body.message.includes(SIDE), overlap.body.message);
    const coordinated = await h.claim('mara/O3', { body: { session_override: 'coordinated with side' } });
    assert.equal(coordinated.status, 200, JSON.stringify(coordinated.body));
  } finally { await h.svc.close(); }
});

test('3 unmet dependency, hold and wait refuse admission atomically', async () => {
  const h = await setup();
  try {
    h.addObj('mara/O0', { status: 'active' });
    h.addObj('mara/O1', { depends_on: ['mara/O0'], keys: ['k1'] });
    for (const tryIt of [h.createAttempt, h.claim]) {
      const res = await tryIt('mara/O1');
      assert.equal(res.status, 422, JSON.stringify(res.body));
      assert.equal(res.body.code, 'blocked_dependency');
    }
    assert.equal(h.repo.getClaim('k1'), null, 'no partial claim on refusal');
    assert.equal(h.repo.listAttempts('mara/O1').length, 0);
    // Dependency satisfied by done + evidence admits.
    const done = h.addObj('mara/Odone', { status: 'done' });
    void done;
    h.evidence('mara/Odone');
    h.addObj('mara/O2', { depends_on: ['mara/Odone'], keys: ['k2'] });
    assert.equal((await h.createAttempt('mara/O2')).status, 201);
    // Hold refuses both paths even with both overrides.
    h.addObj('mara/O3', { status: 'hold', keys: ['k3'] });
    const held = await h.claim('mara/O3', {
      body: { override_reason: 'try anyway', session_override: 'try anyway' },
    });
    assert.equal(held.status, 422);
    assert.equal(held.body.code, 'on_hold');
    assert.equal((await h.createAttempt('mara/O3')).body.code, 'on_hold');
    // Wait refuses automatic admission (manual claim has no wait gate in Python).
    h.addObj('mara/O4', { waiting_on: 'owner', keys: ['k4'] });
    const waited = await h.createAttempt('mara/O4');
    assert.equal(waited.status, 422);
    assert.equal(waited.body.code, 'not_auto_startable');
    assert.match(waited.body.message, /waiting_on: owner/);
    assert.equal(h.repo.listAttempts('mara/O4').length, 0);
  } finally { await h.svc.close(); }
});

test('4 stop switch and missing client capacity refuse automatic admission', async () => {
  const h = await setup();
  try {
    h.addObj('mara/O1', { keys: ['k1'] });
    h.repo.putSetting('auto_start', 'mara', { leader: 'mara', enabled: false, version: 1 });
    const stopped = await h.createAttempt('mara/O1');
    assert.equal(stopped.status, 409);
    assert.equal(stopped.body.code, 'auto_start_stopped');
    h.repo.putSetting('auto_start', 'mara', { leader: 'mara', enabled: true, version: 1 });
    // Cap every fallback client: no capacity remains.
    for (const c of ['codex', 'cursor', 'muse', 'claude']) {
      h.signal('client-cap', c, { until: '2026-01-21T00:00:00-08:00' });
    }
    const capped = await h.createAttempt('mara/O1');
    assert.equal(capped.status, 422, JSON.stringify(capped.body));
    assert.equal(capped.body.code, 'not_auto_startable');
    assert.match(capped.body.message, /no client available/);
    assert.equal(h.repo.listAttempts('mara/O1').length, 0);
    assert.equal(h.repo.getClaim('k1'), null);
    // Manual claim is not capacity-gated (Python parity).
    assert.equal((await h.claim('mara/O1')).status, 200);
  } finally { await h.svc.close(); }
});

test('5 cross-leader race on a shared key: one winner holds all keys, loser none', async () => {
  const h = await setup();
  try {
    h.addObj('mara/O1', { keys: ['shared-key', 'mara-only'], title: 'Mara shared' });
    h.addObj('jin/O1', {
      session: JIN_SESS, raised_in: JIN_SESS, keys: ['shared-key', 'jin-only'], title: 'Jin shared',
    });
    const [mara, jin] = await Promise.all([
      h.claim('mara/O1'),
      h.claim('jin/O1', { leader: 'jin', token: 't-jin-write' }),
    ]);
    const results = { mara, jin };
    assert.deepEqual([mara.status, jin.status].sort(), [200, 409], JSON.stringify(results));
    const loserName = mara.status === 409 ? 'mara' : 'jin';
    const winnerOid = loserName === 'mara' ? 'jin/O1' : 'mara/O1';
    const loser = results[loserName];
    assert.equal(loser.body.code, 'key_conflict');
    assert.ok(loser.body.message.includes(winnerOid), loser.body.message);
    const loserOid = loserName === 'mara' ? 'mara/O1' : 'jin/O1';
    const winnerKeys = winnerOid === 'mara/O1' ? ['shared-key', 'mara-only'] : ['shared-key', 'jin-only'];
    const loserKeys = loserName === 'mara' ? ['shared-key', 'mara-only'] : ['shared-key', 'jin-only'];
    for (const k of winnerKeys) {
      assert.equal(h.repo.getClaim(k).objective_id, winnerOid, `winner holds ${k}`);
    }
    for (const k of loserKeys) {
      assert.notEqual(h.repo.getClaim(k)?.objective_id, loserOid, `loser holds none (${k})`);
    }
    assert.equal(h.repo.listAttempts(loserOid).length, 0, 'loser created no attempt');
    assert.equal(h.repo.listClaims().filter((c) => c.objective_id === loserOid).length, 0);
    assert.equal(h.repo.listAttempts(winnerOid).length, 1);
  } finally { await h.svc.close(); }
});

test('6 uncertain keeps claims, reconcile attaches the run once, retry cannot double-claim', async () => {
  const h = await setup();
  try {
    h.addObj('mara/O1', { keys: ['k1'] });
    const att = await h.createAttempt('mara/O1');
    assert.equal(att.status, 201, JSON.stringify(att.body));
    const aid = att.body.id;
    const unc = await h.transition('uncertain', 'mara/O1', aid);
    assert.equal(unc.status, 200, JSON.stringify(unc.body));
    assert.equal(unc.body.state, 'uncertain');
    assert.equal(h.repo.getClaim('k1').attempt_id, aid, 'uncertain keeps claims');
    // A second admission while unresolved is refused: no double-claim.
    const retry = await h.createAttempt('mara/O1');
    assert.equal(retry.status, 409);
    assert.equal(retry.body.code, 'attempt_unresolved');
    const recNone = await h.transition('reconcile', 'mara/O1', aid);
    assert.equal(recNone.body.state, 'uncertain', 'no Runner row: stays uncertain');
    h.repo.putResult({
      run: 'runner-9', leader: 'mara',
      result: { schema: 'agent-result/1', run: 'runner-9', status: 'complete', summary: 'did it' },
      received_at: NOW, extra: { idempotency_key: aid },
    });
    const rec = await h.transition('reconcile', 'mara/O1', aid);
    assert.equal(rec.status, 200, JSON.stringify(rec.body));
    assert.deepEqual([rec.body.state, rec.body.run], ['accepted', 'runner-9']);
    assert.equal(h.repo.getClaim('k1').run, 'runner-9', 'claim run association stamped');
    const replay = await h.transition('reconcile', 'mara/O1', aid);
    assert.equal(replay.body.version, rec.body.version, 'reconcile replay returns stored attempt');
    const accReplay = await h.transition('accept', 'mara/O1', aid, { body: { run: 'runner-9' } });
    assert.equal(accReplay.status, 200);
    assert.equal(accReplay.body.version, rec.body.version);
    const conflict = await h.transition('accept', 'mara/O1', aid, { body: { run: 'runner-10' } });
    assert.equal(conflict.status, 422);
    assert.equal(conflict.body.code, 'validation_failed');
    assert.equal(h.repo.listAttempts('mara/O1').length, 1, 'exactly one attempt ever claimed');
  } finally { await h.svc.close(); }
});

test('7 fail is a terminal release of exactly its own keys, replay-safe', async () => {
  const h = await setup();
  try {
    h.addObj('mara/O1', { keys: ['k1'] });
    h.addObj('mara/O2', { keys: ['k2'] });
    const a1 = (await h.createAttempt('mara/O1')).body;
    const a2 = (await h.createAttempt('mara/O2')).body;
    const failed = await h.transition('fail', 'mara/O1', a1.id);
    assert.equal(failed.body.state, 'failed');
    assert.equal(h.repo.getClaim('k1'), null, 'failed attempt frees its key');
    assert.equal(h.repo.getClaim('k2').objective_id, 'mara/O2', 'other keys untouched');
    const replay = await h.transition('fail', 'mara/O1', a1.id);
    assert.equal(replay.status, 200);
    assert.equal(replay.body.version, failed.body.version, 'fail replay is stored-result');
    // The freed key can now be claimed by a third objective.
    h.addObj('mara/O3', { keys: ['k1'] });
    assert.equal((await h.claim('mara/O3')).status, 200);
    assert.equal(h.repo.getClaim('k1').objective_id, 'mara/O3');
    assert.equal(h.repo.getClaim('k2').objective_id, 'mara/O2', 'still held by O2');
    void a2;
  } finally { await h.svc.close(); }
});

test('8 complete requires an accepted run and releases claims terminally', async () => {
  const h = await setup();
  try {
    h.addObj('mara/O1', { keys: ['k1', 'k2'] });
    const cl = await h.claim('mara/O1');
    assert.equal(cl.status, 200, JSON.stringify(cl.body));
    const premature = await h.transition('complete', 'mara/O1', cl.body.attempt_id);
    assert.equal(premature.status, 422);
    assert.equal(premature.body.code, 'attempt_not_accepted');
    assert.equal(h.repo.getClaim('k1').objective_id, 'mara/O1', 'refusal keeps claims');
    const acc = await h.transition('accept', 'mara/O1', cl.body.attempt_id, { body: { run: 'run-c' } });
    assert.equal(acc.body.state, 'accepted');
    assert.equal(h.repo.getClaim('k1').run, 'run-c');
    assert.equal(h.repo.getClaim('k2').run, 'run-c', 'accept stamps run on every claim');
    const done = await h.transition('complete', 'mara/O1', cl.body.attempt_id);
    assert.equal(done.body.state, 'complete');
    assert.equal(h.repo.getClaim('k1'), null, 'complete frees all its keys');
    assert.equal(h.repo.getClaim('k2'), null);
    const replay = await h.transition('complete', 'mara/O1', cl.body.attempt_id);
    assert.equal(replay.body.version, done.body.version);
    const failAfter = await h.transition('fail', 'mara/O1', cl.body.attempt_id);
    assert.equal(failAfter.status, 422);
    assert.equal(failAfter.body.code, 'validation_failed');
  } finally { await h.svc.close(); }
});

test('9 accepted/live claims never time-expire; unaccepted attempts expire failed', async () => {
  const h = await setup();
  try {
    // Accepted + live run: ancient creation still holds the key (no claim TTL).
    h.addObj('mara/O1', { keys: ['k1'] });
    h.addObj('mara/O2', { keys: ['k1'] });
    const cl = await h.claim('mara/O1');
    await h.transition('accept', 'mara/O1', cl.body.attempt_id, { body: { run: 'run-live' } });
    const att = h.repo.getAttempt(cl.body.attempt_id);
    h.repo.upsertAttempt({ ...att, created_at: '2026-01-01T00:00:00-08:00' });
    h.signal('run', 'run-live', { state: 'running' });
    const refused = await h.claim('mara/O2');
    assert.equal(refused.status, 409);
    assert.equal(refused.body.code, 'key_conflict');
    assert.ok(refused.body.message.includes('mara/O1'));
    // Pending unaccepted past 3600s: accept is refused as expired and claims drop.
    h.addObj('mara/O3', { keys: ['k3'] });
    const a3 = (await h.createAttempt('mara/O3')).body;
    h.repo.upsertAttempt({ ...h.repo.getAttempt(a3.id), created_at: OLD, updated_at: OLD });
    const late = await h.transition('accept', 'mara/O3', a3.id, { body: { run: 'run-late' } });
    assert.equal(late.status, 422);
    assert.equal(late.body.code, 'attempt_expired');
    assert.equal(h.repo.getAttempt(a3.id).state, 'failed');
    assert.equal(h.repo.getAttempt(a3.id).extra.expired, true);
    assert.equal(h.repo.getClaim('k3'), null);
    // And an expired pending holder frees its key to the next claimant via purge.
    h.addObj('mara/O4', { keys: ['k4'] });
    h.addObj('mara/O5', { keys: ['k4'] });
    h.repo.upsertAttempt({
      id: 'mara/O4/A1', objective_id: 'mara/O4', leader: 'mara', kind: 'manual',
      state: 'pending', run: null, version: 1, created_at: OLD, updated_at: OLD, extra: {},
    });
    h.repo.upsertClaim({
      key: 'k4', leader: 'mara', objective_id: 'mara/O4', attempt_id: 'mara/O4/A1',
      run: null, version: 1, created_at: OLD, extra: {},
    });
    assert.equal((await h.claim('mara/O5')).status, 200);
    assert.equal(h.repo.getAttempt('mara/O4/A1').state, 'failed');
    assert.equal(h.repo.getAttempt('mara/O4/A1').extra.expired, true);
  } finally { await h.svc.close(); }
});

test('10 terminal item close and shared releaseRunClaims free only the correct keys', async () => {
  const h = await setup();
  try {
    // Item closes (done): purge on next admission drops its claims.
    h.addObj('mara/O1', { keys: ['k1'] });
    h.addObj('mara/O2', { keys: ['k1'] });
    assert.equal((await h.claim('mara/O1')).status, 200);
    const rec = h.repo.getObjective('mara/O1');
    h.repo.upsertObjective({ ...rec, status: 'done' });
    assert.equal((await h.claim('mara/O2')).status, 200);
    assert.equal(h.repo.getClaim('k1').objective_id, 'mara/O2');

    // Shared settlement helper: release by run frees only that run's claims
    // for that objective (settle.release_run_claims parity).
    h.addObj('mara/O3', { keys: ['k3'] });
    h.addObj('mara/O4', { keys: ['k4'] });
    const a3 = (await h.claim('mara/O3')).body;
    await h.transition('accept', 'mara/O3', a3.attempt_id, { body: { run: 'run-3' } });
    const a4 = (await h.claim('mara/O4')).body;
    await h.transition('accept', 'mara/O4', a4.attempt_id, { body: { run: 'run-4' } });
    releaseRunClaims(h.repo, { objectiveId: 'mara/O3', run: 'run-3' });
    assert.equal(h.repo.getClaim('k3'), null, 'matching run claim released');
    assert.equal(h.repo.getClaim('k4').objective_id, 'mara/O4', 'other run untouched');
    assert.equal(h.repo.getClaim('k1').objective_id, 'mara/O2', 'other objective untouched');
  } finally { await h.svc.close(); }
});

test('11 automatic admission checks the requested body.key against live claims before writing', async () => {
  const h = await setup();
  try {
    // Jin holds a live claim on 'shared' via a pending manual attempt.
    h.addObj('jin/O1', {
      session: JIN_SESS, raised_in: JIN_SESS, keys: ['shared'], title: 'Jin shared work',
    });
    const jinClaim = await h.claim('jin/O1', { leader: 'jin', token: 't-jin-write' });
    assert.equal(jinClaim.status, 200, JSON.stringify(jinClaim.body));
    const jinAttemptId = jinClaim.body.attempt_id;
    assert.equal(h.repo.getClaim('shared').attempt_id, jinAttemptId);
    // Mara's objective declares no keys, so evaluate() sees no conflict;
    // her requested key must still be checked against Jin's live claim.
    h.addObj('mara/O1', { keys: [], title: 'Mara no-key work' });
    const res = await h.createAttempt('mara/O1', { body: { key: 'shared' } });
    assert.equal(res.status, 409, JSON.stringify(res.body));
    assert.equal(res.body.code, 'key_conflict');
    assert.ok(res.body.message.includes('shared'), res.body.message);
    assert.ok(res.body.message.includes('jin/O1'), res.body.message);
    // Jin's claim and attempt are untouched; Mara wrote nothing.
    const shared = h.repo.getClaim('shared');
    assert.equal(shared.objective_id, 'jin/O1', 'live claim not replaced');
    assert.equal(shared.attempt_id, jinAttemptId, 'live claim attempt not replaced');
    assert.equal(h.repo.getAttempt(jinAttemptId).state, 'pending', 'Jin attempt still pending');
    assert.equal(h.repo.getAttempt(jinAttemptId).leader, 'jin');
    assert.equal(h.repo.listAttempts('mara/O1').length, 0, 'refused admission created no attempt');
    assert.equal(
      h.repo.listClaims().filter((c) => c.objective_id === 'mara/O1').length, 0,
      'refused admission wrote no claims',
    );
    // Same refusal when the foreign key is held only as a live claim
    // (holder's objective does not declare it in keys).
    h.addObj('jin/O2', {
      session: JIN_SESS, raised_in: JIN_SESS, keys: [], title: 'Jin claimed-only work',
    });
    const jin2 = await h.claim('jin/O2', {
      leader: 'jin', token: 't-jin-write', body: { key: 'claimed-only' },
    });
    assert.equal(jin2.status, 200, JSON.stringify(jin2.body));
    h.addObj('mara/O3', { keys: [], title: 'Mara claimed-only work' });
    const res2 = await h.createAttempt('mara/O3', { body: { key: 'claimed-only' } });
    assert.equal(res2.status, 409, JSON.stringify(res2.body));
    assert.equal(res2.body.code, 'key_conflict');
    assert.ok(res2.body.message.includes('jin/O2'), res2.body.message);
    assert.equal(h.repo.getClaim('claimed-only').objective_id, 'jin/O2');
    assert.equal(h.repo.listAttempts('mara/O3').length, 0);
    // Same refusal when the foreign key is only declared by an open
    // objective (no claim record exists for it yet).
    h.addObj('jin/O3', {
      session: JIN_SESS, raised_in: JIN_SESS, keys: ['declared-shared'], title: 'Jin declared-only work',
    });
    assert.equal(h.repo.getClaim('declared-shared'), null);
    h.addObj('mara/O4', { keys: [], title: 'Mara declared-only work' });
    const res3 = await h.createAttempt('mara/O4', { body: { key: 'declared-shared' } });
    assert.equal(res3.status, 409, JSON.stringify(res3.body));
    assert.equal(res3.body.code, 'key_conflict');
    assert.ok(res3.body.message.includes('jin/O3'), res3.body.message);
    assert.equal(h.repo.getClaim('declared-shared'), null, 'no claim written for declared-only key');
    assert.equal(h.repo.listAttempts('mara/O4').length, 0);
    // Requested foreign key on an objective with its own keys: refused
    // all-or-none (the objective's own key is not claimed either).
    h.addObj('mara/O5', { keys: ['mine'], title: 'Mara own-key work' });
    const res4 = await h.createAttempt('mara/O5', { body: { key: 'shared' } });
    assert.equal(res4.status, 409, JSON.stringify(res4.body));
    assert.equal(res4.body.code, 'key_conflict');
    assert.equal(h.repo.getClaim('mine'), null, 'own key not claimed on refused admission');
    assert.equal(h.repo.listAttempts('mara/O5').length, 0);
    assert.equal(h.repo.getClaim('shared').objective_id, 'jin/O1');
    // Same refusal against an accepted (live-run) foreign attempt.
    h.addObj('jin/O4', {
      session: JIN_SESS, raised_in: JIN_SESS, keys: ['accepted-shared'], title: 'Jin accepted work',
    });
    const jin4 = await h.claim('jin/O4', { leader: 'jin', token: 't-jin-write' });
    assert.equal(jin4.status, 200, JSON.stringify(jin4.body));
    const acc = await h.transition('accept', 'jin/O4', jin4.body.attempt_id, {
      leader: 'jin', token: 't-jin-write', body: { run: 'jin-run-1' },
    });
    assert.equal(acc.status, 200, JSON.stringify(acc.body));
    h.addObj('mara/O6', { keys: [], title: 'Mara accepted-shared work' });
    const res5 = await h.createAttempt('mara/O6', { body: { key: 'accepted-shared' } });
    assert.equal(res5.status, 409, JSON.stringify(res5.body));
    assert.equal(res5.body.code, 'key_conflict');
    assert.equal(h.repo.getClaim('accepted-shared').attempt_id, jin4.body.attempt_id);
    assert.equal(h.repo.listAttempts('mara/O6').length, 0);
    // A non-string requested key is refused before any write, so it
    // cannot collide with a live string claim at the store layer.
    h.addObj('jin/O5', {
      session: JIN_SESS, raised_in: JIN_SESS, keys: ['123'], title: 'Jin numeric-key work',
    });
    const jin5 = await h.claim('jin/O5', { leader: 'jin', token: 't-jin-write' });
    assert.equal(jin5.status, 200, JSON.stringify(jin5.body));
    h.addObj('mara/O7', { keys: [], title: 'Mara numeric-key work' });
    const res6 = await h.createAttempt('mara/O7', { body: { key: 123 } });
    assert.equal(res6.status, 422, JSON.stringify(res6.body));
    assert.equal(res6.body.code, 'validation_failed');
    assert.equal(res6.body.field, 'key');
    assert.equal(h.repo.getClaim('123').objective_id, 'jin/O5', 'live claim not replaced');
    assert.equal(h.repo.getClaim('123').attempt_id, jin5.body.attempt_id);
    assert.equal(h.repo.listAttempts('mara/O7').length, 0);
    assert.equal(
      h.repo.listClaims().filter((c) => c.objective_id === 'mara/O7').length, 0,
      'refused non-string key wrote no claims',
    );
    // A requested key with no live claim still admits on the automatic path.
    h.addObj('mara/O2', { keys: [], title: 'Mara free-key work' });
    const ok = await h.createAttempt('mara/O2', { body: { key: 'free-key' } });
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    assert.equal(h.repo.getClaim('free-key').objective_id, 'mara/O2');
    assert.equal(h.repo.getClaim('free-key').attempt_id, ok.body.id);
    // The manual claim path must likewise refuse a requested body.key
    // that is live-claimed by another objective (Jin still holds
    // 'shared' from above), without replacing his claim.
    h.addObj('mara/O8', { keys: [], title: 'Mara manual shared work' });
    const manualShared = await h.claim('mara/O8', { body: { key: 'shared' } });
    assert.equal(manualShared.status, 409, JSON.stringify(manualShared.body));
    assert.equal(manualShared.body.code, 'key_conflict');
    assert.equal(h.repo.getClaim('shared').objective_id, 'jin/O1', 'manual claim did not replace live claim');
    assert.equal(h.repo.getClaim('shared').attempt_id, jinAttemptId);
    assert.equal(h.repo.getAttempt(jinAttemptId).state, 'pending', 'Jin attempt still pending');
    assert.equal(h.repo.listAttempts('mara/O8').length, 0, 'refused manual claim created no attempt');
    // String-normalized comparison on the manual path too: a live
    // claim recorded under the numeric key 456 blocks Mara's string
    // requested key '456' (and vice versa), instead of coexisting as
    // a second claim or replacing Jin's at the store layer.
    h.addObj('jin/O6', {
      session: JIN_SESS, raised_in: JIN_SESS, keys: [456], title: 'Jin numeric-key work',
    });
    // NOT-1709: claiming key 456 through the API is now refused 422
    // before commit (the numeric key fails the Claim schema), so
    // the live numeric claim is seeded directly at the store layer,
    // as a pre-fix row would already exist.
    h.repo.upsertAttempt({
      id: 'jin/O6/A1', objective_id: 'jin/O6', leader: 'jin', kind: 'manual',
      state: 'pending', run: null, version: 1, created_at: NOW, updated_at: NOW, extra: {},
    });
    h.repo.upsertClaim({
      key: 456, leader: 'jin', objective_id: 'jin/O6', attempt_id: 'jin/O6/A1',
      run: null, version: 1, created_at: NOW, extra: {},
    });
    assert.ok(
      h.repo.listClaims().some((c) => String(c.key) === '456' && c.objective_id === 'jin/O6'),
      'Jin numeric claim recorded',
    );
    const jinNumericAttempt = h.repo.listClaims()
      .find((c) => String(c.key) === '456' && c.objective_id === 'jin/O6').attempt_id;
    h.addObj('mara/O9', { keys: [], title: 'Mara manual numeric work' });
    const manualNumeric = await h.claim('mara/O9', { body: { key: '456' } });
    assert.equal(manualNumeric.status, 409, JSON.stringify(manualNumeric.body));
    assert.equal(manualNumeric.body.code, 'key_conflict');
    assert.equal(h.repo.listAttempts('mara/O9').length, 0, 'refused manual numeric claim created no attempt');
    assert.equal(
      h.repo.listClaims().filter((c) => c.objective_id === 'mara/O9').length, 0,
      'refused manual numeric claim wrote no claims',
    );
    assert.equal(
      h.repo.getAttempt(jinNumericAttempt).state, 'pending',
      'Jin numeric attempt still pending',
    );
    // Vice versa: Mara's objective declares the string key '456'
    // while Jin holds it under the numeric key 456; her manual
    // claim (no requested key) is refused all-or-none.
    h.addObj('mara/O10', { keys: ['456'], title: 'Mara declared numeric work' });
    const manualDeclared = await h.claim('mara/O10');
    assert.equal(manualDeclared.status, 409, JSON.stringify(manualDeclared.body));
    assert.equal(manualDeclared.body.code, 'key_conflict');
    assert.ok(
      h.repo.listClaims().some((c) => String(c.key) === '456' && c.objective_id === 'jin/O6'),
      'live numeric claim not replaced',
    );
    assert.equal(h.repo.listAttempts('mara/O10').length, 0);
    assert.equal(
      h.repo.listClaims().filter((c) => c.objective_id === 'mara/O10').length, 0,
      'refused manual declared claim wrote no claims',
    );
    // The explicit manual override remains the only escape (work.py
    // parity): with override_reason the same requested key claims.
    const overridden = await h.claim('mara/O8', {
      body: { key: 'shared', override_reason: 'owner approved the switch' },
    });
    assert.equal(overridden.status, 200, JSON.stringify(overridden.body));
    assert.equal(h.repo.getClaim('shared').objective_id, 'mara/O8');
    assert.equal(h.repo.getClaim('shared').extra.override_reason, 'owner approved the switch');
  } finally { await h.svc.close(); }
});

test('12 attempt transitions are scoped to the path leader: a foreign leader cannot fail Jin\'s attempt', async () => {
  const h = await setup();
  try {
    h.addObj('jin/O1', {
      session: JIN_SESS, raised_in: JIN_SESS, keys: ['k-jin'], title: 'Jin work',
    });
    const cl = await h.claim('jin/O1', { leader: 'jin', token: 't-jin-write' });
    assert.equal(cl.status, 200, JSON.stringify(cl.body));
    const aid = cl.body.attempt_id;
    assert.equal(h.repo.getAttempt(aid).leader, 'jin');
    const versionBefore = h.repo.getAttempt(aid).version;
    // A write:mara token passes HTTP auth for the mara path, but the
    // attempt belongs to jin: every transition under mara must 404
    // without touching Jin's attempt or releasing its keys.
    for (const action of ['fail', 'accept', 'uncertain', 'complete', 'reconcile']) {
      const res = await h.transition(action, 'jin/O1', aid, {
        leader: 'mara', token: 't-main-write', body: { run: 'run-mara' },
      });
      assert.equal(res.status, 404, `${action}: ${JSON.stringify(res.body)}`);
      assert.equal(res.body.code, 'not_found', action);
    }
    const after = h.repo.getAttempt(aid);
    assert.equal(after.state, 'pending', 'foreign fail left state untouched');
    assert.equal(after.version, versionBefore, 'foreign transitions did not write');
    assert.equal(h.repo.getClaim('k-jin').objective_id, 'jin/O1', 'foreign fail did not release keys');
    assert.equal(h.repo.getClaim('k-jin').attempt_id, aid);
    // The owning leader on its own path still works and releases terminally.
    const ok = await h.transition('fail', 'jin/O1', aid, { leader: 'jin', token: 't-jin-write' });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.state, 'failed');
    assert.equal(h.repo.getClaim('k-jin'), null);
  } finally { await h.svc.close(); }
});

test('13 automatic requested key cannot replace a live foreign claim (numeric key, SQLite store)', async () => {
  // Memory adapter, string-vs-numeric: Jin holds key 789 (number) via
  // his declared keys; Mara's automatic request for the string '789'
  // must be refused before any write, whatever the stored key type.
  const h = await setup();
  try {
    h.addObj('jin/O1', {
      session: JIN_SESS, raised_in: JIN_SESS, keys: [789], title: 'Jin numeric work',
    });
    // NOT-1709: Jin's numeric-key claim can no longer be created
    // through the API — the manual response carries the numeric
    // key, which now refuses 422 before commit instead of the old
    // 503-after-write (cf. test 11's jin/O6) — so the live numeric
    // claim is seeded directly at the store layer.
    h.repo.upsertAttempt({
      id: 'jin/O1/A1', objective_id: 'jin/O1', leader: 'jin', kind: 'manual',
      state: 'pending', run: null, version: 1, created_at: NOW, updated_at: NOW, extra: {},
    });
    h.repo.upsertClaim({
      key: 789, leader: 'jin', objective_id: 'jin/O1', attempt_id: 'jin/O1/A1',
      run: null, version: 1, created_at: NOW, extra: {},
    });
    const jinAttemptId = h.repo.listClaims()
      .find((c) => String(c.key) === '789' && c.objective_id === 'jin/O1')?.attempt_id;
    assert.ok(jinAttemptId, 'Jin numeric claim recorded with attempt');
    assert.ok(
      h.repo.listClaims().some((c) => String(c.key) === '789' && c.objective_id === 'jin/O1'),
      'Jin numeric claim recorded',
    );
    h.addObj('mara/O1', { keys: [], title: 'Mara no-key work' });
    const res = await h.createAttempt('mara/O1', { body: { key: '789' } });
    assert.equal(res.status, 409, JSON.stringify(res.body));
    assert.equal(res.body.code, 'key_conflict');
    assert.ok(res.body.message.includes('jin/O1'), res.body.message);
    const held = h.repo.listClaims().find((c) => String(c.key) === '789');
    assert.equal(held.objective_id, 'jin/O1', 'live numeric claim not replaced');
    assert.equal(held.attempt_id, jinAttemptId, 'live numeric claim attempt not replaced');
    assert.equal(h.repo.getAttempt(jinAttemptId).state, 'pending', 'Jin attempt still pending');
    assert.equal(h.repo.listAttempts('mara/O1').length, 0, 'refused admission created no attempt');
    assert.equal(
      h.repo.listClaims().filter((c) => c.objective_id === 'mara/O1').length, 0,
      'refused admission wrote no claims',
    );
  } finally { await h.svc.close(); }

  // SQLite adapter (TEXT primary key): the reviewer's exact scenario —
  // Mara submits body.key='shared' for a keyless objective while Jin's
  // manual pending attempt holds 'shared'. The upsert at the store
  // layer must never replace Jin's claim.
  const { SqliteRepository } = await import('../src/sqlite_repository.mjs');
  const sqliteRepo = new SqliteRepository(':memory:');
  const hs = await setup(sqliteRepo);
  try {
    hs.addObj('jin/O1', {
      session: JIN_SESS, raised_in: JIN_SESS, keys: ['shared'], title: 'Jin shared work',
    });
    const jinClaim = await hs.claim('jin/O1', { leader: 'jin', token: 't-jin-write' });
    assert.equal(jinClaim.status, 200, JSON.stringify(jinClaim.body));
    const jinAttemptId = jinClaim.body.attempt_id;
    assert.equal(hs.repo.getClaim('shared').attempt_id, jinAttemptId);
    hs.addObj('mara/O1', { keys: [], title: 'Mara no-key work' });
    const res = await hs.createAttempt('mara/O1', { body: { key: 'shared' } });
    assert.equal(res.status, 409, JSON.stringify(res.body));
    assert.equal(res.body.code, 'key_conflict');
    assert.ok(res.body.message.includes('shared'), res.body.message);
    const held = hs.repo.getClaim('shared');
    assert.equal(held.objective_id, 'jin/O1', 'SQLite live claim not replaced');
    assert.equal(held.attempt_id, jinAttemptId, 'SQLite live claim attempt not replaced');
    assert.equal(hs.repo.getAttempt(jinAttemptId).state, 'pending', 'Jin attempt still pending');
    assert.equal(hs.repo.listAttempts('mara/O1').length, 0, 'refused admission created no attempt');
    assert.equal(
      hs.repo.listClaims().filter((c) => c.objective_id === 'mara/O1').length, 0,
      'refused admission wrote no claims',
    );
  } finally {
    await hs.svc.close();
    sqliteRepo.close();
  }
});

test('14 shared-database retry: unresolved attempt landing after the pre-check refuses admission inside the transaction', async () => {
  // Two service processes on one SQLite file can both pass the
  // unresolved-attempt pre-check before either commits. The loser
  // must re-check unresolved attempts inside its BEGIN IMMEDIATE
  // transaction (after the winner's commit is visible) instead of
  // only re-checking foreign keys: a same-objective claim is not a
  // foreign conflict, so without the recheck the loser creates a
  // second pending attempt and replaces the winner's claims.
  // Deterministic interleaving: the victim repo's atomic wrapper
  // runs the competitor's full admission (second connection, same
  // file) exactly when the victim reaches its commit — i.e. after
  // the victim's pre-checks, before its transaction begins.
  const { SqliteRepository } = await import('../src/sqlite_repository.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'quest-attempt-race-'));
  const dbPath = join(dir, 'shared.db');
  const repoA = new SqliteRepository(dbPath);
  const repoB = new SqliteRepository(dbPath);
  try {
    const clock = new FixedClock(NOW);
    const handlersA = createAttemptHandlers(repoA, clock);
    const handlersB = createAttemptHandlers(repoB, clock);
    const ctxFor = (oid) => ({
      params: { l: 'mara', id: oid }, body: {},
      token: { session: MAIN, scopes: ['write:mara'], leader: 'mara' },
      query: {}, headers: {},
    });
    const origAtomic = repoA.atomic.bind(repoA);
    let armed = null;
    repoA.atomic = (fn) => {
      const stack = new Error().stack ?? '';
      if (armed && /at (Object\.)?(createAttempt|claimObjective) \(/.test(stack)) {
        const competitor = armed;
        armed = null;
        competitor();
      }
      return origAtomic(fn);
    };
    const expectUnresolvedRefusal = (fn) => {
      try {
        fn();
      } catch (err) {
        assert.equal(err.status, 409, err.message);
        assert.equal(err.code, 'attempt_unresolved');
        assert.match(err.message, /is unresolved for/);
        return;
      }
      assert.fail('admission succeeded despite a committed unresolved attempt');
    };

    // Automatic admission retry across the shared database.
    repoA.upsertObjective(objective('mara/O1', { keys: ['k1'] }));
    let competitor;
    armed = () => { competitor = handlersB.createAttempt(ctxFor('mara/O1')); };
    expectUnresolvedRefusal(() => handlersA.createAttempt(ctxFor('mara/O1')));
    assert.equal(competitor[0], 201, JSON.stringify(competitor));
    const winnerAttempt = competitor[1].id;
    assert.equal(repoA.listAttempts('mara/O1').length, 1, 'loser created no second attempt');
    assert.equal(repoA.getAttempt(winnerAttempt)?.state, 'pending', 'winner attempt still pending');
    assert.equal(repoA.getClaim('k1')?.attempt_id, winnerAttempt, 'winner claim not replaced');

    // Manual claim retry across the shared database.
    repoA.upsertObjective(objective('mara/O2', { keys: ['k2'] }));
    let competitorClaim;
    armed = () => { competitorClaim = handlersB.claimObjective(ctxFor('mara/O2')); };
    expectUnresolvedRefusal(() => handlersA.claimObjective(ctxFor('mara/O2')));
    assert.equal(competitorClaim[0], 200, JSON.stringify(competitorClaim));
    const manualWinner = competitorClaim[1].attempt_id;
    assert.equal(repoA.listAttempts('mara/O2').length, 1, 'loser created no second manual attempt');
    assert.equal(repoA.getAttempt(manualWinner)?.state, 'pending', 'winner manual attempt still pending');
    assert.equal(repoA.getClaim('k2')?.attempt_id, manualWinner, 'winner manual claim not replaced');
  } finally {
    repoA.close();
    repoB.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('15 NOT-1752 a fresh lost signal alone ends the run in both the work view and claim', async () => {
  const h = await setup();
  try {
    // One shared terminal set, including 'lost', behind both paths.
    const attemptMod = await import('../src/attempt.mjs');
    const workMod = await import('../src/work.mjs');
    assert.ok(attemptMod.TERMINAL_RUN_STATES?.has('lost'), 'shared set includes lost');
    assert.equal(workMod.TERMINAL_RUN_STATES, attemptMod.TERMINAL_RUN_STATES,
      'work view and admission share the same terminal set object');

    // The lost run is linked only by a stored claim row: no attempt row
    // (hence no resolved/superseded attempt evidence) and no matching
    // last_run_end. Only the fresh lost signal can end this run.
    h.addObj('mara/O1', { keys: ['k15'] });
    h.repo.upsertClaim({
      key: 'k15', leader: 'mara', objective_id: 'mara/O1',
      attempt_id: 'mara/O1/A1', run: 'run-lost', version: 1,
      created_at: NOW, extra: {},
    });
    h.signal('run', 'run-lost', { state: 'lost' }); // observed NOW: fresh
    assert.equal(h.repo.listAttempts('mara/O1').length, 0, 'no attempt evidence seeded');
    assert.equal(h.repo.getObjective('mara/O1').extra.last_run_end, undefined);

    const w = await workView(h);
    assert.deepEqual(runBlockerOf(w, 'mara/O1'), [], 'work view clears the lost run blocker');
    assert.ok(isCandidate(w, 'mara/O1'), 'work view lists the objective as a candidate');

    const cl = await h.claim('mara/O1');
    assert.equal(cl.status, 200, JSON.stringify(cl.body));
    assert.equal(cl.body.attempt_id, 'mara/O1/A1', 'fresh claim creates the next attempt');
    assert.equal(h.repo.getClaim('k15').attempt_id, 'mara/O1/A1');
  } finally { await h.svc.close(); }
});

test('16 NOT-1752 complete A1 with an old running signal does not block when only A2 is named by last_run_end', async () => {
  const h = await setup();
  try {
    h.addObj('mara/O1', {
      keys: ['k16'],
      extra: { last_run_end: { run: 'run-a2', state: 'complete', at: NOW } },
    });
    seedAttempt(h, 'mara/O1', 1, 'run-a1', 'complete');
    seedAttempt(h, 'mara/O1', 2, 'run-a2', 'complete');
    // A1's run still carries an old running signal; the latest
    // last_run_end marker names only A2 and so cannot clear A1.
    h.repo.putSignal({
      kind: 'run', key: 'run-a1', leader: 'mara', body: { state: 'running' },
      observed_at: OLD, version: 1, extra: {},
    });

    const w = await workView(h);
    assert.deepEqual(runBlockerOf(w, 'mara/O1'), [], 'work view clears both ended runs');
    assert.ok(isCandidate(w, 'mara/O1'), 'work view lists the objective as a candidate');

    const cl = await h.claim('mara/O1');
    assert.equal(cl.status, 200, JSON.stringify(cl.body));
    assert.equal(cl.body.attempt_id, 'mara/O1/A3', 'fresh claim creates A3');
    assert.equal(h.repo.listAttempts('mara/O1').length, 3);
  } finally { await h.svc.close(); }
});

test('17 NOT-1752 a latest complete or failed attempt with no signal and no marker permits redispatch', async () => {
  const h = await setup();
  try {
    // Latest attempt complete; omit its run signal and any last_run_end.
    h.addObj('mara/O1', { keys: ['k17a'] });
    seedAttempt(h, 'mara/O1', 1, 'run-done-quiet', 'complete');
    // Latest attempt failed; omit its run signal and any last_run_end.
    h.addObj('mara/O2', { keys: ['k17b'] });
    seedAttempt(h, 'mara/O2', 1, 'run-failed-quiet', 'failed');
    assert.equal(h.repo.getSignal('run', 'run-done-quiet'), null);
    assert.equal(h.repo.getSignal('run', 'run-failed-quiet'), null);

    const w = await workView(h);
    for (const oid of ['mara/O1', 'mara/O2']) {
      assert.deepEqual(runBlockerOf(w, oid), [], `work view clears ${oid}`);
      assert.ok(isCandidate(w, oid), `work view candidate ${oid}`);
    }
    for (const [oid, key] of [['mara/O1', 'k17a'], ['mara/O2', 'k17b']]) {
      const cl = await h.claim(oid);
      assert.equal(cl.status, 200, `${oid}: ${JSON.stringify(cl.body)}`);
      assert.equal(cl.body.attempt_id, `${oid}/A2`, 'fresh claim creates the next attempt');
      assert.equal(h.repo.getClaim(key).objective_id, oid);
    }
  } finally { await h.svc.close(); }
});

test('18 NOT-1752 a later resolved attempt on the same objective supersedes an earlier run; another objective does not', async () => {
  const h = await setup();
  try {
    // Same objective: earlier run (expired pending attempt, no signal
    // at all) superseded by a later complete attempt. Seeded out of
    // canonical order (A2 stored before A1) to prove ordering is by
    // attempt number, not storage order.
    h.addObj('mara/O1', { keys: ['k18a'] });
    seedAttempt(h, 'mara/O1', 2, 'run-new', 'complete');
    seedAttempt(h, 'mara/O1', 1, 'run-old', 'pending', { created_at: OLD, updated_at: OLD });
    // Canonical numeric order, not lexicographic: A10 (complete)
    // supersedes the A2 run (expired pending, no signal).
    h.addObj('mara/O2', { keys: ['k18b'] });
    seedAttempt(h, 'mara/O2', 10, 'run-a10', 'complete');
    seedAttempt(h, 'mara/O2', 2, 'run-a2-old', 'pending', { created_at: OLD, updated_at: OLD });
    // Another objective's later resolved attempt reusing the same run
    // id must have no effect on mara/O3 (matching is by objective+run).
    h.addObj('mara/O3', { keys: ['k18c'] });
    seedAttempt(h, 'mara/O3', 1, 'run-keep', 'pending', { created_at: OLD, updated_at: OLD });
    h.addObj('mara/O4', { keys: ['k18d'] });
    seedAttempt(h, 'mara/O4', 1, 'run-keep', 'complete');
    seedAttempt(h, 'mara/O4', 2, 'run-other', 'complete');

    const w = await workView(h);
    for (const oid of ['mara/O1', 'mara/O2']) {
      assert.deepEqual(runBlockerOf(w, oid), [], `work view clears superseded run for ${oid}`);
      assert.ok(isCandidate(w, oid), `work view candidate ${oid}`);
    }
    assert.deepEqual(runBlockerOf(w, 'mara/O3'), ['run run-keep in flight (run signal unknown)'],
      'another objective\'s resolved attempt does not clear this run');

    for (const oid of ['mara/O1', 'mara/O2']) {
      const before = h.repo.listAttempts(oid).length;
      const cl = await h.claim(oid);
      assert.equal(cl.status, 200, `${oid}: ${JSON.stringify(cl.body)}`);
      assert.equal(h.repo.listAttempts(oid).length, before + 1, 'fresh claim creates next attempt');
    }
    const refused = await h.claim('mara/O3');
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.equal(refused.body.code, 'not_auto_startable');
    assert.match(refused.body.message, /run run-keep in flight/);
    assert.equal(h.repo.listAttempts('mara/O3').length, 1, 'refused claim created no attempt');

    // Supersession clears the run blocker only: a still-unresolved
    // (accepted) earlier attempt keeps the unresolved-attempt safeguard.
    h.addObj('mara/O5', { keys: ['k18e'] });
    seedAttempt(h, 'mara/O5', 1, 'run-held', 'accepted');
    seedAttempt(h, 'mara/O5', 2, 'run-held-new', 'complete');
    const w2 = await workView(h);
    assert.deepEqual(runBlockerOf(w2, 'mara/O5'), [],
      'superseded accepted run drops out of the work view');
    assert.match(blockedReasons(w2, 'mara/O5').join('; '), /unresolved attempt mara\/O5\/A1/,
      'unresolved-attempt safeguard intact');
    const held = await h.claim('mara/O5');
    assert.equal(held.status, 409, JSON.stringify(held.body));
    assert.equal(held.body.code, 'attempt_unresolved');
    assert.equal(h.repo.listAttempts('mara/O5').length, 2, 'refused claim created no attempt');
  } finally { await h.svc.close(); }
});

test('19 NOT-1752 ended history plus a genuinely live current run still blocks both paths', async () => {
  const h = await setup();
  try {
    // Ended history (A1/A2 complete) plus a live current run (A3
    // accepted, fresh running signal): the current run blocks.
    h.addObj('mara/O1', {
      keys: ['k19a'],
      extra: { last_run_end: { run: 'run-hist-2', state: 'complete', at: NOW } },
    });
    seedAttempt(h, 'mara/O1', 1, 'run-hist-1', 'complete');
    seedAttempt(h, 'mara/O1', 2, 'run-hist-2', 'complete');
    seedAttempt(h, 'mara/O1', 3, 'run-live', 'accepted');
    h.signal('run', 'run-live', { state: 'running' });
    // A missing signal alone never clears an unresolved current run:
    // A1 accepted with no run signal (and no resolved later attempt).
    h.addObj('mara/O2', { keys: ['k19b'] });
    seedAttempt(h, 'mara/O2', 1, 'run-mystery', 'accepted');
    // A live run linked only via extra.current_run (no attempt row):
    // the claim-path run check itself must refuse.
    h.addObj('mara/O3', { keys: ['k19c'], extra: { current_run: 'run-extra-live' } });
    h.signal('run', 'run-extra-live', { state: 'running' });

    const w = await workView(h);
    assert.deepEqual(runBlockerOf(w, 'mara/O1'), ['run run-live in flight'],
      'work view blocks on the live current run only, not ended history');
    assert.deepEqual(runBlockerOf(w, 'mara/O2'),
      ['run run-mystery in flight (run signal unknown)'],
      'missing signal does not clear an unresolved current run');
    assert.deepEqual(runBlockerOf(w, 'mara/O3'), ['run run-extra-live in flight']);

    for (const oid of ['mara/O1', 'mara/O2']) {
      const before = h.repo.listAttempts(oid).length;
      const cl = await h.claim(oid);
      assert.ok([409, 422].includes(cl.status), `${oid}: ${JSON.stringify(cl.body)}`);
      assert.equal(h.repo.listAttempts(oid).length, before, 'refused claim created no attempt');
    }
    const extraRefused = await h.claim('mara/O3');
    assert.equal(extraRefused.status, 422, JSON.stringify(extraRefused.body));
    assert.equal(extraRefused.body.code, 'not_auto_startable');
    assert.match(extraRefused.body.message, /run run-extra-live in flight/);
    assert.equal(h.repo.listAttempts('mara/O3').length, 0, 'refused claim created no attempt');
  } finally { await h.svc.close(); }
});


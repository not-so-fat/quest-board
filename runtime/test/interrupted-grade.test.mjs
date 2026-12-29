// NOT-1678: grade an interrupted attempt against its existing
// Objective check, without a successful run result. Run:
//   node --test runtime/test/interrupted-grade.test.mjs
// Lost/failed/capped attempts replay to exactly one durable grade
// (evidence on pass, an explicit review reason otherwise); stale
// attempts and unauthorized scopes mutate nothing and create no
// new attempt. Imports only base-existing modules (harness, clock,
// repository) and drives the documented operation over HTTP, so at
// the issue base every scenario fails by assertion (no route for
// grade-interrupted yet), not by a missing-module error.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startService } from '../src/harness.mjs';
import { FixedClock } from '../src/clock.mjs';
import { MemoryRepository } from '../src/repository.mjs';

const NOW = '2026-01-15T13:00:00-08:00';
const WRITE = 'qs-interrupted-write';
const JINWRITE = 'qs-interrupted-jin-write';
const READ = 'qs-interrupted-read';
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
    leader: aid.split('/')[0], kind: 'automatic', state: 'accepted',
    run, version: 1, created_at: '2026-01-15T12:00:00-08:00',
    updated_at: '2026-01-15T12:00:00-08:00', extra: {}, ...over,
  };
}

async function setup() {
  const repo = new MemoryRepository();
  const svc = await startService({ mode: 'serve', repo, clock: new FixedClock(NOW) });
  const tok = (id, secret, leader, scopes, session) => repo.putToken({
    id, leader, label: id, scopes, session, run: null, revoked: false,
    _secret: secret, created_at: null, version: 1,
  });
  tok('tok-write', WRITE, 'mara', ['write:mara', 'read:mara'], MARA_SESS);
  tok('tok-jin', JINWRITE, 'jin', ['write:jin', 'read:jin'], JIN_SESS);
  tok('tok-read', READ, 'mara', ['read:mara'], null);
  repo.upsertGoal({ id: 'mara/G1', leader: 'mara', title: 'Goal', state: 'active', version: 1, extra: {} });
  repo.upsertGoal({ id: 'jin/G1', leader: 'jin', title: 'Goal', state: 'active', version: 1, extra: {} });
  repo.upsertQuest(quest());
  let n = 0;
  const key = (stem = 'ig') => `${stem}-${++n}`;
  // Grade the attempt named by aid on objective oid. If-Match tracks
  // the objective version (the entity this operation settles), read
  // fresh unless a test pins a stale one.
  const grade = (aid, body = {}, { oid = 'mara/O1', token = WRITE, ifMatch = null, idemKey = null } = {}) => {
    const leader = oid.split('/')[0];
    const obj = repo.getObjective(oid);
    return svc.request('POST', `/v1/leaders/${leader}/objectives/${oid}/attempts/${aid}/grade-interrupted`, {
      body, token,
      headers: {
        'Idempotency-Key': idemKey ?? key(),
        'If-Match': String(ifMatch ?? obj.version),
      },
    });
  };
  const postObj = (oid, suffix, body, token = WRITE) => svc.request(
    'POST', `/v1/leaders/${oid.split('/')[0]}/objectives/${oid}/${suffix}`, {
      body, token,
      headers: {
        'Idempotency-Key': key('obj'),
        'If-Match': String(repo.getObjective(oid).version),
      },
    },
  );
  const evidence = (oid = 'mara/O1', kind = null) => repo
    .listObjectiveEvents(oid, kind)
    .map((e) => e.body).filter((b) => typeof b === 'string');
  const attemptsOf = (oid = 'mara/O1') => repo.listAttempts(oid).map((a) => a.id);
  const interruptedGrades = (oid = 'mara/O1') =>
    repo.getObjective(oid).extra?.interrupted_grades ?? {};
  return { svc, repo, grade, postObj, evidence, attemptsOf, interruptedGrades };
}

test('1 kill after the fixture effect lands: grade twice, one pass with check evidence, no new attempt', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'quest-interrupted-'));
  const h = await setup();
  try {
    h.repo.upsertObjective(objective('mara/O1', {
      done_tier: 'file', done_check: 'fixture output file exists',
    }));
    h.repo.upsertAttempt(mkAttempt('mara/O1/A1', 'run-1'));
    h.repo.upsertClaim({
      key: 'key-1', leader: 'mara', objective_id: 'mara/O1',
      attempt_id: 'mara/O1/A1', run: 'run-1', version: 1,
    });
    // Start the fixture run as a real process: it lands its effect
    // (writes the output file a file-tier check probes) and then
    // stays alive. Only once the effect is observably on disk do we
    // kill the process (SIGKILL, so no result can be posted) and
    // wait for its exit. The supervisor then reports the run lost;
    // no result was ever stored. The probe below is taken from the
    // post-kill filesystem, not from the fixture's own claim.
    const effect = join(dir, 'fixture-output.txt');
    const fixtureScript = join(dir, 'fixture-runner.mjs');
    writeFileSync(fixtureScript,
      "import { writeFileSync } from 'node:fs';\n"
      + "writeFileSync(process.argv[2], 'effect landed\\n');\n"
      + 'setInterval(() => {}, 1000);\n');
    const fixture = spawn(process.execPath, [fixtureScript, effect], { stdio: 'ignore' });
    assert.ok(Number.isInteger(fixture.pid) && fixture.pid > 0, 'fixture run started');
    try {
      const deadline = Date.now() + 5000;
      while (!existsSync(effect)) {
        assert.equal(fixture.exitCode, null, 'fixture run exited before its effect landed');
        assert.ok(Date.now() < deadline, 'fixture effect never landed');
        // eslint-disable-next-line no-await-in-loop
        await new Promise((resolve) => { setTimeout(resolve, 20); });
      }
      fixture.kill('SIGKILL');
      const [code, signal] = await new Promise((resolve) => {
        fixture.once('exit', (c, s) => resolve([c, s]));
      });
      assert.equal(signal, 'SIGKILL', `fixture run killed after its effect landed (exit code ${code})`);
      assert.equal(fixture.exitCode, null);
      assert.ok(fixture.signalCode === 'SIGKILL' || signal === 'SIGKILL');
    } catch (err) {
      if (fixture.exitCode === null && fixture.signalCode === null) fixture.kill('SIGKILL');
      throw err;
    }
    const probes = [{ file_exists: existsSync(effect) }];
    assert.deepEqual(probes, [{ file_exists: true }], 'effect survived the kill');
    const lost = await h.postObj('mara/O1', 'run-end', { run: 'run-1', state: 'lost', node: 'node-a' });
    assert.equal(lost.status, 200, JSON.stringify(lost.body));
    assert.equal(lost.body.status, 'review');
    assert.equal(h.repo.getResult('run-1'), null, 'no successful run result exists');
    const attemptsBefore = h.attemptsOf();
    const attemptBefore = structuredClone(h.repo.getAttempt('mara/O1/A1'));

    const first = await h.grade('mara/O1/A1', { probes });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.objective_id, 'mara/O1');
    assert.equal(first.body.attempt_id, 'mara/O1/A1', 'stable attempt identity');
    assert.equal(first.body.run, 'run-1');
    assert.equal(first.body.outcome, 'done');
    assert.equal(first.body.status, 'done');
    assert.equal(first.body.grade.state, 'pass');
    assert.equal(first.body.grade.tier, 'file');
    assert.equal(first.body.done_check_grade.state, 'pass');
    assert.equal(first.body.review_reason, null);
    assert.equal(first.body.replayed, false);
    const objAfterFirst = h.repo.getObjective('mara/O1');
    assert.equal(objAfterFirst.status, 'done');
    assert.equal(objAfterFirst.waiting_on, 'none');
    assert.equal(h.repo.getClaim('key-1'), null, 'grading releases the interrupted run claim');

    const second = await h.grade('mara/O1/A1', { probes });
    assert.equal(second.status, 200, JSON.stringify(second.body));
    assert.equal(second.body.replayed, true, 'second grade replays the durable grade');
    assert.deepEqual(second.body.grade, first.body.grade);
    assert.equal(second.body.graded_at, first.body.graded_at);
    assert.equal(second.body.outcome, 'done');

    // One durable grade, one evidence line, no duplicated settlement,
    // and no new (or mutated) attempt.
    assert.deepEqual(Object.keys(h.interruptedGrades()), ['mara/O1/A1']);
    assert.equal(h.interruptedGrades()['mara/O1/A1'].grade.state, 'pass');
    const gradeLines = h.evidence().filter((l) => l.includes('interrupted done check'));
    assert.equal(gradeLines.length, 1, JSON.stringify(gradeLines));
    assert.match(gradeLines[0], /pass \(file\): attempt mara\/O1\/A1 source run-1: probe file_exists/);
    assert.equal(first.body.evidence, gradeLines[0]);
    assert.equal(h.repo.getObjective('mara/O1').version, objAfterFirst.version,
      'replay mutates nothing');
    assert.deepEqual(h.attemptsOf(), attemptsBefore, 'no new attempt');
    assert.deepEqual(h.repo.getAttempt('mara/O1/A1'), attemptBefore, 'attempt identity unchanged');
    assert.equal(h.repo.getResult('run-1'), null, 'grading stored no result');
    assert.deepEqual(h.repo.listObjectives().filter((o) => o.parent === 'mara/O1'), [],
      'grading created no settlement children');
  } finally {
    await h.svc.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('2 failed attempt with an unmet check yields an explicit review reason, never a false success', async () => {
  const h = await setup();
  try {
    h.repo.upsertObjective(objective('mara/O1', {
      done_tier: 'file', done_check: 'fixture output file exists',
    }));
    h.repo.upsertAttempt(mkAttempt('mara/O1/A1', 'run-1', {
      state: 'failed', extra: { failure_reason: 'worker exited 137' },
    }));
    const body = { probes: [{ file_exists: false }] };
    const first = await h.grade('mara/O1/A1', body);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.grade.state, 'unmet');
    assert.equal(first.body.outcome, 'review');
    assert.equal(first.body.status, 'review');
    assert.match(first.body.review_reason, /unmet|probe reports file missing/);
    assert.match(first.body.review_reason, /mara\/O1\/A1/);
    assert.equal(h.repo.getObjective('mara/O1').status, 'review', 'unmet is never done');
    const versionAfterFirst = h.repo.getObjective('mara/O1').version;
    const second = await h.grade('mara/O1/A1', body);
    assert.equal(second.status, 200, JSON.stringify(second.body));
    assert.equal(second.body.replayed, true);
    assert.equal(second.body.review_reason, first.body.review_reason);
    assert.equal(h.evidence().filter((l) => l.includes('interrupted done check')).length, 1);
    assert.equal(h.repo.getObjective('mara/O1').version, versionAfterFirst, 'replay mutates nothing');
    assert.deepEqual(h.attemptsOf(), ['mara/O1/A1']);
  } finally { await h.svc.close(); }
});

test('3 capped attempt and unavailable checks (no probe, no result) are inconclusive reviews with reasons', async () => {
  const h = await setup();
  try {
    // Capped: the attempt failed because its client was capped; the
    // url check cannot be graded without a probe.
    h.repo.upsertObjective(objective('mara/O1', {
      done_tier: 'url', done_check: 'https://example.test/health returns 200',
    }));
    h.repo.upsertAttempt(mkAttempt('mara/O1/A1', 'run-1', {
      state: 'failed', extra: { capped: true, cap_reason: 'codex capped until tomorrow' },
    }));
    const capped = await h.grade('mara/O1/A1', {});
    assert.equal(capped.status, 200, JSON.stringify(capped.body));
    assert.equal(capped.body.grade.state, 'ungraded');
    assert.equal(capped.body.outcome, 'review');
    assert.equal(capped.body.status, 'review');
    assert.match(capped.body.review_reason, /no url_status probe supplied/);
    assert.match(capped.body.review_reason, /capped/, 'reason names the capped interruption');
    assert.equal(h.repo.getObjective('mara/O1').status, 'review', 'inconclusive is never done');

    // Unavailable verified evidence: a verified-tier objective whose
    // interrupted attempt stored no result grades missing -> review.
    h.repo.upsertObjective(objective('mara/O2', {
      done_tier: 'verified', done_check: 'verified entries pass now',
    }));
    h.repo.upsertAttempt(mkAttempt('mara/O2/A1', 'run-2', { state: 'failed' }));
    const missing = await h.grade('mara/O2/A1', {}, { oid: 'mara/O2' });
    assert.equal(missing.status, 200, JSON.stringify(missing.body));
    assert.equal(missing.body.grade.state, 'missing');
    assert.match(missing.body.review_reason, /no stored result to verify against/);
    assert.equal(missing.body.status, 'review');
    assert.equal(h.repo.getObjective('mara/O2').status, 'review');
    // A tierless objective is likewise an explicit review, not a pass.
    h.repo.upsertObjective(objective('mara/O3', {}));
    h.repo.upsertAttempt(mkAttempt('mara/O3/A1', 'run-3', { state: 'uncertain' }));
    const tierless = await h.grade('mara/O3/A1', {}, { oid: 'mara/O3' });
    assert.equal(tierless.status, 200, JSON.stringify(tierless.body));
    assert.equal(tierless.body.grade.state, 'missing');
    assert.equal(tierless.body.outcome, 'review');
    assert.match(tierless.body.review_reason, /no done tier recorded/);
  } finally { await h.svc.close(); }
});

test('4 stale attempts refuse without mutation: superseded attempt and stale If-Match', async () => {
  const h = await setup();
  try {
    h.repo.upsertObjective(objective('mara/O1', {
      done_tier: 'file', done_check: 'fixture output file exists',
    }));
    h.repo.upsertAttempt(mkAttempt('mara/O1/A1', 'run-1', { state: 'failed' }));
    h.repo.upsertAttempt(mkAttempt('mara/O1/A2', 'run-2', { state: 'failed' }));
    const before = structuredClone(h.repo.getObjective('mara/O1'));
    const staleAttempt = await h.grade('mara/O1/A1', { probes: [{ file_exists: true }] });
    assert.equal(staleAttempt.status, 409, JSON.stringify(staleAttempt.body));
    assert.equal(staleAttempt.body.code, 'not_latest_attempt');
    assert.equal(staleAttempt.body.field, 'aid');
    assert.deepEqual(h.repo.getObjective('mara/O1'), before, 'stale grade mutates nothing');
    assert.deepEqual(h.evidence(), []);
    assert.deepEqual(h.interruptedGrades(), {});

    const staleVersion = await h.grade('mara/O1/A2', { probes: [{ file_exists: true }] }, { ifMatch: 999 });
    assert.equal(staleVersion.status, 412, JSON.stringify(staleVersion.body));
    assert.deepEqual(h.repo.getObjective('mara/O1'), before, 'stale version mutates nothing');
    assert.deepEqual(h.evidence(), []);

    // An unknown attempt and an attempt of another objective are 404s.
    const unknown = await h.grade('mara/O1/A9', { probes: [{ file_exists: true }] });
    assert.equal(unknown.status, 404, JSON.stringify(unknown.body));
    assert.equal(unknown.body.field, 'aid');
    h.repo.upsertObjective(objective('mara/O2', { done_tier: 'file' }));
    const foreign = await h.grade('mara/O1/A2', { probes: [{ file_exists: true }] }, { oid: 'mara/O2' });
    assert.equal(foreign.status, 404, JSON.stringify(foreign.body));
    assert.deepEqual(h.repo.getObjective('mara/O1'), before);
    assert.deepEqual(h.attemptsOf(), ['mara/O1/A1', 'mara/O1/A2'], 'no new attempt from refusals');

    // A stored grade does not rescue a superseded attempt: grade A1
    // (an unmet review), supersede it with a newer attempt A2, then
    // grading A1 again must be the stale 409 — not a 200 replay of
    // the prior grade — and must mutate nothing.
    h.repo.upsertObjective(objective('mara/O9', {
      done_tier: 'file', done_check: 'fixture output file exists',
    }));
    h.repo.upsertAttempt(mkAttempt('mara/O9/A1', 'run-9a', { state: 'failed' }));
    const origBody = { probes: [{ file_exists: false }] };
    const origVersion = h.repo.getObjective('mara/O9').version;
    const origOpts = { oid: 'mara/O9', ifMatch: origVersion, idemKey: 'ig-o9-a1-original' };
    const graded = await h.grade('mara/O9/A1', origBody, origOpts);
    assert.equal(graded.status, 200, JSON.stringify(graded.body));
    assert.equal(graded.body.grade.state, 'unmet');
    assert.equal(graded.body.outcome, 'review');
    assert.equal(graded.body.replayed, false);
    const afterGrade = structuredClone(h.repo.getObjective('mara/O9'));
    const evidenceAfterGrade = h.evidence('mara/O9');
    // Repeating the original request verbatim (same Idempotency-Key,
    // same If-Match) while A1 is still latest replays the durable
    // grade: replayed=true, not the first response's replayed=false.
    const sameKeyReplay = await h.grade('mara/O9/A1', origBody, origOpts);
    assert.equal(sameKeyReplay.status, 200, JSON.stringify(sameKeyReplay.body));
    assert.equal(sameKeyReplay.body.replayed, true, 'same-key replay marks the grade replayed');
    assert.equal(sameKeyReplay.body.grade.state, 'unmet');
    assert.deepEqual(h.repo.getObjective('mara/O9'), afterGrade, 'same-key replay mutates nothing');
    h.repo.upsertAttempt(mkAttempt('mara/O9/A2', 'run-9b', { state: 'failed' }));
    // The HTTP idempotency cache must not rescue a superseded attempt:
    // repeating the original request (same key/body/If-Match) after A2
    // exists is the stale 409, checked before any cached replay.
    const supersededSameKey = await h.grade('mara/O9/A1', origBody, origOpts);
    assert.equal(supersededSameKey.status, 409, JSON.stringify(supersededSameKey.body));
    assert.equal(supersededSameKey.body.code, 'not_latest_attempt');
    assert.equal(supersededSameKey.body.field, 'aid');
    assert.deepEqual(h.repo.getObjective('mara/O9'), afterGrade,
      'superseded same-key replay mutates nothing');
    assert.deepEqual(h.evidence('mara/O9'), evidenceAfterGrade);
    const supersededReplay = await h.grade('mara/O9/A1', { probes: [{ file_exists: true }] }, { oid: 'mara/O9' });
    assert.equal(supersededReplay.status, 409, JSON.stringify(supersededReplay.body));
    assert.equal(supersededReplay.body.code, 'not_latest_attempt');
    assert.equal(supersededReplay.body.field, 'aid');
    assert.deepEqual(h.repo.getObjective('mara/O9'), afterGrade,
      'grading a superseded attempt with a stored grade mutates nothing');
    assert.deepEqual(h.evidence('mara/O9'), evidenceAfterGrade);
    assert.deepEqual(Object.keys(h.interruptedGrades('mara/O9')), ['mara/O9/A1'],
      'the durable grade record stays, but is not replayed');
    assert.deepEqual(h.attemptsOf('mara/O9'), ['mara/O9/A1', 'mara/O9/A2']);
    // The newer attempt stays gradeable.
    const latest = await h.grade('mara/O9/A2', { probes: [{ file_exists: true }] }, { oid: 'mara/O9' });
    assert.equal(latest.status, 200, JSON.stringify(latest.body));
    assert.equal(latest.body.grade.state, 'pass');
  } finally { await h.svc.close(); }
});

test('5 unauthorized scope refuses without mutation: other leader, read-only, and bad token', async () => {
  const h = await setup();
  try {
    h.repo.upsertObjective(objective('mara/O1', {
      done_tier: 'file', done_check: 'fixture output file exists',
    }));
    h.repo.upsertAttempt(mkAttempt('mara/O1/A1', 'run-1', { state: 'failed' }));
    const before = structuredClone(h.repo.getObjective('mara/O1'));
    const body = { probes: [{ file_exists: true }] };
    const otherLeader = await h.grade('mara/O1/A1', body, { token: JINWRITE });
    assert.equal(otherLeader.status, 403, JSON.stringify(otherLeader.body));
    const readOnly = await h.grade('mara/O1/A1', body, { token: READ });
    assert.equal(readOnly.status, 403, JSON.stringify(readOnly.body));
    const badToken = await h.grade('mara/O1/A1', body, { token: 'qs-not-a-token' });
    assert.equal(badToken.status, 401, JSON.stringify(badToken.body));
    assert.deepEqual(h.repo.getObjective('mara/O1'), before, 'unauthorized grades mutate nothing');
    assert.deepEqual(h.evidence(), []);
    assert.deepEqual(h.interruptedGrades(), {});
    assert.deepEqual(h.attemptsOf(), ['mara/O1/A1']);
    // The scoped owner can still grade afterwards (refusals left it open).
    const ok = await h.grade('mara/O1/A1', body);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.grade.state, 'pass');
  } finally { await h.svc.close(); }
});

test('6 dealer-linked objectives keep supervisor authority: probes never pass them, merge evidence does', async () => {
  const h = await setup();
  try {
    // A passing file probe must not close a dealer-linked objective:
    // grading reads merge evidence alone (grade_done_check R51).
    h.repo.upsertObjective(objective('mara/O1', {
      done_tier: 'file', done_check: 'fixture output file exists', dealer_issue: 'NOT-1600',
    }));
    h.repo.upsertAttempt(mkAttempt('mara/O1/A1', 'run-1', { state: 'failed' }));
    const refused = await h.grade('mara/O1/A1', { probes: [{ file_exists: true }] });
    assert.equal(refused.status, 200, JSON.stringify(refused.body));
    assert.equal(refused.body.grade.state, 'unmet');
    assert.match(refused.body.grade.detail, /dealer-linked from merge evidence alone/);
    assert.equal(refused.body.outcome, 'review');
    assert.equal(h.repo.getObjective('mara/O1').status, 'review', 'no false success for dealer-linked');

    // With merge evidence recorded, the same interrupted grade passes
    // on the merge alone even though the probe reports missing.
    h.repo.upsertObjective(objective('mara/O2', {
      done_tier: 'file', done_check: 'fixture output file exists', dealer_issue: 'NOT-1601',
    }));
    h.repo.upsertAttempt(mkAttempt('mara/O2/A1', 'run-2', { state: 'failed' }));
    h.repo.putObjectiveEvent({
      id: 'mara/O2/E1', objective_id: 'mara/O2', leader: 'mara', kind: 'evidence',
      body: 'NOT-1601 merged into main', at: '2026-01-15T12:00:00-08:00',
    });
    const merged = await h.grade('mara/O2/A1', { probes: [{ file_exists: false }] }, { oid: 'mara/O2' });
    assert.equal(merged.status, 200, JSON.stringify(merged.body));
    assert.equal(merged.body.grade.state, 'pass');
    assert.equal(merged.body.status, 'done');
    assert.equal(h.repo.getObjective('mara/O2').status, 'done');
  } finally { await h.svc.close(); }
});

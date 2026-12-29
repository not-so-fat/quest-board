// NOT-1658 focused scenarios (budget: 8) porting
// tests/test_routine_scheduler.py against the Node service in
// runtime/src/routines.mjs: create/list, pause/resume, manual fire,
// due tick, timezone boundaries, missed ticks, weekly/cron forms,
// restart persistence on the node:sqlite store, the CLI round-trip
// and the serve --routine-tick-interval hook. Settlement grading of
// a fired objective stays with the settlement port (its operations
// remain 501 stubs here); the fired objective is asserted as the
// ordinary form=routine objective the scheduler creates.
// Run: node --test runtime/test/routine.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startService, runCli } from '../src/harness.mjs';
import { FixedClock } from '../src/clock.mjs';
import { MemoryRepository } from '../src/repository.mjs';
import { SqliteRepository } from '../src/sqlite_repository.mjs';
import { QuestClient, QuestApiError } from '../src/client.mjs';
import {
  parseSchedule, createRoutineHandlers, startRoutineTicker,
} from '../src/routines.mjs';

const WRITE = 'qs-routine-write';
const JINWRITE = 'qs-routine-jin-write';
const SESSION = 'claude:session-mara-1';
const TZ = 'America/Los_Angeles';
const HERE = dirname(fileURLToPath(import.meta.url));
const RUNTIME_ROOT = resolve(HERE, '..');

class SettableClock {
  constructor(iso) { this.set(iso); }
  set(iso) { this.ms = typeof iso === 'number' ? iso : Date.parse(iso); }
  now() { return new Date(this.ms); }
  nowIso() { return new FixedClock(new Date(this.ms).toISOString()).nowIso(); }
  todayIso() { return this.nowIso().slice(0, 10); }
}

function seedTokens(repo) {
  repo.putToken({
    id: 'tok-write', _secret: WRITE, leader: 'mara', label: 'write',
    scopes: ['write:mara', 'read:mara'], session: SESSION, run: null, revoked: false, version: 1,
  });
  repo.putToken({
    id: 'tok-jin-write', _secret: JINWRITE, leader: 'jin', label: 'jin write',
    scopes: ['write:jin', 'read:jin'], session: 'claude:session-jin-1', run: null, revoked: false, version: 1,
  });
}

function routineBody(over = {}) {
  return {
    id: 'morning-check',
    title: 'Morning check',
    schedule: 'daily 06:00',
    timezone: TZ,
    instructions: 'Run the morning check and report what changed.',
    done_tier: 'verified',
    done_check: 'the check run is verified by a stored result',
    ...over,
  };
}

async function routineService({ repo = new MemoryRepository(), iso = '2026-01-15T05:00:00-08:00', mode = 'serve' } = {}) {
  const clock = new SettableClock(iso);
  seedTokens(repo);
  const svc = await startService({ repo, clock, mode });
  let k = 0;
  const call = async (method, path, body = null, { token = WRITE, version = null } = {}) => {
    k += 1;
    const headers = {};
    if (method !== 'GET') headers['Idempotency-Key'] = `rout-${k}`;
    if (version != null) headers['If-Match'] = String(version);
    return svc.request(method, path, { body, token, headers });
  };
  const tick = async (token = WRITE) => {
    const res = await call('POST', '/v1/leaders/mara/routines/tick', {}, { token });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body;
  };
  const firedObjectives = (rid = 'morning-check') =>
    repo.listObjectives('mara').filter((o) => o.routine_id === rid);
  const create = (body = routineBody()) => call('POST', '/v1/leaders/mara/routines', body);
  return { svc, repo, clock, call, tick, firedObjectives, create };
}

test('1 create/list/pause/resume roundtrip via client and CLI, leader-scoped', async () => {
  const { svc, repo, clock, call, create } = await routineService();
  try {
    const client = new QuestClient(svc.baseUrl, { token: WRITE });
    const created = await client.createRoutine('mara', routineBody());
    assert.equal(created.id, 'morning-check');
    assert.equal(created.leader, 'mara');
    assert.equal(created.schedule, 'daily 06:00');
    assert.equal(created.timezone, TZ);
    assert.match(created.instructions, /morning check/);
    assert.equal(created.enabled, true);
    assert.equal(created.extra.enabled_at, '2026-01-15T05:00:00-08:00');
    const listed = await client.listRoutines('mara');
    assert.deepEqual(listed.items.map((r) => r.id), ['morning-check']);

    // Leader scoping: jin sees none of mara's routines and a
    // cross-leader pause is a 404, never mara's record.
    const jin = new QuestClient(svc.baseUrl, { token: JINWRITE });
    assert.deepEqual((await jin.listRoutines('jin')).items, []);
    await assert.rejects(
      jin.pauseRoutine('jin', 'morning-check', null, null, created.version),
      (e) => e instanceof QuestApiError && e.status === 404,
    );

    const paused = await client.pauseRoutine('mara', 'morning-check', null, null, created.version);
    assert.equal(paused.enabled, false);
    assert.equal((await client.listRoutines('mara')).items[0].enabled, false);
    // Idempotent pause: no second write, version unchanged.
    const pausedAgain = await client.pauseRoutine('mara', 'morning-check', null, null, paused.version);
    assert.equal(pausedAgain.version, paused.version);
    assert.equal(pausedAgain.enabled, false);

    const resumed = await client.resumeRoutine('mara', 'morning-check', null, null, paused.version);
    assert.equal(resumed.enabled, true);
    // A '<leader>/'-prefixed id names the same routine (Python
    // normalize_routine_id), including through the If-Match check.
    const pausedPrefixed = await client.pauseRoutine('mara', 'mara/morning-check', null, null, resumed.version);
    assert.equal(pausedPrefixed.enabled, false);
    assert.equal(repo.getRoutine('mara', 'morning-check').enabled, false);

    // CLI round-trip (ported test_cli_create_list_pause): create,
    // list, pause through the spawned Node quest bin.
    const cli = (args) => runCli('bin/quest.mjs',
      ['--base-url', svc.baseUrl, '--token', WRITE, '--json', ...args]);
    const cliCreated = await cli(['routines', 'create', '--leader', 'mara', '--id', 'cli-check',
      '--title', 'CLI check', '--schedule', 'daily 07:30', '--timezone', TZ,
      '--instructions', 'Run the CLI check.']);
    assert.equal(cliCreated.status, 0, cliCreated.stdout + cliCreated.stderr);
    assert.equal(JSON.parse(cliCreated.stdout).id, 'cli-check');
    const cliListed = await cli(['routines', 'list', '--leader', 'mara']);
    assert.equal(cliListed.status, 0, cliListed.stdout + cliListed.stderr);
    assert.deepEqual(JSON.parse(cliListed.stdout).items.map((r) => r.id),
      ['cli-check', 'morning-check']);
    const cliPaused = await cli(['routines', 'pause', '--leader', 'mara', '--id', 'cli-check', '--if-match', '1']);
    assert.equal(cliPaused.status, 0, cliPaused.stdout + cliPaused.stderr);
    assert.equal(JSON.parse(cliPaused.stdout).enabled, false);
    void clock; void call; void create;
  } finally {
    await svc.close();
  }
});

test('2 refusals: bad schedule/timezone/instructions, scheduler conflict, duplicate, goal/quest rules persist nothing', async () => {
  const { svc, repo, create } = await routineService();
  try {
    const badSchedule = await create(routineBody({ schedule: 'whenever' }));
    assert.equal(badSchedule.status, 422, JSON.stringify(badSchedule.body));
    assert.equal(badSchedule.body.code, 'validation_failed');
    assert.equal(badSchedule.body.field, 'schedule');

    const badTz = await create(routineBody({ timezone: 'Nowhere/Special' }));
    assert.equal(badTz.status, 422, JSON.stringify(badTz.body));
    assert.equal(badTz.body.field, 'timezone');

    const badInstructions = await create(routineBody({ instructions: '   ' }));
    assert.equal(badInstructions.status, 422, JSON.stringify(badInstructions.body));
    assert.equal(badInstructions.body.field, 'instructions');

    // Never both schedulers for one routine.
    const conflict = await create(routineBody({ hosted_scheduler: true }));
    assert.equal(conflict.status, 422, JSON.stringify(conflict.body));
    assert.equal(conflict.body.code, 'scheduler_conflict');
    assert.equal(conflict.body.field, 'hosted_scheduler');

    const badQuest = await create(routineBody({ goal_id: 'mara/G1', quest: 'mara/G1/Q1' }));
    assert.equal(badQuest.status, 422, JSON.stringify(badQuest.body));
    assert.equal(badQuest.body.code, 'invalid_quest');
    assert.equal(badQuest.body.field, 'quest');

    const noneNoReason = await create(routineBody({ goal_id: 'none', quest: 'misc' }));
    assert.equal(noneNoReason.status, 422, JSON.stringify(noneNoReason.body));
    assert.equal(noneNoReason.body.field, 'no_goal_reason');

    // None of the refused creates persisted anything.
    assert.deepEqual(repo.listRoutines('mara'), []);
    assert.equal(repo.listEvents(0).filter((e) => e.type.startsWith('routine.')).length, 0);

    // Direct-handler check the HTTP schema would pre-empt: enabled
    // must be a boolean (field `enabled`).
    const handlers = createRoutineHandlers(repo, new SettableClock('2026-01-15T05:00:00-08:00'));
    assert.throws(
      () => handlers.createRoutine({
        params: { l: 'mara' }, body: routineBody({ enabled: 'yes' }), token: { session: SESSION },
      }),
      (e) => e.status === 422 && e.field === 'enabled',
    );
    assert.deepEqual(repo.listRoutines('mara'), []);

    const ok = await create(routineBody());
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    const dup = await create(routineBody());
    assert.equal(dup.status, 409, JSON.stringify(dup.body));
    assert.equal(dup.body.code, 'payload_conflict');
    assert.equal(dup.body.field, 'id');
    assert.deepEqual(repo.listRoutines('mara').map((r) => r.id), ['morning-check']);

    // A routine aimed at a real active goal/quest of this leader
    // stores that aim; the firing then lands under it (test 3 uses
    // the misc form).
    repo.upsertGoal({ id: 'mara/G1', leader: 'mara', title: 'Goal one', state: 'active' });
    repo.upsertQuest({ id: 'mara/G1/Q1', leader: 'mara', goal_id: 'mara/G1', title: 'Quest one', state: 'active' });
    const aimed = await create(routineBody({
      id: 'aimed-check', goal_id: 'mara/G1', quest: 'mara/G1/Q1',
    }));
    assert.equal(aimed.status, 201, JSON.stringify(aimed.body));
    assert.equal(aimed.body.quest, 'mara/G1/Q1');
  } finally {
    await svc.close();
  }
});

test('3 due tick: nothing before 06:00, exactly one ordinary objective at 06:00, retry fires none', async () => {
  const { svc, repo, clock, tick, firedObjectives, create } = await routineService();
  try {
    const created = await create(routineBody());
    assert.equal(created.status, 201, JSON.stringify(created.body));

    clock.set('2026-01-15T05:59:00-08:00');
    const early = await tick();
    assert.deepEqual(early.fired, []);
    assert.deepEqual(early.skipped.map((s) => [s.routine_id, s.reason]), [['morning-check', 'not_due']]);
    assert.match(early.now, /^2026-01-15T05:59:00-08:00$/);

    clock.set('2026-01-15T06:00:00-08:00');
    const body = await tick();
    assert.equal(body.fired.length, 1, JSON.stringify(body));
    const fired = body.fired[0];
    // 06:00 PST == 14:00 UTC; the firing is keyed by that instant.
    assert.equal(fired.routine_firing_id, 'mara/morning-check@2026-01-15T14:00:00+00:00');
    assert.equal(fired.due_at, '2026-01-15T14:00:00+00:00');
    assert.equal(fired.objective_id, 'mara/routine-morning-check-20260115T140000Z');
    assert.equal(fired.kind, 'scheduled');

    const objectives = firedObjectives();
    assert.equal(objectives.length, 1);
    const obj = objectives[0];
    // An ordinary objective: form=routine, wake, routine pointers.
    assert.equal(obj.id, fired.objective_id);
    assert.equal(obj.form, 'routine');
    assert.equal(obj.wake, true);
    assert.equal(obj.routine_id, 'morning-check');
    assert.equal(obj.routine_firing_id, fired.routine_firing_id);
    assert.equal(obj.status, 'active');
    assert.equal(obj.session, SESSION);
    assert.equal(obj.done_tier, 'verified');

    // Exactly one wake event and one instruction evidence row.
    const wakes = repo.listEvents(0).filter((e) => e.type === 'routine.fired' && e.entity_id === obj.id);
    assert.equal(wakes.length, 1, JSON.stringify(wakes));
    assert.deepEqual(wakes[0].body, {
      routine_id: 'morning-check', routine_firing_id: fired.routine_firing_id,
      due_at: '2026-01-15T14:00:00+00:00', kind: 'scheduled',
    });
    const evidence = repo.listObjectiveEvents(obj.id, 'evidence');
    assert.equal(evidence.length, 1);
    assert.equal(evidence[0].body,
      'routine instructions: Run the morning check and report what changed.');

    // Exactly one firing ledger record, and the routine is stamped.
    const firings = repo.listRoutineFirings('mara', 'morning-check');
    assert.equal(firings.length, 1);
    assert.equal(firings[0].key, fired.routine_firing_id);
    assert.equal(firings[0].objective_id, obj.id);
    assert.equal(firings[0].kind, 'scheduled');
    assert.equal(firings[0].due_at, '2026-01-15T14:00:00+00:00');
    const routine = repo.getRoutine('mara', 'morning-check');
    assert.equal(routine.last_objective_id, obj.id);
    assert.equal(routine.last_fired_at, '2026-01-15T06:00:00-08:00');
    assert.equal(routine.extra.last_scheduled_fired_at, routine.last_fired_at);
    assert.equal(routine.version, created.body.version + 1);

    // Retry at the same instant: already_fired, no second objective.
    const retry = await tick();
    assert.deepEqual(retry.fired, []);
    assert.deepEqual(retry.skipped.map((s) => s.reason), ['already_fired']);
    assert.equal(firedObjectives().length, 1);
    assert.equal(repo.listRoutineFirings('mara', 'morning-check').length, 1);
  } finally {
    await svc.close();
  }
});

test('4 manual fire is separate from the scheduled slot; hosted routines are never tick-fired', async () => {
  const { svc, repo, clock, call, tick, firedObjectives, create } = await routineService();
  try {
    assert.equal((await create(routineBody())).status, 201);

    const manual = await call('POST', '/v1/leaders/mara/routines/morning-check/fire', {});
    assert.equal(manual.status, 201, JSON.stringify(manual.body));
    assert.match(manual.body.routine_firing_id, /manual-1$/);
    assert.equal(manual.body.id, 'mara/routine-morning-check-manual-1');
    assert.equal(manual.body.wake, true);
    assert.equal(manual.body.form, 'routine');
    assert.equal(manual.body.session, SESSION);

    const manual2 = await call('POST', '/v1/leaders/mara/routines/morning-check/fire', {});
    assert.equal(manual2.status, 201, JSON.stringify(manual2.body));
    assert.match(manual2.body.routine_firing_id, /manual-2$/);

    // Manual fires do not consume the 06:00 scheduled slot.
    clock.set('2026-01-15T06:00:00-08:00');
    const body = await tick();
    assert.equal(body.fired.length, 1, JSON.stringify(body));
    assert.notEqual(body.fired[0].objective_id, manual.body.id);
    assert.equal(firedObjectives().length, 3);
    assert.deepEqual(tick0(await tick()), []);

    // A hosted-scheduler routine is owned elsewhere: enabling it
    // locally is refused on resume, ticks skip it every time, and
    // only an explicit manual fire creates its manual objective.
    const hosted = await create(routineBody({
      id: 'hosted-check', enabled: false, hosted_scheduler: true,
    }));
    assert.equal(hosted.status, 201, JSON.stringify(hosted.body));
    assert.equal(hosted.body.enabled, false);
    const resumeHosted = await call('POST', '/v1/leaders/mara/routines/hosted-check/resume', {},
      { version: hosted.body.version });
    assert.equal(resumeHosted.status, 422, JSON.stringify(resumeHosted.body));
    assert.equal(resumeHosted.body.code, 'scheduler_conflict');

    clock.set('2026-01-16T06:00:00-08:00');
    const nextDay = await tick();
    // morning-check fires its Jan 16 occurrence; hosted-check does not.
    assert.deepEqual(nextDay.fired.map((f) => f.routine_id), ['morning-check']);
    assert.equal(
      nextDay.skipped.find((s) => s.routine_id === 'hosted-check')?.reason,
      'hosted_scheduler',
    );
    assert.deepEqual(firedObjectives('hosted-check'), []);

    const hostedManual = await call('POST', '/v1/leaders/mara/routines/hosted-check/fire', {});
    assert.equal(hostedManual.status, 201, JSON.stringify(hostedManual.body));
    assert.match(hostedManual.body.routine_firing_id, /manual-1$/);
    assert.equal(firedObjectives('hosted-check').length, 1);
    assert.equal(repo.listRoutineFirings('mara', 'hosted-check').length, 1);
    function tick0(b) { return b.fired; }
  } finally {
    await svc.close();
  }
});

test('5 timezone boundaries, DST shift, missed-tick catch-up, before-creation and paused-missed occurrences', async () => {
  // (a) Pacific DST + long-missed ticks: created Jan 15 05:00 PST,
  // first tick Jan 18 07:00 fires only the Jan 18 occurrence; a
  // July tick fires the July 06:00 PDT occurrence (13:00 UTC).
  {
    const { svc, clock, tick, firedObjectives, create } = await routineService();
    try {
      assert.equal((await create(routineBody())).status, 201);
      clock.set('2026-01-18T07:00:00-08:00');
      const missed = await tick();
      assert.equal(missed.fired.length, 1, JSON.stringify(missed));
      assert.equal(missed.fired[0].due_at, '2026-01-18T14:00:00+00:00');
      assert.equal(firedObjectives().length, 1);

      clock.set('2026-07-15T06:00:00-07:00');
      const july = await tick();
      assert.equal(july.fired.length, 1, JSON.stringify(july));
      assert.equal(july.fired[0].due_at, '2026-07-15T13:00:00+00:00');
      assert.equal(july.fired[0].objective_id, 'mara/routine-morning-check-20260715T130000Z');
      // Months of missed occurrences collapse to the latest one.
      assert.equal(firedObjectives().length, 2);
    } finally { await svc.close(); }
  }

  // (b) A non-Pacific zone: 06:00 Asia/Tokyo is 21:00 UTC the day
  // before; one minute early does not fire.
  {
    const { svc, clock, tick, firedObjectives, create } = await routineService();
    try {
      const made = await create(routineBody({ timezone: 'Asia/Tokyo' }));
      assert.equal(made.status, 201, JSON.stringify(made.body));
      clock.set('2026-01-15T20:59:00+00:00'); // 05:59 JST Jan 16
      assert.deepEqual((await tick()).fired, []);
      clock.set('2026-01-15T21:00:00+00:00'); // 06:00 JST Jan 16
      const body = await tick();
      assert.equal(body.fired.length, 1, JSON.stringify(body));
      assert.equal(body.fired[0].due_at, '2026-01-15T21:00:00+00:00');
      assert.equal(body.fired[0].routine_firing_id,
        'mara/morning-check@2026-01-15T21:00:00+00:00');
      assert.equal(firedObjectives().length, 1);
    } finally { await svc.close(); }
  }

  // (c) No occurrence before creation; a paused occurrence stays
  // skipped after resume; the next day fires distinctly.
  {
    const { svc, repo, clock, call, tick, firedObjectives, create } = await routineService({
      iso: '2026-01-15T07:00:00-08:00',
    });
    try {
      assert.equal((await create(routineBody())).status, 201);
      assert.deepEqual((await tick()).fired, []); // today's 06:00 predates creation
      clock.set('2026-01-16T06:00:00-08:00');
      const first = await tick();
      assert.equal(first.fired.length, 1, JSON.stringify(first));
      const oid1 = first.fired[0].objective_id;

      const routine = repo.getRoutine('mara', 'morning-check');
      const paused = await call('POST', '/v1/leaders/mara/routines/morning-check/pause', {},
        { version: routine.version });
      assert.equal(paused.status, 200, JSON.stringify(paused.body));
      clock.set('2026-01-17T06:00:00-08:00');
      const whilePaused = await tick();
      assert.deepEqual(whilePaused.fired, []);
      assert.equal(whilePaused.skipped.find((s) => s.routine_id === 'morning-check')?.reason, 'paused');
      assert.equal(firedObjectives().length, 1);

      clock.set('2026-01-17T07:00:00-08:00');
      const resumed = await call('POST', '/v1/leaders/mara/routines/morning-check/resume', {},
        { version: paused.body.version });
      assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
      // Resume does not catch up the occurrence missed while paused.
      const afterResume = await tick();
      assert.deepEqual(afterResume.fired, []);
      assert.equal(afterResume.skipped.find((s) => s.routine_id === 'morning-check')?.reason, 'not_due');

      clock.set('2026-01-18T06:00:00-08:00');
      const next = await tick();
      assert.equal(next.fired.length, 1, JSON.stringify(next));
      assert.notEqual(next.fired[0].objective_id, oid1);
      assert.equal(next.fired[0].due_at, '2026-01-18T14:00:00+00:00');
      assert.equal(firedObjectives().length, 2);
    } finally { await svc.close(); }
  }

  // (d) Spring-forward gap: daily 02:30 does not exist on
  // 2026-03-08 in America/Los_Angeles (02:00 PST jumps to 03:00
  // PDT). Python latest_due compares candidate and local in the
  // same zone (wall time, tzinfo ignored), so at 10:00Z (03:00
  // PDT) it selects March 8 02:30 fold=0 — 10:30Z — not March 7.
  // Comparing the converted UTC candidate to now would miss today.
  {
    const { svc, clock, tick, firedObjectives, create } = await routineService({
      iso: '2026-03-07T05:00:00-08:00',
    });
    try {
      const made = await create(routineBody({ schedule: 'daily 02:30' }));
      assert.equal(made.status, 201, JSON.stringify(made.body));
      clock.set('2026-03-08T10:00:00+00:00'); // 03:00 PDT, after the gap
      const body = await tick();
      assert.equal(body.fired.length, 1, JSON.stringify(body));
      assert.equal(body.fired[0].due_at, '2026-03-08T10:30:00+00:00');
      assert.equal(body.fired[0].routine_firing_id,
        'mara/morning-check@2026-03-08T10:30:00+00:00');
      assert.equal(body.fired[0].objective_id,
        'mara/routine-morning-check-20260308T103000Z');
      assert.equal(firedObjectives().length, 1);
      assert.deepEqual((await tick()).fired, []);
      assert.equal(firedObjectives().length, 1);
    } finally { await svc.close(); }
  }
});

test('6 weekly and cron schedule forms fire only on their local weekdays', async () => {
  // Direct parser contract (mirrors parse_schedule in routines.py).
  assert.deepEqual(
    (() => { const s = parseSchedule('06:00'); return { ...s, weekdays: s.weekdays && [...s.weekdays] }; })(),
    { kind: 'daily', hour: 6, minute: 0, weekdays: null, canonical: 'daily 06:00' },
  );
  assert.equal(parseSchedule('weekly Monday 06:00').canonical, 'weekly mon 06:00');
  assert.equal(parseSchedule('0 6 * * *').canonical, '0 6 * * *');
  assert.throws(() => parseSchedule('weekly funday 06:00'), /invalid weekday/);
  assert.throws(() => parseSchedule('24:00'), /hour\/minute out of range/);
  assert.throws(() => parseSchedule('0 6 1 * *'), /day-of-month and month must be \*/);
  assert.throws(() => parseSchedule('0 6 * * 7'), /invalid cron day-of-week/);
  assert.throws(() => parseSchedule('whenever'), /unsupported schedule/);

  const { svc, clock, tick, firedObjectives, create } = await routineService();
  try {
    // 2026-01-15 is a Thursday. Weekly-Monday and cron Mon/Thu forms.
    const weekly = await create(routineBody({ id: 'weekly-check', schedule: 'weekly mon 06:00' }));
    assert.equal(weekly.status, 201, JSON.stringify(weekly.body));
    assert.equal(weekly.body.schedule, 'weekly mon 06:00');
    const cron = await create(routineBody({ id: 'cron-check', schedule: '0 6 * * 1,4' }));
    assert.equal(cron.status, 201, JSON.stringify(cron.body));
    assert.equal(cron.body.schedule, '0 6 * * 1,4');
    const cronDaily = await create(routineBody({ id: 'cron-daily', schedule: '0 6 * * *' }));
    assert.equal(cronDaily.status, 201, JSON.stringify(cronDaily.body));

    clock.set('2026-01-15T06:00:00-08:00'); // Thursday
    const thu = await tick();
    assert.deepEqual(thu.fired.map((f) => f.routine_id).sort(), ['cron-check', 'cron-daily']);
    assert.deepEqual(firedObjectives('weekly-check'), []);

    clock.set('2026-01-16T06:00:00-08:00'); // Friday: cron Mon/Thu does not fire
    const fri = await tick();
    assert.deepEqual(fri.fired.map((f) => f.routine_id), ['cron-daily']);
    assert.equal(fri.skipped.find((s) => s.routine_id === 'cron-check')?.reason, 'already_fired');
    assert.equal(fri.skipped.find((s) => s.routine_id === 'weekly-check')?.reason, 'not_due');

    clock.set('2026-01-19T06:00:00-08:00'); // Monday
    const mon = await tick();
    assert.deepEqual(mon.fired.map((f) => f.routine_id).sort(),
      ['cron-check', 'cron-daily', 'weekly-check']);
    assert.equal(mon.fired.find((f) => f.routine_id === 'weekly-check').due_at,
      '2026-01-19T14:00:00+00:00');
    assert.equal(firedObjectives('weekly-check').length, 1);
    assert.equal(firedObjectives('cron-check').length, 2);
  } finally {
    await svc.close();
  }
});

test('7 restart on persisted SQLite state repeats no firing: one objective, one firing record, one wake', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'quest-routine-'));
  const dbPath = join(dir, 'quest.db');
  try {
    const clock = new SettableClock('2026-01-15T05:00:00-08:00');
    let repo = new SqliteRepository(dbPath);
    seedTokens(repo);
    let svc = await startService({ repo, clock, mode: 'serve' });
    let k = 0;
    const call = async (method, path, body = null, version = null) => {
      k += 1;
      const headers = {};
      if (method !== 'GET') headers['Idempotency-Key'] = `restart-${k}`;
      if (version != null) headers['If-Match'] = String(version);
      return svc.request(method, path, { body, token: WRITE, headers });
    };
    const tick = async () => {
      const res = await call('POST', '/v1/leaders/mara/routines/tick', {});
      assert.equal(res.status, 200, JSON.stringify(res.body));
      return res.body;
    };

    assert.equal((await call('POST', '/v1/leaders/mara/routines', routineBody())).status, 201);
    clock.set('2026-01-15T05:59:00-08:00');
    assert.deepEqual((await tick()).fired, []);
    clock.set('2026-01-15T06:00:00-08:00');
    const firedBody = await tick();
    assert.equal(firedBody.fired.length, 1, JSON.stringify(firedBody));
    const oid = firedBody.fired[0].objective_id;
    assert.equal(firedBody.fired[0].routine_firing_id,
      'mara/morning-check@2026-01-15T14:00:00+00:00');
    assert.deepEqual((await tick()).fired, []);

    // Restart the service on the same persisted store and repeat
    // the same firing instant: still exactly one of everything.
    await svc.close();
    repo.close();
    repo = new SqliteRepository(dbPath);
    svc = await startService({ repo, clock, mode: 'serve' });
    assert.deepEqual((await tick()).fired, []);
    const objectives = repo.listObjectives('mara').filter((o) => o.routine_id === 'morning-check');
    assert.deepEqual(objectives.map((o) => o.id), [oid]);
    assert.equal(objectives[0].form, 'routine');
    assert.equal(objectives[0].wake, true);
    const firings = repo.listRoutineFirings('mara', 'morning-check');
    assert.equal(firings.length, 1);
    assert.equal(firings[0].key, 'mara/morning-check@2026-01-15T14:00:00+00:00');
    assert.equal(firings[0].objective_id, oid);
    assert.equal(firings[0].kind, 'scheduled');
    const wakes = repo.listEvents(0).filter((e) => e.type === 'routine.fired' && e.entity_id === oid);
    assert.equal(wakes.length, 1);

    // Pause suppresses the next day; after resume the following
    // day fires a distinct occurrence on the same store.
    const routine = repo.getRoutine('mara', 'morning-check');
    const paused = await call('POST', '/v1/leaders/mara/routines/morning-check/pause', {}, routine.version);
    assert.equal(paused.status, 200, JSON.stringify(paused.body));
    clock.set('2026-01-16T06:00:00-08:00');
    assert.deepEqual((await tick()).fired, []);
    const resumed = await call('POST', '/v1/leaders/mara/routines/morning-check/resume', {}, paused.body.version);
    assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
    clock.set('2026-01-17T06:00:00-08:00');
    const next = await tick();
    assert.equal(next.fired.length, 1, JSON.stringify(next));
    assert.notEqual(next.fired[0].objective_id, oid);
    assert.equal(next.fired[0].due_at, '2026-01-17T14:00:00+00:00');
    assert.deepEqual((await tick()).fired, []);
    assert.equal(repo.listObjectives('mara').filter((o) => o.routine_id === 'morning-check').length, 2);
    assert.equal(repo.listRoutineFirings('mara', 'morning-check').length, 2);

    await svc.close();
    repo.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function spawnServe(dbPath, extraArgs) {
  const bin = resolve(RUNTIME_ROOT, 'bin/quest-service.mjs');
  const proc = spawn(process.execPath,
    [bin, 'serve', '--db', dbPath, '--port', '0', ...extraArgs],
    { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  const listening = new Promise((resolveListen, reject) => {
    const timer = setTimeout(() => reject(new Error(`serve did not listen: ${stderr}`)), 10000);
    proc.stderr.on('data', (d) => {
      stderr += d;
      const m = /http:\/\/127\.0\.0\.1:(\d+)/.exec(stderr);
      if (m) { clearTimeout(timer); resolveListen(`http://127.0.0.1:${m[1]}`); }
    });
    proc.on('exit', (code) => { clearTimeout(timer); reject(new Error(`serve exited ${code}: ${stderr}`)); });
  });
  const baseUrl = await listening;
  return {
    proc,
    baseUrl,
    async stop() {
      proc.kill('SIGTERM');
      await new Promise((r) => proc.on('close', r));
    },
  };
}

function seedDueRoutine(dbPath) {
  const repo = new SqliteRepository(dbPath);
  seedTokens(repo);
  const nowIso = new FixedClock(new Date().toISOString()).nowIso();
  const hhmm = nowIso.slice(11, 16);
  const pastIso = new FixedClock(new Date(Date.now() - 2 * 86400000).toISOString()).nowIso();
  repo.upsertRoutine({
    id: 'morning-check', leader: 'mara', title: 'Morning check', label: null,
    schedule: `daily ${hhmm}`, timezone: TZ,
    instructions: 'Run the morning check and report what changed.',
    enabled: true, hosted_scheduler: false, goal_id: null, quest: 'misc',
    no_goal_reason: null, action_class: null, done_tier: 'verified',
    done_check: 'the check run is verified by a stored result',
    owner: 'leader:mara', created_at: pastIso, last_fired_at: null,
    last_objective_id: null, version: 1, extra: { enabled_at: pastIso },
  });
  repo.close();
}

async function objectivesViaHttp(baseUrl) {
  const res = await fetch(`${baseUrl}/v1/leaders/mara/objectives`, {
    headers: { Authorization: `Bearer ${WRITE}` },
  });
  assert.equal(res.status, 200);
  return res.json();
}

test('8 tick interval hook: disabled creates none (endpoint still works); enabled fires exactly once', async () => {
  // In-process hook contract: interval 0 is disabled (null ticker);
  // a positive interval ticks immediately and then on its interval.
  {
    const repo = new MemoryRepository();
    seedTokens(repo);
    const clock = new SettableClock('2026-01-15T06:00:00-08:00');
    const handlers = createRoutineHandlers(repo, clock);
    repo.upsertRoutine({
      id: 'morning-check', leader: 'mara', title: 'Morning check', label: null,
      schedule: 'daily 06:00', timezone: TZ, instructions: 'Run the morning check.',
      enabled: true, hosted_scheduler: false, goal_id: null, quest: 'misc',
      no_goal_reason: null, action_class: null, done_tier: null, done_check: null,
      owner: 'leader:mara', created_at: '2026-01-15T05:00:00-08:00',
      last_fired_at: null, last_objective_id: null, version: 1,
      extra: { enabled_at: '2026-01-15T05:00:00-08:00' },
    });
    assert.equal(startRoutineTicker(handlers, 0), null);
    assert.equal(repo.listObjectives('mara').length, 0);
    const ticker = startRoutineTicker(handlers, 0.05);
    try {
      assert.ok(ticker, 'positive interval starts a ticker');
      const deadline = Date.now() + 5000;
      while (repo.listObjectives('mara').length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(repo.listObjectives('mara').length, 1);
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(repo.listObjectives('mara').length, 1);
      assert.equal(repo.listRoutineFirings('mara', 'morning-check').length, 1);
    } finally {
      ticker.stop();
    }
  }

  // Spawned serve bins: without --routine-tick-interval nothing
  // fires on its own (and no hosted/Tack scheduler is consulted —
  // the runtime has no such connection); with a positive interval
  // the seeded due routine fires exactly once.
  const dir = mkdtempSync(join(tmpdir(), 'quest-routine-tick-'));
  try {
    // A nonnumeric --routine-tick-interval is a usage error (exit
    // 2, as Python argparse type=float), never a silently disabled
    // ticker on a serving process — and it fails before serving.
    {
      const badDb = join(dir, 'bad-interval.db');
      const badBin = resolve(RUNTIME_ROOT, 'bin/quest-service.mjs');
      const badProc = spawn(process.execPath,
        [badBin, 'serve', '--db', badDb, '--port', '0', '--routine-tick-interval', 'nope'],
        { stdio: ['ignore', 'pipe', 'pipe'] });
      let badStderr = '';
      badProc.stderr.on('data', (d) => { badStderr += d; });
      try {
        const code = await new Promise((resolveExit, reject) => {
          const timer = setTimeout(() => {
            badProc.kill('SIGKILL');
            reject(new Error(`invalid tick interval did not exit: ${badStderr}`));
          }, 5000);
          badProc.on('exit', (c) => { clearTimeout(timer); resolveExit(c); });
        });
        assert.equal(code, 2, badStderr);
        assert.match(badStderr, /--routine-tick-interval/);
        assert.match(badStderr, /invalid float value/);
        assert.doesNotMatch(badStderr, /listening/);
        assert.equal(existsSync(badDb), false);
      } finally {
        if (badProc.exitCode === null) badProc.kill('SIGKILL');
      }
    }

    const disabledDb = join(dir, 'disabled.db');
    seedDueRoutine(disabledDb);
    const off = await spawnServe(disabledDb, []);
    try {
      await new Promise((r) => setTimeout(r, 800));
      const listed = await objectivesViaHttp(off.baseUrl);
      assert.deepEqual(listed.items.filter((o) => o.routine_id === 'morning-check'), []);
    } finally { await off.stop(); }
    const offRepo = new SqliteRepository(disabledDb);
    assert.equal(offRepo.listRoutineFirings().length, 0);
    assert.equal(offRepo.listObjectives('mara').length, 0);
    offRepo.close();

    const enabledDb = join(dir, 'enabled.db');
    seedDueRoutine(enabledDb);
    const on = await spawnServe(enabledDb, ['--routine-tick-interval', '0.2']);
    try {
      const deadline = Date.now() + 10000;
      let items = [];
      while (Date.now() < deadline) {
        items = (await objectivesViaHttp(on.baseUrl)).items
          .filter((o) => o.routine_id === 'morning-check');
        if (items.length >= 1) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.equal(items.length, 1, 'enabled interval fired the due routine');
      assert.equal(items[0].form, 'routine');
      assert.equal(items[0].wake, true);
      await new Promise((r) => setTimeout(r, 500));
      const after = await objectivesViaHttp(on.baseUrl);
      assert.equal(after.items.filter((o) => o.routine_id === 'morning-check').length, 1);
    } finally { await on.stop(); }
    const onRepo = new SqliteRepository(enabledDb);
    assert.equal(onRepo.listObjectives('mara').filter((o) => o.routine_id === 'morning-check').length, 1);
    assert.equal(onRepo.listRoutineFirings('mara', 'morning-check').length, 1);
    onRepo.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

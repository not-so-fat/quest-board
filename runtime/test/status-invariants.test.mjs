// NOT-1768: objective status invariants derived on every read from
// one shared table (runtime/src/status-invariants.mjs). Fixtures are
// the four cases of 2026-12-29 PT with the clock frozen on that date
// (America/Los_Angeles): a superseded owner ask, a due owner wait
// nobody turned into a review, a legacy owner wait with no ask, and
// dependents of a canceled prerequisite.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FixedClock } from '../src/clock.mjs';
import { MemoryRepository } from '../src/repository.mjs';
import { serveGetWork, serveGetAsks, serveGetBoard } from '../src/work.mjs';
import { journalModel } from '../src/board-journal.mjs';

const LEADER = 'personal';
const MAIN = 'claude:main-1';
const SIDE = 'claude:side-1';
const NOW = '2026-12-29T12:00:00-08:00';
const clock = new FixedClock(NOW);

const F1 = 'personal/2026-12-29-mac2021-runner-pin-upgrade';
const F2 = 'personal/2026-12-23-muse-isolated-dns-retry';
const F3 = 'personal/2026-12-27-kite-account-usage-leak-complete-exposure-and-nonpersistent-usage-assess';
const DEP = 'personal/2026-12-21-deploy-box-v300';
const DEP1 = 'personal/2026-12-21-fleet-done-check-refuses';
const DEP2 = 'personal/2026-12-21-fleet-command-guards';
const DEP3 = 'personal/2026-12-21-fleet-cost-per-objective';
const QUEST = 'personal/G1/Q1';

function objective(oid, over = {}) {
  return {
    id: oid, leader: LEADER, title: oid, label: null,
    owner: `leader:${LEADER}`, session: MAIN, raised_in: MAIN,
    status: 'active', waiting_on: 'none', check_by: null,
    goal_id: null, quest: 'misc', no_goal_reason: 'fixture no goal',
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

function baseRepo() {
  const repo = new MemoryRepository();
  repo.putSignal({
    kind: 'session', key: MAIN, leader: LEADER,
    body: { state: 'live', main: true }, observed_at: NOW, version: 1, extra: {},
  });
  repo.putSignal({
    kind: 'session', key: SIDE, leader: LEADER,
    body: { state: 'live' }, observed_at: NOW, version: 1, extra: {},
  });
  return repo;
}

const asMain = { scopes: ['read:personal'], session: MAIN };
const asSide = { scopes: ['read:personal'], session: SIDE };

function work(repo, token = asMain, label = undefined, clk = clock) {
  const [status, body] = serveGetWork(repo, clk, LEADER, token, label);
  assert.equal(status, 200);
  return body;
}
function asks(repo, token = asMain, label = undefined) {
  const [status, body] = serveGetAsks(repo, clock, LEADER, token, label);
  assert.equal(status, 200);
  return body;
}
function boardObjectives(repo) {
  const [status, body] = serveGetBoard(repo, clock, LEADER, undefined);
  assert.equal(status, 200);
  const byId = new Map();
  for (const g of body.goals) for (const o of g.objectives || []) byId.set(o.id, o);
  return { body, byId };
}
const reviewsFor = (w, oid) => (w.status_reviews || []).filter((r) => r.objective_ids.includes(oid));

function seedF1(repo) {
  repo.upsertObjective(objective(F1, {
    title: 'Mac2021 runner pin upgrade',
    waiting_on: 'owner', check_by: '2026-12-30',
    ask: 'Approve the runner pin upgrade?', asked_at: '2026-12-28T12:00:00-08:00',
  }));
  repo.upsertAttempt({
    id: `${F1}/A1`, objective_id: F1, leader: LEADER, kind: 'manual',
    state: 'complete', run: 'run-f1', version: 1,
    created_at: '2026-12-28T13:00:00-08:00', updated_at: '2026-12-29T09:00:00-08:00', extra: {},
  });
}
function storeF1Result(repo) {
  repo.putResult({
    run: 'run-f1', leader: LEADER,
    result: { schema: 'agent-result/1', run: 'run-f1', status: 'complete', summary: 'pin upgraded' },
    received_at: '2026-12-29T09:00:00-08:00', extra: {},
  });
}

test('fixture 1: a stored run result supersedes the pinned owner ask; asking again clears it', () => {
  const repo = baseRepo();
  seedF1(repo);
  // Before the result is stored: ask is live, no review.
  assert.deepEqual(asks(repo).asks.map((a) => a.objective_id), [F1]);
  assert.deepEqual(reviewsFor(work(repo), F1), []);
  assert.deepEqual(boardObjectives(repo).byId.get(F1).status_reviews ?? [], []);

  storeF1Result(repo);
  const w = work(repo);
  const rev = reviewsFor(w, F1);
  assert.equal(rev.length, 1);
  assert.equal(rev[0].code, 'ask_superseded');
  assert.equal(rev[0].group, F1);
  assert.deepEqual(rev[0].objective_ids, [F1]);
  assert.ok(rev[0].summary && rev[0].fix);
  // Not an owner request on asks or board (snapshot codes + journal).
  assert.deepEqual(asks(repo).asks.map((a) => a.objective_id), []);
  const { body, byId } = boardObjectives(repo);
  assert.deepEqual(byId.get(F1).status_reviews, ['ask_superseded']);
  const model = journalModel(body);
  const task = model.quests.flatMap((q) => q.tasks)
    .concat(model.misc.tasks).find((t) => t.id === F1);
  assert.equal(task.ask, '');

  // Asking again with a later timestamp restores the owner request.
  repo.upsertObjective({
    ...repo.getObjective(F1),
    ask: 'Approve again?', asked_at: '2026-12-29T15:00:00-08:00',
  });
  assert.deepEqual(reviewsFor(work(repo), F1), []);
  assert.deepEqual(asks(repo).asks.map((a) => a.objective_id), [F1]);
  assert.deepEqual(boardObjectives(repo).byId.get(F1).status_reviews ?? [], []);
});

function seedF2(repo) {
  repo.upsertGoal({
    id: 'personal/G1', leader: LEADER, title: 'G1', why: null, priority: 1,
    review_date: null, state: 'active', banner: null, color: null, version: 1, extra: {},
  });
  // Empty lead: present hint, no live lead -> main fallback routing.
  repo.upsertQuest({
    id: QUEST, leader: LEADER, goal_id: 'personal/G1', title: 'Q1',
    summary: null, state: 'active', done_when: null, by: null, done: null,
    version: 1, extra: {}, lead: '',
  });
  repo.upsertObjective(objective(F2, {
    title: 'Muse isolated DNS retry', goal_id: 'personal/G1', quest: QUEST,
    no_goal_reason: null,
    waiting_on: 'owner', check_by: '2026-12-24', reported: true,
    ask: 'Retry the isolated DNS check?', asked_at: '2026-12-23T12:00:00-08:00',
    extra: { lead: '' },
  }));
  repo.upsertAttempt({
    id: `${F2}/A1`, objective_id: F2, leader: LEADER, kind: 'manual',
    state: 'accepted', run: 'run-f2-unknown', version: 1,
    created_at: '2026-12-23T13:00:00-08:00', updated_at: '2026-12-23T13:00:00-08:00', extra: {},
  });
  // No run signal for run-f2-unknown: unknown signal, as in the store.
}

test('fixture 2: check_due review follows the lead route, independent of reported', () => {
  const repo = baseRepo();
  seedF2(repo);
  const checkDue = (w) => (w.status_reviews || []).filter((r) => r.code === 'check_due' && r.objective_ids.includes(F2));

  let w = work(repo, asMain, MAIN);
  assert.equal(checkDue(w).length, 1);
  assert.equal(checkDue(w)[0].group, F2);
  // Still listed in blocked with its (unknown) run reason, and due_checks.
  const blk = w.blocked.find((b) => b.objective_id === F2);
  assert.ok(blk, 'F2 remains blocked');
  assert.ok(blk.reasons.some((r) => r.includes('run-f2-unknown')), blk.reasons.join('; '));
  assert.ok(w.due_checks.some((o) => o.id === F2));

  // A labelled chat that is not the lead (empty lead -> main fallback) gets nothing.
  w = work(repo, asSide, SIDE);
  assert.equal(checkDue(w).length, 0);

  // reported false changes nothing.
  repo.upsertObjective({ ...repo.getObjective(F2), reported: false });
  assert.equal(checkDue(work(repo, asMain, MAIN)).length, 1);
  repo.upsertObjective({ ...repo.getObjective(F2), reported: true });

  // Setting a live lead moves the review to that chat only.
  const q = repo.getQuest(QUEST);
  repo.upsertQuest({ ...q, lead: SIDE });
  assert.equal(checkDue(work(repo, asMain, MAIN)).length, 0);
  assert.equal(checkDue(work(repo, asSide, SIDE)).length, 1);

  // Moving check_by to the future clears it (lead still SIDE).
  repo.upsertObjective({ ...repo.getObjective(F2), check_by: '2026-12-30' });
  assert.equal(checkDue(work(repo, asSide, SIDE)).length, 0);
});

test('check_due table: waiting owner/other/run due; none/hold/done/canceled/future not, across PT midnight', () => {
  const repo = baseRepo();
  const mk = (oid, over) => repo.upsertObjective(objective(oid, over));
  mk('personal/T-due-owner', { waiting_on: 'owner', check_by: '2026-12-29', ask: 'q?', asked_at: '2026-12-28T12:00:00-08:00' });
  mk('personal/T-due-other', { waiting_on: 'other', check_by: '2026-12-28' });
  mk('personal/T-due-run', { waiting_on: 'run', check_by: '2026-12-24' });
  mk('personal/T-not-none', { waiting_on: 'none', check_by: '2026-12-24' });
  mk('personal/T-not-hold', { status: 'hold', waiting_on: 'owner', check_by: '2026-12-24', ask: 'q?', asked_at: '2026-12-28T12:00:00-08:00' });
  mk('personal/T-not-done', { status: 'done', waiting_on: 'owner', check_by: '2026-12-24', ask: 'q?', asked_at: '2026-12-28T12:00:00-08:00' });
  mk('personal/T-not-canceled', { status: 'canceled', waiting_on: 'run', check_by: '2026-12-24' });
  mk('personal/T-not-future', { waiting_on: 'other', check_by: '2026-12-30' });

  const dueIds = (w) => w.status_reviews.filter((r) => r.code === 'check_due')
    .flatMap((r) => r.objective_ids).sort();
  // 2026-12-29 00:30 PT (08:30Z): today is 2026-12-29 in PT.
  const justAfterMidnight = new FixedClock('2026-12-29T08:30:00Z');
  assert.deepEqual(dueIds(work(repo, asMain, undefined, justAfterMidnight)),
    ['personal/T-due-other', 'personal/T-due-owner', 'personal/T-due-run']);
  // 2026-12-28 23:30 PT (2026-12-29T07:30Z): today is still 2026-12-28,
  // so the check_by 2026-12-29 row is not due yet.
  const beforeMidnight = new FixedClock('2026-12-29T07:30:00Z');
  assert.deepEqual(dueIds(work(repo, asMain, undefined, beforeMidnight)),
    ['personal/T-due-other', 'personal/T-due-run']);
});

function seedF3(repo) {
  repo.upsertObjective(objective(F3, {
    title: 'Kite account usage leak',
    waiting_on: 'owner', ask: null, asked_at: null, reported: false,
    extra: { ask_updated: '2026-12-27' },
  }));
  repo.putObjectiveEvent({
    id: `${F3}/ans1`, objective_id: F3, leader: LEADER, kind: 'answer',
    body: 'first answer', at: '2026-12-27T10:00:00-08:00', extra: { date: '2026-12-27' },
  });
  repo.putObjectiveEvent({
    id: `${F3}/ans2`, objective_id: F3, leader: LEADER, kind: 'answer',
    body: 'second answer', at: '2026-12-28T10:00:00-08:00', extra: { date: '2026-12-28' },
  });
}

test('fixture 3: owner wait without ask is one review, never an owner request, stored row untouched', () => {
  const repo = baseRepo();
  seedF3(repo);
  const before = JSON.stringify(repo.getObjective(F3));
  const w = work(repo);
  const rev = reviewsFor(w, F3);
  assert.equal(rev.length, 1);
  assert.equal(rev[0].code, 'owner_wait_without_ask');
  assert.equal(rev[0].group, F3);
  assert.deepEqual(asks(repo).asks.map((a) => a.objective_id), []);
  const { body, byId } = boardObjectives(repo);
  assert.deepEqual(byId.get(F3).status_reviews, ['owner_wait_without_ask']);
  const model = journalModel(body);
  const task = model.quests.flatMap((q) => q.tasks)
    .concat(model.misc.tasks).find((t) => t.id === F3);
  assert.equal(task.ask, '');
  assert.equal(JSON.stringify(repo.getObjective(F3)), before, 'reads never mutate the stored row');
});

function seedF4(repo) {
  repo.upsertObjective(objective(DEP, { status: 'canceled', title: 'Deploy box v300' }));
  for (const [oid, title] of [[DEP1, 'Fleet done check'], [DEP2, 'Fleet command guards'], [DEP3, 'Fleet cost']]) {
    repo.upsertObjective(objective(oid, { title, depends_on: [DEP] }));
  }
}

test('fixture 4: one grouped dependency_broken review for the canceled prerequisite; dispatch unchanged', () => {
  const repo = baseRepo();
  seedF4(repo);
  // An active, simply-not-done dependency is not a review.
  repo.upsertObjective(objective('personal/T-active-dep', { title: 'Still active' }));
  repo.upsertObjective(objective('personal/T-waits-active', { depends_on: ['personal/T-active-dep'] }));

  let w = work(repo);
  const depReviews = (w.status_reviews || []).filter((r) => r.code === 'dependency_broken');
  assert.equal(depReviews.length, 1);
  assert.equal(depReviews[0].group, DEP);
  assert.deepEqual(depReviews[0].objective_ids, [DEP1, DEP2, DEP3].sort());
  for (const oid of [DEP1, DEP2, DEP3]) {
    assert.ok(!w.candidates.some((c) => c.objective_id === oid), `${oid} never a candidate`);
    assert.ok(w.blocked.some((b) => b.objective_id === oid), `${oid} stays blocked`);
  }

  // Removing the three edges clears the review.
  for (const oid of [DEP1, DEP2, DEP3]) {
    repo.upsertObjective({ ...repo.getObjective(oid), depends_on: [] });
  }
  w = work(repo);
  assert.equal((w.status_reviews || []).filter((r) => r.code === 'dependency_broken').length, 0);
});

test('combined fixtures: main work view returns exactly the expected reviews on 2026-12-29 PT', () => {
  const repo = baseRepo();
  seedF1(repo); storeF1Result(repo);
  seedF2(repo);
  seedF3(repo);
  seedF4(repo);
  const w = work(repo, asMain, MAIN);
  assert.deepEqual(
    w.status_reviews.map((r) => [r.code, r.group, r.objective_ids]),
    [
      ['owner_wait_without_ask', F3, [F3]],
      ['ask_superseded', F1, [F1]],
      ['check_due', F2, [F2]],
      ['dependency_broken', DEP, [DEP1, DEP2, DEP3].sort()],
    ],
  );
  // Deterministic: a second read is identical.
  assert.deepEqual(work(repo, asMain, MAIN).status_reviews, w.status_reviews);
  // Asks/board show no owner request for fixtures 1 and 3.
  const askIds = asks(repo, asMain, MAIN).asks.map((a) => a.objective_id);
  assert.ok(!askIds.includes(F1) && !askIds.includes(F3));
  const { byId } = boardObjectives(repo);
  assert.deepEqual(byId.get(F1).status_reviews, ['ask_superseded']);
  assert.deepEqual(byId.get(F3).status_reviews, ['owner_wait_without_ask']);
});

test('failure modes: invalid stored row and unreadable events are named in diagnostics, other reviews survive', () => {
  const repo = baseRepo();
  seedF3(repo);
  seedF4(repo);
  // One invalid stored row next to the fixtures (bogus status enum).
  repo.upsertObjective(objective('personal/T-invalid', { status: 'bogus-status' }));

  let w = work(repo);
  assert.ok(w.diagnostics?.some((d) => d.objective_id === 'personal/T-invalid' || d.id === 'personal/T-invalid'),
    JSON.stringify(w.diagnostics));
  assert.ok(reviewsFor(w, F3).some((r) => r.code === 'owner_wait_without_ask'), 'valid rows still reviewed');
  assert.ok((w.status_reviews || []).some((r) => r.code === 'dependency_broken'));

  // Events that cannot be read for one objective are named, not a clean empty result.
  const original = repo.listObjectiveEvents.bind(repo);
  repo.listObjectiveEvents = (oid, kind = null) => {
    if (oid === F3) throw new Error('injected events failure');
    return original(oid, kind);
  };
  try {
    w = work(repo);
  } finally {
    repo.listObjectiveEvents = original;
  }
  assert.ok(w.diagnostics?.some((d) => (d.objective_id === F3 || d.id === F3)
    && /event/i.test(`${d.code} ${d.message}`)), JSON.stringify(w.diagnostics));
  assert.ok((w.status_reviews || []).some((r) => r.code === 'dependency_broken'),
    'other rows still return reviews');
});

test('board conditional read across PT midnight revalidates: check_due appears without a write', () => {
  const repo = baseRepo();
  const OID = 'personal/T-midnight-due';
  repo.upsertObjective(objective(OID, {
    title: 'Due at midnight',
    waiting_on: 'owner', check_by: '2026-12-30',
    ask: 'Approve?', asked_at: '2026-12-28T12:00:00-08:00',
  }));
  // Mutable clock: FixedClock underneath, re-set across PT midnight.
  let fixed = new FixedClock('2026-12-29T23:30:00-08:00');
  const clk = {
    nowIso: () => fixed.nowIso(),
    todayIso: () => fixed.todayIso(),
    set: (iso) => { fixed = new FixedClock(iso); },
  };
  const entryOf = (body) => {
    for (const g of body.goals) {
      const hit = (g.objectives || []).find((o) => o.id === OID);
      if (hit) return hit;
    }
    return undefined;
  };

  // 2026-12-29 23:30 PT: check_by (tomorrow) is not due yet.
  const timing = {};
  const [s1, b1, h1] = serveGetBoard(repo, clk, LEADER, undefined, timing);
  assert.equal(s1, 200);
  assert.deepEqual(entryOf(b1).status_reviews ?? [], []);
  const etag = h1.ETag;
  assert.equal(etag, `"${b1.revision}"`);
  // The board projection must expire at the next PT date boundary so
  // the HTTP image cache cannot serve it past midnight.
  const midnightMs = Date.parse('2026-12-30T00:00:00-08:00');
  assert.ok(timing.nextSignalChange > Date.parse('2026-12-29T23:30:00-08:00')
    && timing.nextSignalChange <= midnightMs,
  `nextSignalChange ${timing.nextSignalChange} must be capped at PT midnight ${midnightMs}`);

  // Same-day conditional read still revalidates as 304.
  const [s304] = serveGetBoard(repo, clk, LEADER, etag);
  assert.equal(s304, 304);

  // Across PT midnight, with no write and the same revision, the
  // conditional read must NOT answer 304: check_by is now due.
  clk.set('2026-12-30T00:30:00-08:00');
  const [s2, b2, h2] = serveGetBoard(repo, clk, LEADER, etag);
  assert.equal(s2, 200, 'conditional board read across PT midnight revalidates');
  assert.equal(h2.ETag, etag, 'etag value is still the revision');
  assert.deepEqual(entryOf(b2).status_reviews, ['check_due']);
  // A second client still has yesterday’s representation after the first refresh.
  const [s3, b3] = serveGetBoard(repo, clk, LEADER, etag);
  assert.equal(s3, 200, "another client must also receive the due review");
  assert.deepEqual(entryOf(b3).status_reviews, ["check_due"]);
});

test('unreadable events fail closed on the board: a concrete owner ask is not an owner request', () => {
  const repo = baseRepo();
  const OID = 'personal/T-unreadable-ask';
  repo.upsertObjective(objective(OID, {
    title: 'Ask with unreadable events',
    waiting_on: 'owner', check_by: '2026-12-30',
    ask: 'Approve the unreadable thing?', asked_at: '2026-12-28T12:00:00-08:00',
  }));
  const original = repo.listObjectiveEvents.bind(repo);
  repo.listObjectiveEvents = (oid, kind = null) => {
    if (oid === OID) throw new Error('injected events failure');
    return original(oid, kind);
  };
  try {
    // Asks view already fails closed.
    assert.deepEqual(asks(repo).asks.map((a) => a.objective_id), []);
    const { body, byId } = boardObjectives(repo);
    const entry = byId.get(OID);
    // The board entry carries the fail-closed indication, and no
    // guessed ask_superseded review.
    assert.equal(entry.ask_unverifiable, true);
    assert.deepEqual(entry.status_reviews ?? [], []);
    // The journal does not mark it as an ask.
    const model = journalModel(body);
    const task = model.quests.flatMap((q) => q.tasks)
      .concat(model.misc.tasks).find((t) => t.id === OID);
    assert.equal(task.ask, '');
    // The unreadable row is still named in board diagnostics.
    assert.ok((body.diagnostics || []).some((d) => d.objective_id === OID
      && d.code === 'objective_events_unreadable'), JSON.stringify(body.diagnostics));
  } finally {
    repo.listObjectiveEvents = original;
  }
  // Events readable again: the flag clears and the ask is live again.
  const { byId } = boardObjectives(repo);
  assert.notEqual(byId.get(OID).ask_unverifiable, true);
  assert.deepEqual(asks(repo).asks.map((a) => a.objective_id), [OID]);

  // A snapshot that only carries the diagnostics (no entry flag)
  // still fails closed in the journal.
  const snap = {
    schema: 'quest-board-snapshot/1', generated_at: NOW, leader: LEADER, revision: 1,
    diagnostics: [{
      id: OID, objective_id: OID, code: 'objective_events_unreadable',
      path: '/', message: 'objective events could not be read: boom',
    }],
    goals: [{
      id: 'personal/G1', title: 'G', quests: [],
      objectives: [
        { id: OID, title: 'Ask with unreadable events', status: 'waiting', waiting_on: 'owner', ask: 'Approve?', quest: 'misc' },
      ],
      done: [],
    }],
  };
  const model = journalModel(snap);
  const task = model.misc.tasks.find((t) => t.id === OID);
  assert.equal(task.ask, '');
});

test('ask_without_owner_wait and journal snapshot codes: stored ask on a non-owner wait is history', () => {
  const repo = baseRepo();
  repo.upsertObjective(objective('personal/T-stray-ask', {
    waiting_on: 'other', check_by: '2026-12-30',
    ask: 'Old question?', asked_at: '2026-12-20T12:00:00-08:00',
  }));
  const w = work(repo);
  const rev = reviewsFor(w, 'personal/T-stray-ask');
  assert.equal(rev.length, 1);
  assert.equal(rev[0].code, 'ask_without_owner_wait');
  assert.deepEqual(asks(repo).asks.map((a) => a.objective_id), []);

  // Journal board snapshot without server codes still reads a plain ask;
  // with an ask_superseded code it does not.
  const snap = {
    schema: 'quest-board-snapshot/1', generated_at: NOW, leader: LEADER, revision: 1,
    goals: [{
      id: 'personal/G1', title: 'G', quests: [],
      objectives: [
        { id: 'personal/J1', title: 'Plain ask', status: 'waiting', waiting_on: 'owner', ask: 'Approve?', quest: 'misc' },
        { id: 'personal/J2', title: 'Superseded ask', status: 'waiting', waiting_on: 'owner', ask: 'Approve?', quest: 'misc', status_reviews: ['ask_superseded'] },
      ],
      done: [],
    }],
  };
  const model = journalModel(snap);
  const byId = Object.fromEntries(model.misc.tasks.map((t) => [t.id, t]));
  assert.equal(byId['personal/J1'].ask, 'Approve?');
  assert.equal(byId['personal/J2'].ask, '');
});

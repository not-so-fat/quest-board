// NOT-1653 focused scenarios (budget: 12) replaying the lifecycle
// cases of tests/test_quest_service_store.py against the Node serve
// handlers in runtime/src/lifecycle.mjs. Synthetic fixtures only,
// isolated in-memory state, fixed clock 2026-01-15T12:00:00-08:00.
// Run: node --test runtime/test/state.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startService } from '../src/harness.mjs';
import { insertRoutineObjective, createServeLifecycleHandlers, readable, canonicalJson, floatPathsFromJsonText, sha256Hex } from '../src/lifecycle.mjs';
import { parseJsonText, stringifyJson } from '../src/wireJson.mjs';
import { MemoryRepository } from '../src/repository.mjs';
import { SqliteRepository } from '../src/sqlite_repository.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FixedClock } from '../src/clock.mjs';

const CLOCK_ISO = '2026-01-15T12:00:00-08:00';
const ADMIN = 'adm-secret';
const WRITE = 'wr-secret'; // mara, claude:s1
const WRITE2 = 'wr2-secret'; // mara, claude:s2
const REQUEST = 'req-secret'; // mara request, claude:s3
const ROUTINE = 'rou-secret'; // mara routine, no session
const WRITE_NOSESSION = 'wrns-secret'; // mara write, no session
const JINWRITE = 'jin-write-secret'; // jin, claude:j1

function fullObjective(oid, leader = 'mara', over = {}) {
  return {
    id: oid, leader, title: `Title for ${oid}`, label: null,
    owner: `leader:${leader}`, session: 'claude:s1', raised_in: 'claude:s1',
    status: 'active', waiting_on: 'none', check_by: null,
    goal_id: `${leader}/G1`, quest: `${leader}/G1/Q1`, no_goal_reason: null,
    parent: null, depends_on: [], keys: [], skip: false,
    action_class: null, done_tier: null, done_check: null, client: null,
    wake: false, handed_over: false, reported: false, ask: null,
    asked_at: null, proposal_ids: [], recommendations: null,
    dealer_issue: null, routine_id: null, routine_firing_id: null,
    form: 'new', version: 1, extra: {},
    ...over,
  };
}

function seed(repo) {
  const tok = (id, secret, leader, scopes, session = null) =>
    repo.putToken({ id, _secret: secret, leader, scopes, session, run: null, revoked: false, version: 1, label: id });
  tok('tok-admin', ADMIN, null, ['admin']);
  tok('tok-write', WRITE, 'mara', ['write:mara', 'read:mara'], 'claude:s1');
  tok('tok-write2', WRITE2, 'mara', ['write:mara', 'read:mara'], 'claude:s2');
  tok('tok-writens', WRITE_NOSESSION, 'mara', ['write:mara', 'read:mara']);
  tok('tok-request', REQUEST, 'mara', ['request:mara'], 'claude:s3');
  tok('tok-routine', ROUTINE, 'mara', ['routine:mara']);
  tok('tok-jin-write', JINWRITE, 'jin', ['write:jin', 'read:jin'], 'claude:j1');
  repo.upsertGoal({ id: 'mara/G1', leader: 'mara', title: 'Goal one', state: 'active', why: 'w', priority: 1 });
  repo.upsertGoal({ id: 'mara/G2', leader: 'mara', title: 'Goal two', state: 'inactive' });
  repo.upsertGoal({ id: 'jin/G1', leader: 'jin', title: 'Jin goal', state: 'active' });
  repo.upsertQuest({ id: 'mara/G1/Q1', leader: 'mara', goal_id: 'mara/G1', title: 'Quest one', state: 'active', summary: 's', done_when: 'dw', by: '2026-02-01' });
  repo.upsertQuest({ id: 'mara/G1/Q2', leader: 'mara', goal_id: 'mara/G1', title: 'Quest two', state: 'active' });
  repo.upsertQuest({ id: 'mara/G1/Q3', leader: 'mara', goal_id: 'mara/G1', title: 'Quest done', state: 'done', done: '2026-01-10', done_when: 'dw' });
  repo.upsertQuest({ id: 'mara/G2/Q1', leader: 'mara', goal_id: 'mara/G2', title: 'Quest inactive goal', state: 'active' });
  repo.upsertQuest({ id: 'jin/G1/Q1', leader: 'jin', goal_id: 'jin/G1', title: 'Jin quest', state: 'active' });
  repo.upsertObjective(fullObjective('mara/O1', 'mara', { dealer_issue: 'dealer:ISSUE-7' }));
  repo.upsertObjective(fullObjective('mara/O2', 'mara', {
    status: 'waiting', waiting_on: 'owner', ask: 'Which colour?',
    asked_at: CLOCK_ISO, check_by: '2026-01-20',
  }));
  repo.upsertObjective(fullObjective('mara/O3', 'mara', { status: 'done' }));
  repo.upsertObjective(fullObjective('mara/O4', 'mara', { status: 'canceled' }));
  repo.upsertObjective(fullObjective('jin/O1', 'jin', { session: 'claude:j1', raised_in: 'claude:j1' }));
}

async function serve() {
  const svc = await startService({ mode: 'serve' });
  seed(svc.repo);
  let k = 0;
  const call = async (method, path, body = null, { token = WRITE, version = null, key = null } = {}) => {
    k += 1;
    const headers = {};
    if (method !== 'GET') headers['Idempotency-Key'] = key ?? `k-${k}`;
    if (version != null) headers['If-Match'] = String(version);
    return svc.request(method, path, { body, token, headers });
  };
  const versionOf = (oid) => svc.repo.getObjective(oid)?.version;
  const fresh = (oid, over = {}) => svc.repo.upsertObjective(fullObjective(oid, 'mara', over));
  return { svc, repo: svc.repo, call, versionOf, fresh };
}

function assertRefused(res, status, code, field) {
  assert.equal(res.status, status, JSON.stringify(res.body));
  assert.equal(res.body.code, code, JSON.stringify(res.body));
  if (field !== undefined) assert.equal(res.body.field, field, JSON.stringify(res.body));
  return res.body;
}

test('1 create new: session stamped, label-only, advisories, created event', async () => {
  const { svc, repo, call } = await serve();
  try {
    const res = await call('POST', '/v1/leaders/mara/objectives', {
      form: 'new', title: 'Fresh objective', owner: 'leader:mara',
      goal_id: 'mara/G1', quest: 'mara/G1/Q1',
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.session, 'claude:s1');
    assert.equal(res.body.raised_in, 'claude:s1');
    assert.ok(res.body.warnings.includes('missing_done_check: add done_tier and done_check'));
    assert.equal(repo.getObjective(res.body.id).title, 'Fresh objective');
    assert.ok(repo.listEvents(0).some((e) => e.type === 'objective.created' && e.entity_id === res.body.id));

    const labelOnly = await call('POST', '/v1/leaders/mara/objectives', {
      form: 'new', label: 'Label only title', owner: 'leader:mara',
      goal_id: 'none', quest: 'misc', no_goal_reason: 'one-off chore',
    });
    assert.equal(labelOnly.status, 201, JSON.stringify(labelOnly.body));
    assert.equal(labelOnly.body.title, 'Label only title');

    const dealer = await call('POST', '/v1/leaders/mara/objectives', {
      form: 'new', title: 'Dealer work', goal_id: 'mara/G1', quest: 'mara/G1/Q1',
      dealer_issue: 'dealer:ISSUE-9',
    });
    assert.equal(dealer.status, 201, JSON.stringify(dealer.body));
    assert.ok(!dealer.body.warnings.includes('missing_done_check: add done_tier and done_check'));

    // HF-1 (NOT-1695): a write token bound to no session may create —
    // unlabeled when no explicit session label is supplied.
    const noSession = await call('POST', '/v1/leaders/mara/objectives', {
      form: 'new', title: 'No session title', owner: 'leader:mara', quest: 'misc',
    }, { token: WRITE_NOSESSION });
    assert.equal(noSession.status, 201, JSON.stringify(noSession.body));
    assert.equal(noSession.body.session, null);
    assert.equal(noSession.body.raised_in, null);
  } finally { await svc.close(); }
});

test('2 create new refused: title, closed/inactive/wrong links, goal-none reason; no writes', async () => {
  const { svc, repo, call } = await serve();
  try {
    const rev = repo.revision;
    const count = repo.listObjectives('mara').length;
    const cases = [
      [{ form: 'new', title: '', owner: 'leader:mara', quest: 'misc' }, 422, 'title_required', 'title'],
      [{ form: 'new', title: 'Good title', owner: 'mara', quest: 'misc' }, 422, 'validation_failed', '/owner'],
      [{ form: 'new', title: 'Good title', owner: 'leader:mara', goal_id: 'mara/G1', quest: 'mara/G1/Q3' }, 422, 'closed_quest', 'quest'],
      [{ form: 'new', title: 'Good title', owner: 'leader:mara', goal_id: 'mara/G2', quest: 'mara/G2/Q1' }, 422, 'invalid_quest', 'goal_id'],
      [{ form: 'new', title: 'Good title', owner: 'leader:mara', goal_id: 'mara/G2', quest: 'mara/G1/Q1' }, 422, 'invalid_quest', 'goal_id'],
      [{ form: 'new', title: 'Good title', owner: 'leader:mara', goal_id: 'mara/G1', quest: 'mara/G9/Q9' }, 422, 'invalid_quest', 'quest'],
      [{ form: 'new', title: 'Good title', owner: 'leader:mara', goal_id: 'jin/G1', quest: 'jin/G1/Q1' }, 422, 'invalid_quest', 'quest'],
      [{ form: 'new', title: 'Good title', owner: 'leader:mara', goal_id: 'none', quest: 'misc' }, 422, 'validation_failed', 'no_goal_reason'],
    ];
    for (const [payload, status, code, field] of cases) {
      const res = await call('POST', '/v1/leaders/mara/objectives', payload);
      assertRefused(res, status, code, field);
      assert.equal(repo.revision, rev, code);
      assert.equal(repo.listObjectives('mara').length, count, code);
    }
  } finally { await svc.close(); }
});

test('3 child copies parent links, dealer link session rule, explicit-id conflict', async () => {
  const { svc, repo, call, versionOf } = await serve();
  try {
    const parentV = versionOf('mara/O1');
    const res = await call('POST', '/v1/leaders/mara/objectives', {
      form: 'child', title: 'Child item', parent: 'mara/O1',
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.parent, 'mara/O1');
    assert.equal(versionOf('mara/O1'), parentV);
    assert.equal(res.body.goal_id, 'mara/G1');
    assert.equal(res.body.quest, 'mara/G1/Q1');
    assert.equal(res.body.owner, 'leader:mara');
    assert.equal(res.body.dealer_issue, null);

    const rev = repo.revision;
    assertRefused(await call('POST', '/v1/leaders/mara/objectives', {
      form: 'child', title: 'Child item', parent: 'mara/O1', dealer_issue: 'dealer:ISSUE-7',
    }, { token: WRITE2 }), 422, 'other_session', 'dealer_issue');
    assert.equal(repo.revision, rev);

    const ok = await call('POST', '/v1/leaders/mara/objectives', {
      form: 'child', title: 'Child item', parent: 'mara/O1', dealer_issue: 'dealer:ISSUE-7',
    });
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    assert.equal(ok.body.dealer_issue, 'dealer:ISSUE-7');

    const dup = await call('POST', '/v1/leaders/mara/objectives', {
      form: 'child', id: 'mara/split-child', title: 'Split child', parent: 'mara/O1',
    });
    assert.equal(dup.status, 201, JSON.stringify(dup.body));
    const rev2 = repo.revision;
    assertRefused(await call('POST', '/v1/leaders/mara/objectives', {
      form: 'child', id: 'mara/split-child', title: 'Again', parent: 'mara/O1',
    }), 409, 'payload_conflict', 'id');
    assert.equal(repo.revision, rev2);
  } finally { await svc.close(); }
});

test('4 leftover on done anchor files in caller session; canceled/missing anchor refused', async () => {
  const { svc, repo, call } = await serve();
  try {
    const res = await call('POST', '/v1/leaders/mara/objectives', {
      form: 'leftover', title: 'Leftover item', parent: 'mara/O3',
    }, { token: WRITE2 });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.session, 'claude:s2');
    assert.equal(res.body.raised_in, 'claude:s2');
    assert.equal(res.body.parent, 'mara/O3');
    assert.equal(res.body.goal_id, 'mara/G1');

    const rev = repo.revision;
    for (const form of ['child', 'leftover']) {
      assertRefused(await call('POST', '/v1/leaders/mara/objectives', {
        form, title: 'Follow up', parent: 'mara/O4',
      }), 422, 'canceled_anchor', 'parent');
    }
    assertRefused(await call('POST', '/v1/leaders/mara/objectives', {
      form: 'child', title: 'No parent',
    }), 422, 'invalid_parent', 'parent');
    assertRefused(await call('POST', '/v1/leaders/mara/objectives', {
      form: 'child', title: 'Foreign parent', parent: 'jin/O1',
    }), 422, 'invalid_parent', 'parent');
    assert.equal(repo.revision, rev);
  } finally { await svc.close(); }
});

test('5 routine duplicate identity reuses one objective; different payload conflicts; form=request retired', async () => {
  const { svc, repo, call } = await serve();
  try {
    const payload = { id: 'mara/R1', form: 'routine', title: 'Please do the thing', owner: 'leader:mara', quest: 'misc' };
    const first = await call('POST', '/v1/leaders/mara/objectives', payload, { token: ROUTINE });
    assert.equal(first.status, 201, JSON.stringify(first.body));
    // create_hash is the Python canonical-JSON sha256 (sort_keys,
    // default separators) — the same stamp Python writes.
    assert.equal(repo.getObjective('mara/R1').extra.create_hash,
      '643648cc091780ee03ba9c14bfd937e64559d783a5c097951a7819e5b7880863');
    const rev = repo.revision;
    const replay = await call('POST', '/v1/leaders/mara/objectives', payload, { token: ROUTINE });
    assert.equal(replay.status, 200, JSON.stringify(replay.body));
    assert.equal(replay.body.id, first.body.id);
    assert.equal(repo.revision, rev);
    assert.equal(repo.listObjectives('mara').filter((o) => o.id === 'mara/R1').length, 1);

    assertRefused(await call('POST', '/v1/leaders/mara/objectives',
      { ...payload, title: 'Different thing' }, { token: ROUTINE }), 409, 'payload_conflict', 'id');
    assert.equal(repo.revision, rev);
    assertRefused(await call('POST', '/v1/leaders/mara/objectives', {
      form: 'routine', title: 'Missing id', quest: 'misc',
    }, { token: ROUTINE }), 422, 'validation_failed', 'id');

    // NOT-1928: form=request creates nothing for any caller, and a
    // request-only token creates no normal work either.
    const revReq = repo.revision;
    for (const token of [REQUEST, ROUTINE, WRITE]) {
      assertRefused(await call('POST', '/v1/leaders/mara/objectives',
        { form: 'request', id: 'mara/RQ-RET', title: 'Retired request', quest: 'misc' }, { token }),
        422, 'unsupported_form', 'form');
    }
    assert.equal(repo.revision, revReq);
    assert.equal(repo.getObjective('mara/RQ-RET'), null);

    const rp = { id: 'mara/RU1', form: 'routine', title: 'Nightly routine', quest: 'misc', routine_id: 'nightly', routine_firing_id: 'f-1' };
    const r1 = await call('POST', '/v1/leaders/mara/objectives', rp, { token: ROUTINE });
    assert.equal(r1.status, 201, JSON.stringify(r1.body));
    const r2 = await call('POST', '/v1/leaders/mara/objectives', rp, { token: ROUTINE });
    assert.equal(r2.status, 200, JSON.stringify(r2.body));

    // Form restriction (boundary rule, before the handler): a
    // request-only token creates nothing; a routine token creates
    // only form=routine.
    const rev2 = repo.revision;
    assertRefused(await call('POST', '/v1/leaders/mara/objectives',
      { form: 'new', title: 'Wrong form title', quest: 'misc' }, { token: REQUEST }),
      403, 'forbidden', 'form');
    assertRefused(await call('POST', '/v1/leaders/mara/objectives',
      { form: 'routine', id: 'mara/RQ2', title: 'Wrong scope', quest: 'misc' }, { token: REQUEST }),
      403, 'forbidden', 'form');
    assertRefused(await call('POST', '/v1/leaders/mara/objectives',
      { form: 'new', id: 'mara/RQ3', title: 'Wrong routine', quest: 'misc' }, { token: ROUTINE }),
      403, 'forbidden', 'form');
    assert.equal(repo.revision, rev2);
  } finally { await svc.close(); }
});

test('6 update: accepted and null clears; refused fields write nothing', async () => {
  const { svc, repo, call, versionOf, fresh } = await serve();
  try {
    fresh('mara/O1', { label: 'old label' });
    const res = await call('POST', '/v1/leaders/mara/objectives/mara/O1/update', {
      title: 'Renamed objective', label: null,
    }, { version: versionOf('mara/O1') });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.title, 'Renamed objective');
    assert.equal(res.body.label, null);
    assert.equal(repo.getObjective('mara/O1').session, 'claude:s1');

    const cases = [
      [{ id: 'mara/O99' }, 'immutable_field', 'id'],
      [{ status: 'done' }, 'direct_close', 'status'],
      [{ status: 'canceled' }, 'direct_close', 'status'],
      [{ handed_over: true }, 'immutable_field', 'handed_over'],
      [{ evidence: 'smuggled' }, 'immutable_field', 'evidence'],
      [{ form: 'child' }, 'immutable_field', 'form'],
    ];
    for (const [patch, code, field] of cases) {
      const rev = repo.revision;
      const v = versionOf('mara/O1');
      assertRefused(await call('POST', '/v1/leaders/mara/objectives/mara/O1/update', patch, { version: v }), 422, code, field);
      assert.equal(repo.revision, rev, code);
      assert.equal(versionOf('mara/O1'), v, code);
    }
  } finally { await svc.close(); }
});

test('7 merged-record revalidation and waiting rules via ask then update', async () => {
  const { svc, repo, call, versionOf, fresh } = await serve();
  try {
    fresh('mara/H9', { status: 'hold', waiting_on: 'run', check_by: '2026-01-30' });
    assertRefused(await call('POST', '/v1/leaders/mara/objectives/mara/H9/update', {}, { version: versionOf('mara/H9') }),
      422, 'validation_failed', 'waiting_on');
    fresh('mara/Q9', { quest: null });
    assertRefused(await call('POST', '/v1/leaders/mara/objectives/mara/Q9/update', {}, { version: versionOf('mara/Q9') }),
      422, 'invalid_quest', 'quest');
    fresh('mara/A9', {
      ask: 'Approve the plan?', asked_at: '2026-01-10T00:00:00-08:00', waiting_on: 'owner',
      check_by: '2026-01-20', extra: { answers: [{ date: '2026-01-12', text: 'Ship it anyway.' }] },
    });
    // NOT-1769/NOT-1927: an empty update touches no status field, so
    // a legacy row already violating a write rule accepts it; a
    // status-touching write revalidates but now warns (stale_ask)
    // instead of refusing, and the write stands.
    const stale = await call('POST', '/v1/leaders/mara/objectives/mara/A9/update', { check_by: '2026-01-21' }, { version: versionOf('mara/A9') });
    assert.equal(stale.status, 200, JSON.stringify(stale.body));
    assert.ok((stale.body.warnings ?? []).some((w) => w.startsWith('stale_ask:')),
      `warnings name stale_ask: ${JSON.stringify(stale.body.warnings)}`);

    fresh('mara/W1');
    const waitOwner = await call('POST', '/v1/leaders/mara/objectives/mara/W1/update', { waiting_on: 'owner' }, { version: versionOf('mara/W1') });
    assert.equal(waitOwner.status, 200, JSON.stringify(waitOwner.body));
    assert.ok((waitOwner.body.warnings ?? []).some((w) => w.startsWith('check_by_required:')),
      `warnings name check_by_required: ${JSON.stringify(waitOwner.body.warnings)}`);
    const waitOther = await call('POST', '/v1/leaders/mara/objectives/mara/W1/update', { waiting_on: 'other' }, { version: versionOf('mara/W1') });
    assert.equal(waitOther.status, 200, JSON.stringify(waitOther.body));
    assert.ok((waitOther.body.warnings ?? []).some((w) => w.startsWith('check_by_required:')));
    const noAsk = await call('POST', '/v1/leaders/mara/objectives/mara/W1/update',
      { waiting_on: 'owner', check_by: '2026-01-22' }, { version: versionOf('mara/W1') });
    assert.equal(noAsk.status, 200, JSON.stringify(noAsk.body));
    assert.ok((noAsk.body.warnings ?? []).some((w) => w.startsWith('ask_required:')),
      `warnings name ask_required: ${JSON.stringify(noAsk.body.warnings)}`);

    const asked = await call('POST', '/v1/leaders/mara/objectives/mara/W1/ask',
      { ask: 'Which fixture colour?', check_by: '2026-01-22' }, { version: versionOf('mara/W1') });
    assert.equal(asked.status, 200, JSON.stringify(asked.body));
    assert.equal(asked.body.asked_at, CLOCK_ISO);
    const waited = await call('POST', '/v1/leaders/mara/objectives/mara/W1/update',
      { waiting_on: 'owner', check_by: '2026-01-22' }, { version: versionOf('mara/W1') });
    assert.equal(waited.status, 200, JSON.stringify(waited.body));
    assert.equal(waited.body.waiting_on, 'owner');
    assert.ok(repo.listEvents(0).some((e) => e.type === 'objective.asked' && e.entity_id === 'mara/W1'));
  } finally { await svc.close(); }
});

test('8 proposal_ids and merged-tier rules', async () => {
  const { svc, repo, call, versionOf, fresh } = await serve();
  try {
    fresh('mara/P1');
    const asked = await call('POST', '/v1/leaders/mara/objectives/mara/P1/ask',
      { ask: 'Approve proposals P1 and P2 from the review?', check_by: '2026-01-22' }, { version: versionOf('mara/P1') });
    assert.equal(asked.status, 200, JSON.stringify(asked.body));
    const ok = await call('POST', '/v1/leaders/mara/objectives/mara/P1/update',
      { proposal_ids: ['P1', 'P2'] }, { version: versionOf('mara/P1') });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    const rev = repo.revision;
    const bad = [
      [{ proposal_ids: ['P1', 'P1'] }, 'proposal_ids'],
      [{ proposal_ids: ['P9'] }, 'proposal_ids'],
      [{ proposal_ids: ['P1'], asked_at: '2026-01-15T12:00:00' }, 'asked_at'],
    ];
    for (const [patch, field] of bad) {
      assertRefused(await call('POST', '/v1/leaders/mara/objectives/mara/P1/update', patch, { version: versionOf('mara/P1') }),
        422, 'proposal_ids_invalid', field);
    }
    assert.equal(repo.revision, rev);

    fresh('mara/M1');
    // NOT-1927: a merged-tier check naming no link warns by name
    // instead of refusing; the write stands.
    const vagueMerged = await call('POST', '/v1/leaders/mara/objectives/mara/M1/update',
      { done_tier: 'merged', done_check: 'looks fine to me' }, { version: versionOf('mara/M1') });
    assert.equal(vagueMerged.status, 200, JSON.stringify(vagueMerged.body));
    assert.ok((vagueMerged.body.warnings ?? []).some((w) => w.startsWith('merged_check_unresolvable:')),
      `warnings name merged_check_unresolvable: ${JSON.stringify(vagueMerged.body.warnings)}`);
    const merged = await call('POST', '/v1/leaders/mara/objectives/mara/M1/update',
      { done_tier: 'merged', done_check: 'Lands with NOT-1608' }, { version: versionOf('mara/M1') });
    assert.equal(merged.status, 200, JSON.stringify(merged.body));
    assert.equal(repo.getObjective('mara/M1').done_tier, 'merged');
  } finally { await svc.close(); }
});

test('9 evidence service timestamp, owner answer clears ask, reported flag', async () => {
  const { svc, repo, call, versionOf, fresh } = await serve();
  try {
    const ev = await call('POST', '/v1/leaders/mara/objectives/mara/O1/evidence',
      { body: 'bench log line', at: '2000-01-01T00:00:00-08:00' }, { version: versionOf('mara/O1') });
    assert.equal(ev.status, 200, JSON.stringify(ev.body));
    assert.equal(ev.body.at, CLOCK_ISO);
    assert.equal(ev.body.id, 'mara/O1/E1');
    const ctxRes = await call('GET', '/v1/leaders/mara/objectives/mara/O1/context', null, { token: WRITE });
    assert.equal(ctxRes.status, 200, JSON.stringify(ctxRes.body));
    assert.deepEqual(ctxRes.body.evidence.map((e) => e.body), ['bench log line']);

    fresh('mara/A1', { waiting_on: 'owner', check_by: '2026-01-22', ask: 'Which colour?', asked_at: CLOCK_ISO });
    const ans = await call('POST', '/v1/leaders/mara/objectives/mara/A1/answer',
      { body: 'Use the matte finish', deferred: true }, { version: versionOf('mara/A1') });
    assert.equal(ans.status, 200, JSON.stringify(ans.body));
    assert.equal(ans.body.extra?.date, '2026-01-15');
    assert.equal(ans.body.extra?.deferred, true);
    let stored = repo.getObjective('mara/A1');
    assert.equal(stored.ask, null);
    assert.equal(stored.waiting_on, 'none');
    assert.equal(stored.extra.ask_updated, '2026-01-15');
    assert.deepEqual(stored.proposal_ids, []);

    const rev = repo.revision;
    assertRefused(await call('POST', '/v1/leaders/mara/objectives/mara/A1/answer',
      { text: 'line one\nline two' }, { version: versionOf('mara/A1') }), 422, 'validation_failed', 'body');
    assert.equal(repo.revision, rev);

    const corr = await call('POST', '/v1/leaders/mara/objectives/mara/A1/answer',
      { text: 'Use the matte finish', correction: 'matte, not gloss' }, { version: versionOf('mara/A1') });
    assert.equal(corr.status, 200, JSON.stringify(corr.body));
    assert.equal(corr.body.extra.correction, 'matte, not gloss');
    stored = repo.getObjective('mara/A1');
    assert.equal(stored.ask, null);

    const reported = await call('POST', '/v1/leaders/mara/objectives/mara/O1/reported',
      { reported: true }, { version: versionOf('mara/O1') });
    assert.equal(reported.status, 200, JSON.stringify(reported.body));
    assert.equal(reported.body.reported, true);
    assert.equal(repo.getObjective('mara/O1').reported, true);
  } finally { await svc.close(); }
});

test('10 hold/resume: owner words required, only held resumes, closed refused, wrong leader 404', async () => {
  const { svc, repo, call, versionOf, fresh } = await serve();
  try {
    fresh('mara/H1', { ask: 'Pending question?', waiting_on: 'owner', check_by: '2026-01-22', asked_at: CLOCK_ISO });
    const held = await call('POST', '/v1/leaders/mara/objectives/mara/H1/hold', {}, { version: versionOf('mara/H1') });
    assert.equal(held.status, 200, JSON.stringify(held.body));
    assert.equal(held.body.status, 'hold');
    assert.equal(held.body.waiting_on, 'none');
    assert.equal(held.body.ask, null);

    let rev = repo.revision;
    assertRefused(await call('POST', '/v1/leaders/mara/objectives/mara/H1/resume', {}, { version: versionOf('mara/H1') }),
      422, 'owner_quote_required', 'owner_quote');
    assertRefused(await call('POST', '/v1/leaders/mara/objectives/mara/H1/resume',
      { owner_quote: 'resume it' }, { version: versionOf('mara/H1') }), 422, 'owner_quote_required', 'source');
    assert.equal(repo.revision, rev);
    assert.equal(repo.getObjective('mara/H1').status, 'hold');

    const resumed = await call('POST', '/v1/leaders/mara/objectives/mara/H1/resume',
      { owner_quote: 'resume it', source: 'owner chat' }, { version: versionOf('mara/H1') });
    assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
    assert.equal(resumed.body.status, 'active');
    const hist = resumed.body.extra.history;
    assert.equal(hist.at(-1).action, 'resume');
    assert.equal(hist.at(-1).owner_quote, 'resume it');
    assert.equal(hist.at(-1).source, 'owner chat');
    assert.equal(repo.getObjective('mara/H1').extra.history.at(-1).owner_quote, 'resume it');

    assertRefused(await call('POST', '/v1/leaders/mara/objectives/mara/H1/resume',
      { owner_quote: 'again', source: 'owner chat' }, { version: versionOf('mara/H1') }),
      409, 'validation_failed', 'status');
    assertRefused(await call('POST', '/v1/leaders/mara/objectives/mara/O3/hold', {}, { version: versionOf('mara/O3') }),
      422, 'validation_failed', 'status');

    rev = repo.revision;
    assertRefused(await call('POST', '/v1/leaders/mara/objectives/jin/O1/resume',
      { owner_quote: 'resume it', source: 'owner chat' }, { token: ADMIN, version: repo.getObjective('jin/O1').version }),
      404, 'not_found', 'id');
    assert.equal(repo.revision, rev);
    assert.equal(repo.getObjective('jin/O1').status, 'active');
  } finally { await svc.close(); }
});

test('11 handover/accept allowed and refused actors, persisted fields compared', async () => {
  const { svc, repo, call, versionOf, fresh } = await serve();
  try {
    fresh('mara/H2');
    assertRefused(await call('POST', '/v1/leaders/mara/objectives/mara/H2/accept', {}, { version: versionOf('mara/H2') }),
      409, 'not_handed_over', 'handed_over');

    const handed = await call('POST', '/v1/leaders/mara/objectives/mara/H2/handover',
      { to: 'leader:mara', note: 'your turn' }, { version: versionOf('mara/H2') });
    assert.equal(handed.status, 200, JSON.stringify(handed.body));
    assert.equal(handed.body.handed_over, true);
    assert.equal(handed.body.owner, 'leader:mara');
    assert.equal(repo.getObjective('mara/H2').extra.history.at(-1).action, 'handover');
    assert.equal(repo.getObjective('mara/H2').extra.history.at(-1).note, 'your turn');

    const accepted = await call('POST', '/v1/leaders/mara/objectives/mara/H2/accept', {}, { version: versionOf('mara/H2') });
    assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
    assert.equal(accepted.body.handed_over, false);
    assert.equal(accepted.body.extra.accepted_at, CLOCK_ISO);
    assert.equal(repo.getObjective('mara/H2').extra.history.at(-1).action, 'accept');
    assert.ok(repo.listEvents(0).some((e) => e.type === 'objective.accepted' && e.entity_id === 'mara/H2'));

    // Non-leader handover target is recorded, owner unchanged.
    const to = await call('POST', '/v1/leaders/mara/objectives/mara/H2/handover',
      { to: 'claude:s2', note: 'session swap' }, { version: versionOf('mara/H2') });
    assert.equal(to.status, 200, JSON.stringify(to.body));
    assert.equal(repo.getObjective('mara/H2').extra.handed_to, 'claude:s2');
    assert.equal(repo.getObjective('mara/H2').owner, 'leader:mara');
    const reaccepted = await call('POST', '/v1/leaders/mara/objectives/mara/H2/accept', {}, { version: versionOf('mara/H2') });
    assert.equal(reaccepted.status, 200, JSON.stringify(reaccepted.body));

    assertRefused(await call('POST', '/v1/leaders/mara/objectives/mara/O4/handover',
      { to: 'leader:mara' }, { version: versionOf('mara/O4') }), 422, 'validation_failed', 'status');

    // Wrong-leader actors write nothing: a jin-bound token is 403 at
    // the boundary, and an admin editing jin/O1 under mara's path is 404.
    const rev = repo.revision;
    const foreign = await call('POST', '/v1/leaders/mara/objectives/mara/H2/handover',
      { to: 'leader:jin' }, { token: JINWRITE, version: versionOf('mara/H2') });
    assert.equal(foreign.status, 403, JSON.stringify(foreign.body));
    assertRefused(await call('POST', '/v1/leaders/mara/objectives/jin/O1/handover',
      { to: 'leader:mara' }, { token: ADMIN, version: repo.getObjective('jin/O1').version }),
      404, 'not_found', 'id');
    assertRefused(await call('POST', '/v1/leaders/mara/objectives/jin/O1/update',
      { title: 'Hijacked' }, { token: ADMIN, version: repo.getObjective('jin/O1').version }),
      404, 'not_found', 'id');
    assert.equal(repo.revision, rev);
    assert.equal(repo.getObjective('jin/O1').handed_over, false);
    assert.equal(repo.getObjective('jin/O1').title, 'Title for jin/O1');
  } finally { await svc.close(); }
});

test('12 unmet dependencies permit creation; goal/quest/focus owner rules; routine insertion exposed', async () => {
  const { svc, repo, call, versionOf } = await serve();
  try {
    const dep = await call('POST', '/v1/leaders/mara/objectives', {
      form: 'new', title: 'Blocked work waits', owner: 'leader:mara',
      goal_id: 'mara/G1', quest: 'mara/G1/Q1', depends_on: ['mara/O1'],
    });
    assert.equal(dep.status, 201, JSON.stringify(dep.body));
    assert.deepEqual(dep.body.depends_on, ['mara/O1']);
    assert.equal(repo.getObjective(dep.body.id).status, 'active');

    // Goal owner words + source, and cross-leader change writes nothing.
    let rev = repo.revision;
    assertRefused(await call('POST', '/v1/leaders/mara/goals', { title: 'No quote' }),
      422, 'owner_quote_required', 'owner_quote');
    assert.equal(repo.revision, rev);
    const goal = await call('POST', '/v1/leaders/mara/goals',
      { title: 'Quoted goal', owner_quote: 'build it', source: 'owner' });
    assert.equal(goal.status, 201, JSON.stringify(goal.body));
    assert.equal(goal.body.extra.history[0].owner_quote, 'build it');
    const gid = goal.body.id;
    assertRefused(await call('POST', '/v1/leaders/jin/goals/jin/G1/change',
      { title: 'Silent rename' }, { token: ADMIN, version: repo.getGoal('jin/G1').version }), 422, 'owner_quote_required', 'owner_quote');
    rev = repo.revision;
    assertRefused(await call('POST', '/v1/leaders/mara/goals/jin/G1/change',
      { title: 'Hijack', owner_quote: 'rename it', source: 'owner' },
      { token: ADMIN, version: repo.getGoal('jin/G1').version }), 404, 'not_found', 'id');
    assert.equal(repo.revision, rev);
    assert.equal(repo.getGoal('jin/G1').title, 'Jin goal');

    // Quest links: goal must belong to the path leader; state immutable.
    assertRefused(await call('POST', '/v1/leaders/mara/quests', { goal_id: 'jin/G1', title: 'Foreign quest' }),
      422, 'invalid_quest', 'goal_id');
    const quest = await call('POST', '/v1/leaders/mara/quests',
      { goal_id: 'mara/G1', title: 'New quest', summary: 's', done_when: 'dw', by: '2026-03-01' });
    assert.equal(quest.status, 201, JSON.stringify(quest.body));
    const qid = quest.body.id;
    const updated = await call('POST', `/v1/leaders/mara/quests/${qid}/update`,
      { summary: null, done_when: 'new dw' }, { version: repo.getQuest(qid).version });
    assert.equal(updated.status, 200, JSON.stringify(updated.body));
    assert.equal(updated.body.summary, null);
    assertRefused(await call('POST', `/v1/leaders/mara/quests/${qid}/update`,
      { state: 'done' }, { version: repo.getQuest(qid).version }), 422, 'immutable_field', 'state');

    // Focus: owner words, diagnostics for closed/foreign quests, cap.
    assertRefused(await call('PUT', '/v1/leaders/mara/focus', { focus: ['mara/G1/Q1'] }),
      422, 'owner_quote_required', 'owner_quote');
    const focus = await call('PUT', '/v1/leaders/mara/focus', {
      focus: ['mara/G1/Q1', 'mara/G1/Q9', 'mara/G1/Q3'], owner_quote: 'focus here', source: 'owner',
    });
    assert.equal(focus.status, 200, JSON.stringify(focus.body));
    assert.deepEqual(focus.body.focus, ['mara/G1/Q1']);
    assert.deepEqual(new Set(focus.body.diagnostics.map((d) => d.code)), new Set(['invalid_quest', 'closed_quest']));
    assert.equal(focus.body.history.at(-1).owner_quote, 'focus here');
    assert.deepEqual(repo.getFocus('mara').focus, ['mara/G1/Q1']);
    const board = await call('GET', '/v1/leaders/mara/board', null, { token: WRITE });
    assert.equal(board.status, 200);
    assert.equal(board.body.focus_diagnostics.length, 2);

    // The routine creation path is exported for the routine port:
    // same payload replays (200, created=false), different conflicts.
    const clock = new FixedClock(CLOCK_ISO);
    const body = { id: 'mara/RUX', form: 'routine', title: 'Exported routine work', quest: 'misc' };
    const [s1, rec1, created1] = repo.atomic(() => insertRoutineObjective(repo, clock, 'mara', body, null));
    assert.equal(s1, 201);
    assert.equal(created1, true);
    const [s2, rec2, created2] = repo.atomic(() => insertRoutineObjective(repo, clock, 'mara', body, null));
    assert.equal(s2, 200);
    assert.equal(created2, false);
    assert.equal(rec2.id, rec1.id);
    assert.equal(rec1.extra.create_hash.length, 64);
    assert.throws(
      () => repo.atomic(() => insertRoutineObjective(repo, clock, 'mara', { ...body, title: 'Other' }, null)),
      (e) => e.status === 409 && e.code === 'payload_conflict' && e.field === 'id',
    );
    assert.equal(repo.getObjective('mara/RUX').title, 'Exported routine work');
    void versionOf;
  } finally { await svc.close(); }
});

test('13 routine replay by another leader is 404 and leaks nothing; routine insert likewise', async () => {
  const { svc, repo, call } = await serve();
  try {
    const payload = { id: 'jin/RX1', form: 'routine', title: 'Jin requested work', owner: 'leader:jin', quest: 'misc' };
    const first = await call('POST', '/v1/leaders/jin/objectives', payload, { token: JINWRITE });
    assert.equal(first.status, 201, JSON.stringify(first.body));
    assert.equal(first.body.leader, 'jin');
    const rev = repo.revision;
    // Same body and id from mara's namespace must not replay jin's record.
    const cross = await call('POST', '/v1/leaders/mara/objectives', payload, { token: WRITE });
    assertRefused(cross, 404, 'not_found', 'id');
    assert.ok(!JSON.stringify(cross.body).includes('jin'), JSON.stringify(cross.body));
    assert.equal(repo.revision, rev);
    assert.equal(repo.getObjective('jin/RX1').leader, 'jin');
    // Same-leader replay still works.
    const replay = await call('POST', '/v1/leaders/jin/objectives', payload, { token: JINWRITE });
    assert.equal(replay.status, 200, JSON.stringify(replay.body));

    // The exported routine creation path is leader-scoped the same way.
    const clock = new FixedClock(CLOCK_ISO);
    const rbody = { id: 'mara/RX2', form: 'routine', title: 'Mara routine work', quest: 'misc' };
    const [s1, rec1] = repo.atomic(() => insertRoutineObjective(repo, clock, 'mara', rbody, null));
    assert.equal(s1, 201, JSON.stringify(rec1));
    const rev2 = repo.revision;
    assert.throws(
      () => repo.atomic(() => insertRoutineObjective(repo, clock, 'jin', rbody, null)),
      (e) => e.status === 404 && e.code === 'not_found' && e.field === 'id',
    );
    assert.equal(repo.revision, rev2);
  } finally { await svc.close(); }
});

test('14 unicode-only titles are readable (Python str.isalnum parity)', async () => {
  const { svc, repo, call } = await serve();
  try {
    assert.equal(readable('修正する'), true);
    assert.equal(readable('café'), true);
    assert.equal(readable('！！！'), false);
    assert.equal(readable('...'), false);
    const res = await call('POST', '/v1/leaders/mara/objectives', {
      form: 'new', title: '修正する', owner: 'leader:mara', goal_id: 'none', quest: 'misc',
      no_goal_reason: 'one-off chore',
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(repo.getObjective(res.body.id).title, '修正する');
  } finally { await svc.close(); }
});

test('15 create_hash matches Python for integral floats (wire 1.0) and ints (wire 1)', async () => {
  const { svc, repo, fresh } = await serve();
  try {
    // A JS number literal 1.0 is 1. canonicalJson renders the
    // Python float only when the wire paths mark it a float; with
    // no wire paths (a direct in-memory caller) an integral JS
    // number renders as the int JSON.stringify emits on the wire
    // (Python parses wire `1` as int), and never as 1.0.
    assert.equal(canonicalJson({ effort: 1.0 }, floatPathsFromJsonText('{"effort":1.0}')), '{"effort": 1.0}');
    assert.equal(canonicalJson({ effort: 1.0 }), '{"effort": 1}');
    assert.equal(canonicalJson({ effort: 1.5 }), '{"effort": 1.5}');
    const pyFloatHash = sha256Hex('{"effort": 1.0, "form": "routine", "id": "mara/RF1", "quest": "misc", "title": "Float effort request"}');
    const pyIntHash = sha256Hex('{"effort": 1, "form": "routine", "id": "mara/RF2", "quest": "misc", "title": "Int effort request"}');
    // Objectives as the Python service would have stamped them.
    fresh('mara/RF1', { form: 'routine', quest: 'misc', extra: { create_hash: pyFloatHash } });
    fresh('mara/RF2', { form: 'routine', quest: 'misc', extra: { create_hash: pyIntHash } });

    const rawPost = async (raw, key) => {
      const res = await fetch(`${svc.baseUrl}/v1/leaders/mara/objectives`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json', Authorization: `Bearer ${ROUTINE}`,
          'Idempotency-Key': key,
        },
        body: raw,
      });
      return { status: res.status, body: await res.json() };
    };
    const rev = repo.revision;
    const floatReplay = await rawPost('{"id":"mara/RF1","form":"routine","title":"Float effort request","quest":"misc","effort":1.0}', 'rf1');
    assert.equal(floatReplay.status, 200, JSON.stringify(floatReplay.body));
    assert.equal(floatReplay.body.id, 'mara/RF1');
    const intReplay = await rawPost('{"id":"mara/RF2","form":"routine","title":"Int effort request","quest":"misc","effort":1}', 'rf2');
    assert.equal(intReplay.status, 200, JSON.stringify(intReplay.body));
    assert.equal(repo.revision, rev);

    // New creations stamp the Python hash of the wire lexemes, nested too.
    const created = await rawPost('{"id":"mara/RF3","form":"routine","title":"Nested float request","quest":"misc","effort":1.0,"meta":{"score":2.0}}', 'rf3');
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(repo.getObjective('mara/RF3').extra.create_hash,
      sha256Hex('{"effort": 1.0, "form": "routine", "id": "mara/RF3", "meta": {"score": 2.0}, "quest": "misc", "title": "Nested float request"}'));
    const createdInt = await rawPost('{"id":"mara/RF4","form":"routine","title":"Nested int request","quest":"misc","effort":1}', 'rf4');
    assert.equal(createdInt.status, 201, JSON.stringify(createdInt.body));
    assert.equal(repo.getObjective('mara/RF4').extra.create_hash,
      sha256Hex('{"effort": 1, "form": "routine", "id": "mara/RF4", "quest": "misc", "title": "Nested int request"}'));

    // Cross-type replay is a different Python payload: float-created
    // then int-submitted (and vice versa) must conflict, not replay.
    // Python hashes 1 and 1.0 differently, so wire type governs.
    const floatCreated = await rawPost('{"id":"mara/RF5","form":"routine","title":"Cross type request","quest":"misc","effort":1.0}', 'rf5');
    assert.equal(floatCreated.status, 201, JSON.stringify(floatCreated.body));
    const revCross = repo.revision;
    const floatSameReplay = await rawPost('{"id":"mara/RF5","form":"routine","title":"Cross type request","quest":"misc","effort":1.0}', 'rf5-replay');
    assert.equal(floatSameReplay.status, 200, JSON.stringify(floatSameReplay.body));
    assert.equal(repo.revision, revCross);
    const floatToInt = await rawPost('{"id":"mara/RF5","form":"routine","title":"Cross type request","quest":"misc","effort":1}', 'rf5-int');
    assertRefused(floatToInt, 409, 'payload_conflict', 'id');
    assert.equal(repo.revision, revCross);
    // Same Idempotency-Key with the other lexeme conflicts at the
    // HTTP layer too (Python hashes the parsed body), never a
    // cached 200.
    const floatSameKeyInt = await rawPost('{"id":"mara/RF5","form":"routine","title":"Cross type request","quest":"misc","effort":1}', 'rf5');
    assertRefused(floatSameKeyInt, 409, 'payload_conflict', 'Idempotency-Key');
    assert.equal(repo.revision, revCross);

    const intCreated = await rawPost('{"id":"mara/RF6","form":"routine","title":"Cross type int request","quest":"misc","effort":1}', 'rf6');
    assert.equal(intCreated.status, 201, JSON.stringify(intCreated.body));
    const revCross2 = repo.revision;
    const intSameReplay = await rawPost('{"id":"mara/RF6","form":"routine","title":"Cross type int request","quest":"misc","effort":1}', 'rf6-replay');
    assert.equal(intSameReplay.status, 200, JSON.stringify(intSameReplay.body));
    assert.equal(repo.revision, revCross2);
    const intToFloat = await rawPost('{"id":"mara/RF6","form":"routine","title":"Cross type int request","quest":"misc","effort":1.0}', 'rf6-float');
    assertRefused(intToFloat, 409, 'payload_conflict', 'id');
    assert.equal(repo.revision, revCross2);

    // Nested numbers are wire-typed too.
    const nestedCreated = await rawPost('{"id":"mara/RF7","form":"routine","title":"Nested cross request","quest":"misc","meta":{"score":2.0}}', 'rf7');
    assert.equal(nestedCreated.status, 201, JSON.stringify(nestedCreated.body));
    const revCross3 = repo.revision;
    const nestedCross = await rawPost('{"id":"mara/RF7","form":"routine","title":"Nested cross request","quest":"misc","meta":{"score":2}}', 'rf7-int');
    assertRefused(nestedCross, 409, 'payload_conflict', 'id');
    assert.equal(repo.revision, revCross3);

    // Seeded Python-stamped records: cross-type replay conflicts too.
    const seededCross = await rawPost('{"id":"mara/RF1","form":"routine","title":"Float effort request","quest":"misc","effort":1}', 'rf1-int');
    assertRefused(seededCross, 409, 'payload_conflict', 'id');
    const seededCross2 = await rawPost('{"id":"mara/RF2","form":"routine","title":"Int effort request","quest":"misc","effort":1.0}', 'rf2-float');
    // Same value, different lexeme: still a conflict.
    assertRefused(seededCross2, 409, 'payload_conflict', 'id');

    // Direct in-memory routine insert with explicit wire float paths:
    // float-created replayed as int conflicts; same wire type replays.
    const clock = new FixedClock(CLOCK_ISO);
    const rbody = { id: 'mara/RF8', form: 'routine', title: 'Direct cross request', quest: 'misc', effort: 1 };
    const floatPaths = floatPathsFromJsonText('{"effort":1.0}');
    const [ds1, , dcreated1] = repo.atomic(() => insertRoutineObjective(repo, clock, 'mara', rbody, null, { floatPaths }));
    assert.equal(ds1, 201);
    assert.equal(dcreated1, true);
    const [ds2, , dcreated2] = repo.atomic(() => insertRoutineObjective(repo, clock, 'mara', rbody, null, { floatPaths }));
    assert.equal(ds2, 200);
    assert.equal(dcreated2, false);
    assert.throws(
      () => repo.atomic(() => insertRoutineObjective(repo, clock, 'mara', rbody, null, { floatPaths: new Set() })),
      (e) => e.status === 409 && e.code === 'payload_conflict' && e.field === 'id',
    );

    // Direct in-memory submissions carry no wire lexemes. An
    // in-memory {effort: 1} is the int payload Python sees on the
    // wire, so it must NOT replay a wire-float (1.0) creation —
    // through the handler or insertRoutineObjective alike — while
    // the same submission with wire float paths replays. And an
    // in-memory creation stamps the int hash: wire-int replays,
    // wire-float conflicts.
    const handlers = createServeLifecycleHandlers(repo, clock);
    const directBody = { id: 'mara/RF9', form: 'routine', title: 'Direct handler cross request', quest: 'misc', effort: 1 };
    const [hs1] = repo.atomic(() => handlers.createObjective({
      params: { l: 'mara' }, body: { ...directBody }, token: { session: 'claude:s3' },
      floatPaths: floatPathsFromJsonText('{"effort":1.0}'),
    }));
    assert.equal(hs1, 201);
    const revDirect = repo.revision;
    assert.throws(
      () => repo.atomic(() => handlers.createObjective({
        params: { l: 'mara' }, body: { ...directBody }, token: { session: 'claude:s3' },
      })),
      (e) => e.status === 409 && e.code === 'payload_conflict' && e.field === 'id',
    );
    assert.equal(repo.revision, revDirect);
    const [hs2] = repo.atomic(() => handlers.createObjective({
      params: { l: 'mara' }, body: { ...directBody }, token: { session: 'claude:s3' },
      floatPaths: floatPathsFromJsonText('{"effort":1.0}'),
    }));
    assert.equal(hs2, 200);
    assert.equal(repo.revision, revDirect);
    assert.throws(
      () => repo.atomic(() => insertRoutineObjective(repo, clock, 'mara', { ...directBody }, null)),
      (e) => e.status === 409 && e.code === 'payload_conflict' && e.field === 'id',
    );
    assert.equal(repo.revision, revDirect);

    const [ds9] = repo.atomic(() => insertRoutineObjective(repo, clock, 'mara',
      { id: 'mara/RF10', form: 'routine', title: 'Direct int request', quest: 'misc', effort: 1 }, null));
    assert.equal(ds9, 201);
    assert.equal(repo.getObjective('mara/RF10').extra.create_hash,
      sha256Hex('{"effort": 1, "form": "routine", "id": "mara/RF10", "quest": "misc", "title": "Direct int request"}'));
    const [ds10, , dcreated10] = repo.atomic(() => insertRoutineObjective(repo, clock, 'mara',
      { id: 'mara/RF10', form: 'routine', title: 'Direct int request', quest: 'misc', effort: 1 }, null,
      { floatPaths: floatPathsFromJsonText('{"effort":1}') }));
    assert.equal(ds10, 200);
    assert.equal(dcreated10, false);
    assert.throws(
      () => repo.atomic(() => insertRoutineObjective(repo, clock, 'mara',
        { id: 'mara/RF10', form: 'routine', title: 'Direct int request', quest: 'misc', effort: 1 }, null,
        { floatPaths: floatPathsFromJsonText('{"effort":1.0}') })),
      (e) => e.status === 409 && e.code === 'payload_conflict' && e.field === 'id',
    );
  } finally { await svc.close(); }
});

test('16 duplicate JSON keys are last-wins; unsafe integers keep distinct wire identity', async () => {
  const { svc, repo } = await serve();
  try {
    // Python json.loads keeps the last duplicate key: a float marker
    // from an earlier occurrence must not survive a later int (and
    // vice versa), at any depth.
    assert.equal(canonicalJson({ effort: 1 }, floatPathsFromJsonText('{"effort":1.0,"effort":1}')), '{"effort": 1}');
    assert.equal(canonicalJson({ effort: 1 }, floatPathsFromJsonText('{"effort":1,"effort":1.0}')), '{"effort": 1.0}');
    assert.equal(canonicalJson({ meta: { score: 2 } }, floatPathsFromJsonText('{"meta":{"score":2.0},"meta":{"score":2}}')), '{"meta": {"score": 2}}');
    assert.equal(canonicalJson({ meta: { score: 2 } }, floatPathsFromJsonText('{"meta":{"score":2},"meta":{"score":2.0}}')), '{"meta": {"score": 2.0}}');
    assert.equal(canonicalJson({ meta: 1 }, floatPathsFromJsonText('{"meta":{"score":2.0},"meta":1}')), '{"meta": 1}');
    // Integers beyond Number.MAX_SAFE_INTEGER collapse under
    // JSON.parse; the wire lexeme keeps the Python payloads apart.
    assert.equal(
      canonicalJson({ effort: JSON.parse('9007199254740993') }, floatPathsFromJsonText('{"effort":9007199254740993}')),
      '{"effort": 9007199254740993}');
    assert.equal(
      canonicalJson({ effort: JSON.parse('9007199254740992') }, floatPathsFromJsonText('{"effort":9007199254740992}')),
      '{"effort": 9007199254740992}');
    assert.equal(
      canonicalJson({ meta: [JSON.parse('-9007199254740993')] }, floatPathsFromJsonText('{"meta":[-9007199254740993]}')),
      '{"meta": [-9007199254740993]}');

    // The wire parser itself keeps Python value semantics: unsafe
    // integers are exact BigInts (values, not just hashes), safe
    // integers stay Numbers, floats stay Numbers, duplicate keys
    // are last-wins at every depth (including escaped spellings),
    // and "__proto__" is an ordinary own property.
    assert.equal(parseJsonText('{"effort":9007199254740993}').effort, 9007199254740993n);
    assert.equal(parseJsonText('{"effort":9007199254740992}').effort, 9007199254740992n);
    assert.notEqual(parseJsonText('{"effort":9007199254740993}').effort, parseJsonText('{"effort":9007199254740992}').effort);
    assert.equal(parseJsonText('{"effort":1000000000000000000000000000001}').effort, 1000000000000000000000000000001n);
    assert.equal(parseJsonText('{"effort":-0}').effort, 0);
    assert.equal(parseJsonText('{"effort":42}').effort, 42);
    assert.equal(parseJsonText('{"effort":1.0}').effort, 1);
    assert.equal(parseJsonText('{"effort":1.0,"effort":9007199254740993}').effort, 9007199254740993n);
    assert.equal(parseJsonText('{"effort":9007199254740993,"eff\\u006frt":1.0}').effort, 1);
    assert.equal(parseJsonText('{"meta":{"score":2.0},"meta":{"score":9007199254740993}}').meta.score, 9007199254740993n);
    assert.deepEqual(parseJsonText('{"meta":[1,9007199254740993]}').meta, [1, 9007199254740993n]);
    const protoBody = parseJsonText('{"__proto__":{"polluted":true}}');
    assert.deepEqual(Object.keys(protoBody), ['__proto__']);
    assert.equal({}.polluted, undefined);
    assert.equal(stringifyJson({ effort: 9007199254740993n, meta: [1n + 9007199254740992n] }), '{"effort":9007199254740993,"meta":[9007199254740993]}');
    assert.equal(stringifyJson({ a: undefined, b: 1 }), '{"b":1}');
    assert.throws(() => parseJsonText('{"a":}'), /position/);
    assert.throws(() => parseJsonText('{"a":01}'), /position/);

    // The SQLite store round-trips the exact digits on disk too:
    // written once, read back after close/reopen as the same BigInt.
    const dbDir = mkdtempSync(join(tmpdir(), 'quest-bigint-'));
    try {
      const dbPath = join(dbDir, 'store.db');
      const direct = new SqliteRepository(dbPath);
      direct.upsertObjective(fullObjective('mara/OBIG', 'mara', { extra: { effort: 9007199254740993n } }));
      direct.close();
      const reopened = new SqliteRepository(dbPath);
      assert.equal(reopened.getObjective('mara/OBIG').extra.effort, 9007199254740993n);
      reopened.close();
    } finally { rmSync(dbDir, { recursive: true, force: true }); }

    const rawPost = async (raw, key) => {
      const res = await fetch(`${svc.baseUrl}/v1/leaders/mara/objectives`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json', Authorization: `Bearer ${ROUTINE}`,
          'Idempotency-Key': key,
        },
        body: raw,
      });
      const text = await res.text();
      return { status: res.status, body: text ? JSON.parse(text) : null, text };
    };

    // Float-created, then a duplicate-key body whose final effort is
    // the int 1: Python hashes the int and conflicts, by create hash
    // under a fresh key and by cached response under the same key.
    const dupBase = '"id":"mara/RF11","form":"routine","title":"Duplicate key request","quest":"misc"';
    const created = await rawPost(`{${dupBase},"effort":1.0}`, 'rf11');
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const rev = repo.revision;
    assertRefused(await rawPost(`{${dupBase},"effort":1.0,"effort":1}`, 'rf11-dup'), 409, 'payload_conflict', 'id');
    assert.equal(repo.revision, rev);
    assertRefused(await rawPost(`{${dupBase},"effort":1.0,"effort":1}`, 'rf11'), 409, 'payload_conflict', 'Idempotency-Key');
    assert.equal(repo.revision, rev);
    // The exact float payload still replays.
    const replay = await rawPost(`{${dupBase},"effort":1.0}`, 'rf11-replay');
    assert.equal(replay.status, 200, JSON.stringify(replay.body));
    assert.equal(repo.revision, rev);

    // Large integers that collapse to one JS Number are distinct
    // Python payloads: the neighbour value conflicts both ways.
    const bigBase = '"id":"mara/RF12","form":"routine","title":"Big int request","quest":"misc"';
    const bigCreated = await rawPost(`{${bigBase},"effort":9007199254740992}`, 'rf12');
    assert.equal(bigCreated.status, 201, JSON.stringify(bigCreated.body));
    assert.equal(repo.getObjective('mara/RF12').extra.create_hash,
      sha256Hex('{"effort": 9007199254740992, "form": "routine", "id": "mara/RF12", "quest": "misc", "title": "Big int request"}'));
    const revBig = repo.revision;
    assertRefused(await rawPost(`{${bigBase},"effort":9007199254740993}`, 'rf12-next'), 409, 'payload_conflict', 'id');
    assert.equal(repo.revision, revBig);
    assertRefused(await rawPost(`{${bigBase},"effort":9007199254740993}`, 'rf12'), 409, 'payload_conflict', 'Idempotency-Key');
    assert.equal(repo.revision, revBig);
    const bigReplay = await rawPost(`{${bigBase},"effort":9007199254740992}`, 'rf12-replay');
    assert.equal(bigReplay.status, 200, JSON.stringify(bigReplay.body));
    assert.equal(repo.revision, revBig);

    // The wire identity is the VALUE, not only the hash: a creation
    // with ...93 must answer and persist ...93 exactly (Python int),
    // never the collapsed JS Number ...92, and a duplicate-key body
    // whose final occurrence is ...93 creates that value, replays
    // against plain ...93 and conflicts against ...92.
    const big93Base = '"id":"mara/RF13","form":"routine","title":"Big int exact request","quest":"misc"';
    const exactCreated = await rawPost(`{${big93Base},"effort":9007199254740993}`, 'rf13');
    assert.equal(exactCreated.status, 201, exactCreated.text);
    assert.ok(exactCreated.text.includes('"effort":9007199254740993'), exactCreated.text);
    assert.equal(repo.getObjective('mara/RF13').extra.effort, 9007199254740993n);
    const revExact = repo.revision;
    assert.equal((await rawPost(`{${big93Base},"effort":9007199254740993}`, 'rf13-replay')).status, 200);
    assertRefused(await rawPost(`{${big93Base},"effort":9007199254740992}`, 'rf13-next'), 409, 'payload_conflict', 'id');
    assertRefused(await rawPost(`{${big93Base},"effort":9007199254740992}`, 'rf13'), 409, 'payload_conflict', 'Idempotency-Key');
    assert.equal(repo.revision, revExact);

    const dupBigBase = '"id":"mara/RF14","form":"routine","title":"Dup big int request","quest":"misc"';
    const dupBigCreated = await rawPost(`{${dupBigBase},"effort":9007199254740992,"effort":9007199254740993}`, 'rf14');
    assert.equal(dupBigCreated.status, 201, dupBigCreated.text);
    assert.ok(dupBigCreated.text.includes('"effort":9007199254740993'), dupBigCreated.text);
    assert.equal(repo.getObjective('mara/RF14').extra.effort, 9007199254740993n);
    const revDupBig = repo.revision;
    assert.equal((await rawPost(`{${dupBigBase},"effort":9007199254740993}`, 'rf14-replay')).status, 200);
    assertRefused(await rawPost(`{${dupBigBase},"effort":9007199254740992}`, 'rf14-next'), 409, 'payload_conflict', 'id');
    assertRefused(await rawPost(`{${dupBigBase},"effort":9007199254740992}`, 'rf14'), 409, 'payload_conflict', 'Idempotency-Key');
    assert.equal(repo.revision, revDupBig);
  } finally { await svc.close(); }
});

test('17 duplicate-key and unsafe-integer identity on routine, SQLite and direct surfaces', async () => {
  // The two blocking replay shapes — a duplicate key whose final
  // occurrence is an int after an earlier float, and neighbour
  // integers beyond Number.MAX_SAFE_INTEGER — must conflict (never
  // replay) on every create surface, while the exact wire payload
  // still replays. Test 16 covers form=routine over HTTP on the
  // memory store; this scenario covers form=routine over HTTP, a
  // SQLite-backed serve store across close/reopen, and the direct
  // handler / insertRoutineObjective surfaces fed JSON.parse'd
  // bodies (exactly how a JS caller would submit raw JSON today).
  const { svc, repo } = await serve();
  try {
    const post = (raw, key, token = ROUTINE) => svc.request('POST', '/v1/leaders/mara/objectives', {
      token, headers: { 'Idempotency-Key': key }, rawBody: raw,
    });

    // form=routine over HTTP: dup float->int conflicts by create
    // hash under a fresh key and by cached response under the same
    // key; the exact float payload replays.
    const rBase = '{"id":"mara/RT1","form":"routine","title":"Routine dup request","quest":"misc"';
    assert.equal((await post(`${rBase},"effort":1.0}`, 'rt1')).status, 201);
    const revR = repo.revision;
    assertRefused(await post(`${rBase},"effort":1.0,"effort":1}`, 'rt1-dup'), 409, 'payload_conflict', 'id');
    assertRefused(await post(`${rBase},"effort":1.0,"effort":1}`, 'rt1'), 409, 'payload_conflict', 'Idempotency-Key');
    assert.equal(repo.revision, revR);
    assert.equal((await post(`${rBase},"effort":1.0}`, 'rt1-replay')).status, 200);
    assert.equal(repo.revision, revR);

    // form=routine neighbour big ints conflict the same way, and
    // the persisted value keeps the exact wire digits.
    const rbBase = '{"id":"mara/RT2","form":"routine","title":"Routine big request","quest":"misc"';
    assert.equal((await post(`${rbBase},"effort":9007199254740993}`, 'rt2')).status, 201);
    assert.equal(repo.getObjective('mara/RT2').extra.effort, 9007199254740993n);
    assertRefused(await post(`${rbBase},"effort":9007199254740992}`, 'rt2-next'), 409, 'payload_conflict', 'id');
    assertRefused(await post(`${rbBase},"effort":9007199254740992}`, 'rt2'), 409, 'payload_conflict', 'Idempotency-Key');
    assert.equal((await post(`${rbBase},"effort":9007199254740993}`, 'rt2-replay')).status, 200);
  } finally { await svc.close(); }

  // SQLite-backed serve store: the same conflicts hold over HTTP,
  // and after close/reopen the persisted create_hash and BigInt
  // value still replay the exact payload and refuse the neighbour.
  const dbDir = mkdtempSync(join(tmpdir(), 'quest-wire-'));
  try {
    const dbPath = join(dbDir, 'store.db');
    const sqliteRepo = new SqliteRepository(dbPath);
    const sqliteSvc = await startService({ mode: 'serve', repo: sqliteRepo });
    seed(sqliteRepo);
    try {
      const post = (raw, key) => sqliteSvc.request('POST', '/v1/leaders/mara/objectives', {
        token: ROUTINE, headers: { 'Idempotency-Key': key }, rawBody: raw,
      });
      const sBase = '{"id":"mara/RS1","form":"routine","title":"Sqlite dup request","quest":"misc"';
      assert.equal((await post(`${sBase},"effort":1.0}`, 'rs1')).status, 201);
      assertRefused(await post(`${sBase},"effort":1.0,"effort":1}`, 'rs1-dup'), 409, 'payload_conflict', 'id');
      assertRefused(await post(`${sBase},"effort":1.0,"effort":1}`, 'rs1'), 409, 'payload_conflict', 'Idempotency-Key');
      const sbBase = '{"id":"mara/RS2","form":"routine","title":"Sqlite big request","quest":"misc"';
      const created = await post(`${sbBase},"effort":9007199254740993}`, 'rs2');
      assert.equal(created.status, 201, created.text);
      assert.ok(created.text.includes('"effort":9007199254740993'), created.text);
      assertRefused(await post(`${sbBase},"effort":9007199254740992}`, 'rs2-next'), 409, 'payload_conflict', 'id');
    } finally { await sqliteSvc.close(); }
    sqliteRepo.close();

    const reopened = new SqliteRepository(dbPath);
    assert.equal(reopened.getObjective('mara/RS2').extra.effort, 9007199254740993n);
    const reopenedSvc = await startService({ mode: 'serve', repo: reopened });
    try {
      const post = (raw, key) => reopenedSvc.request('POST', '/v1/leaders/mara/objectives', {
        token: ROUTINE, headers: { 'Idempotency-Key': key }, rawBody: raw,
      });
      const sbBase = '{"id":"mara/RS2","form":"routine","title":"Sqlite big request","quest":"misc"';
      assert.equal((await post(`${sbBase},"effort":9007199254740993}`, 'rs2-replay')).status, 200);
      assertRefused(await post(`${sbBase},"effort":9007199254740992}`, 'rs2-next2'), 409, 'payload_conflict', 'id');
      assertRefused(await post(`${sbBase},"effort":9007199254740992}`, 'rs2'), 409, 'payload_conflict', 'Idempotency-Key');
    } finally { await reopenedSvc.close(); reopened.close(); }
  } finally { rmSync(dbDir, { recursive: true, force: true }); }

  // Direct surfaces with JSON.parse'd bodies: the collapsed Number
  // must not replay a neighbour payload when floatPaths carries
  // the wire lexemes (duplicate keys last-wins).
  const directRepo = new MemoryRepository();
  const clock = new FixedClock(CLOCK_ISO);
  const floatRaw = '{"id":"mara/RD1","form":"routine","title":"Direct dup request","quest":"misc","effort":1.0}';
  const dupRaw = '{"id":"mara/RD1","form":"routine","title":"Direct dup request","quest":"misc","effort":1.0,"effort":1}';
  const [dStatus, , dCreated] = directRepo.atomic(() => insertRoutineObjective(
    directRepo, clock, 'mara', JSON.parse(floatRaw), null,
    { floatPaths: floatPathsFromJsonText(floatRaw) }));
  assert.equal(dStatus, 201);
  assert.equal(dCreated, true);
  const [rStatus, , rCreated] = directRepo.atomic(() => insertRoutineObjective(
    directRepo, clock, 'mara', JSON.parse(floatRaw), null,
    { floatPaths: floatPathsFromJsonText(floatRaw) }));
  assert.equal(rStatus, 200);
  assert.equal(rCreated, false);
  assert.throws(() => directRepo.atomic(() => insertRoutineObjective(
    directRepo, clock, 'mara', JSON.parse(dupRaw), null,
    { floatPaths: floatPathsFromJsonText(dupRaw) })),
    (e) => e.status === 409 && e.code === 'payload_conflict');

  const big92Raw = '{"id":"mara/RD2","form":"routine","title":"Direct big request","quest":"misc","effort":9007199254740992}';
  const big93Raw = '{"id":"mara/RD2","form":"routine","title":"Direct big request","quest":"misc","effort":9007199254740993}';
  directRepo.atomic(() => insertRoutineObjective(
    directRepo, clock, 'mara', JSON.parse(big92Raw), null,
    { floatPaths: floatPathsFromJsonText(big92Raw) }));
  assert.throws(() => directRepo.atomic(() => insertRoutineObjective(
    directRepo, clock, 'mara', JSON.parse(big93Raw), null,
    { floatPaths: floatPathsFromJsonText(big93Raw) })),
    (e) => e.status === 409 && e.code === 'payload_conflict');

  // The direct routine path must also persist the exact wire
  // integer, not the neighbour JSON.parse collapsed it to:
  // the hash distinguishes ...92/...93, and so must the stored
  // value, at any depth.
  const big93FreshRaw = '{"id":"mara/RD3","form":"routine","title":"Direct big fresh","quest":"misc","effort":9007199254740993,"meta":{"score":-9007199254740993,"list":[9007199254740993]}}';
  const [bfStatus, bfRec, bfCreated] = directRepo.atomic(() => insertRoutineObjective(
    directRepo, clock, 'mara', JSON.parse(big93FreshRaw), null,
    { floatPaths: floatPathsFromJsonText(big93FreshRaw) }));
  assert.equal(bfStatus, 201);
  assert.equal(bfCreated, true);
  assert.equal(bfRec.extra.effort, 9007199254740993n);
  assert.equal(bfRec.extra.meta.score, -9007199254740993n);
  assert.equal(bfRec.extra.meta.list[0], 9007199254740993n);
  assert.equal(directRepo.getObjective('mara/RD3').extra.effort, 9007199254740993n);
  assert.equal(directRepo.getObjective('mara/RD3').extra.meta.score, -9007199254740993n);

  // The serve lifecycle handler itself, fed a JSON.parse'd
  // duplicate-key body plus its floatPaths, conflicts the same way.
  const handlers = createServeLifecycleHandlers(directRepo, clock);
  const handlerCtx = (raw) => ({
    params: { l: 'mara' }, query: {}, headers: {},
    body: JSON.parse(raw), token: { session: 'claude:s3', scopes: ['request:mara'] },
    floatPaths: floatPathsFromJsonText(raw),
  });
  assert.throws(() => handlers.createObjective(handlerCtx(dupRaw)),
    (e) => e.status === 409 && e.code === 'payload_conflict' && e.field === 'id');
  assert.equal(handlers.createObjective(handlerCtx(floatRaw))[0], 200);
  // A fresh handler-routine creation from a JSON.parse'd body
  // persists the exact wire integer too (via insertRoutineObjective).
  const bigHandlerRaw = '{"id":"mara/RD4","form":"routine","title":"Handler big fresh","quest":"misc","effort":9007199254740993}';
  const [hStatus, hRec] = handlers.createObjective(handlerCtx(bigHandlerRaw));
  assert.equal(hStatus, 201);
  assert.equal(hRec.extra.effort, 9007199254740993n);
  assert.equal(directRepo.getObjective('mara/RD4').extra.effort, 9007199254740993n);
  // canonicalJson under JSON.parse: final duplicate occurrence wins.
  assert.equal(
    canonicalJson(JSON.parse('{"effort":1.0,"effort":1}'), floatPathsFromJsonText('{"effort":1.0,"effort":1}')),
    '{"effort": 1}');
  assert.equal(
    canonicalJson(JSON.parse('{"effort":9007199254740993}'), floatPathsFromJsonText('{"effort":9007199254740993}')),
    '{"effort": 9007199254740993}');
});

test('18 direct handler new/child/leftover/update surfaces persist exact big ints from JSON.parsed bodies', () => {
  // Test 17 proved the routine/request direct surface persists the
  // recorded wire lexeme. The other direct handler surfaces fed a
  // JSON.parse'd body (collapsed Number) plus its floatPaths must
  // persist the same exact integer on create (new/child/leftover)
  // and on update, never the rounded neighbour.
  const repo = new MemoryRepository();
  const clock = new FixedClock(CLOCK_ISO);
  const handlers = createServeLifecycleHandlers(repo, clock);
  const ctxFor = (raw, params) => ({
    params, query: {}, headers: {},
    body: JSON.parse(raw), token: { session: 'claude:s3', scopes: ['write:mara'] },
    floatPaths: floatPathsFromJsonText(raw),
  });

  const rawNew = '{"form":"new","title":"Direct new big","quest":"misc","effort":9007199254740993}';
  const [s1, rec1] = handlers.createObjective(ctxFor(rawNew, { l: 'mara' }));
  assert.equal(s1, 201);
  assert.equal(rec1.extra.effort, 9007199254740993n);
  assert.equal(repo.getObjective(rec1.id).extra.effort, 9007199254740993n);

  const rawChild = `{"form":"child","title":"Direct child big","parent":"${rec1.id}","meta":{"score":9007199254740993}}`;
  const [s2, rec2] = handlers.createObjective(ctxFor(rawChild, { l: 'mara' }));
  assert.equal(s2, 201);
  assert.equal(rec2.extra.meta.score, 9007199254740993n);
  assert.equal(repo.getObjective(rec2.id).extra.meta.score, 9007199254740993n);

  const rawLeftover = `{"form":"leftover","title":"Direct leftover big","parent":"${rec1.id}","effort":9007199254740993}`;
  const [s3, rec3] = handlers.createObjective(ctxFor(rawLeftover, { l: 'mara' }));
  assert.equal(s3, 201);
  assert.equal(rec3.extra.effort, 9007199254740993n);
  assert.equal(repo.getObjective(rec3.id).extra.effort, 9007199254740993n);

  const rawUpdate = '{"effort":9007199254740993,"meta":{"score":-9007199254740993}}';
  const [s4, rec4] = handlers.updateObjective(ctxFor(rawUpdate, { l: 'mara', id: rec1.id }));
  assert.equal(s4, 200);
  assert.equal(rec4.extra.effort, 9007199254740993n);
  assert.equal(rec4.extra.meta.score, -9007199254740993n);
  assert.equal(repo.getObjective(rec1.id).extra.effort, 9007199254740993n);
  assert.equal(repo.getObjective(rec1.id).extra.meta.score, -9007199254740993n);
});

test('19 canonical keys sort by Unicode code point (Python sort_keys), routine replay', async () => {
  const { svc, repo, fresh } = await serve();
  try {
    // Python json.dumps(..., sort_keys=True) orders strings by code
    // point: U+E000 (57344) before U+10000 (65536). JavaScript's
    // default sort orders UTF-16 code units, where the surrogate
    // pair for U+10000 starts at U+D800 and would come first.
    assert.equal(
      canonicalJson(parseJsonText('{"meta":{"\ue000":3,"\u{10000}":4}}')),
      '{"meta": {"\\ue000": 3, "\\ud800\\udc00": 4}}',
    );
    // Python fixtures: json.dumps(body, sort_keys=True) + sha256.
    const pyRequestHash = 'f1b1eb303dce55d1ce10c72672816f633e4d803db69dab85be3f1c8b7de7d033';
    const pyRoutineHash = '0e564701c4cd7f5670fe71faf6a9231782e8a288ef3cfe9bfa6dd56a05267f69';
    assert.equal(
      sha256Hex('{"form": "routine", "id": "mara/RU1", "quest": "misc", "title": "Unicode keys request", "\\ue000": 1, "\\ud800\\udc00": 2}'),
      pyRequestHash,
    );
    // Objectives as the Python service would have stamped them.
    fresh('mara/RU1', { form: 'routine', quest: 'misc', extra: { create_hash: pyRequestHash } });
    fresh('mara/RU2', { form: 'routine', quest: 'misc', extra: { create_hash: pyRoutineHash } });

    const rawPost = async (raw, key) => {
      const res = await fetch(`${svc.baseUrl}/v1/leaders/mara/objectives`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json', Authorization: `Bearer ${ROUTINE}`,
          'Idempotency-Key': key,
        },
        body: raw,
      });
      return { status: res.status, body: await res.json() };
    };
    const rev = repo.revision;
    const replay = await rawPost(
      '{"id":"mara/RU1","form":"routine","title":"Unicode keys request","quest":"misc","\ue000":1,"\u{10000}":2}',
      'ru1',
    );
    assert.equal(replay.status, 200, JSON.stringify(replay.body));
    assert.equal(replay.body.id, 'mara/RU1');
    assert.equal(repo.revision, rev);

    // A fresh Node creation stamps the Python (code-point) hash.
    const created = await rawPost(
      '{"id":"mara/RU3","form":"routine","title":"Unicode keys request","quest":"misc","\ue000":1,"\u{10000}":2}',
      'ru3',
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(repo.getObjective('mara/RU3').extra.create_hash,
      sha256Hex('{"form": "routine", "id": "mara/RU3", "quest": "misc", "title": "Unicode keys request", "\\ue000": 1, "\\ud800\\udc00": 2}'));
    assert.equal(repo.getObjective('mara/RU3').extra['\ue000'], 1);
    assert.equal(repo.getObjective('mara/RU3').extra['\u{10000}'], 2);

    // The routine surface replays a Python-stamped hash too, nested
    // supplementary keys included, instead of answering 409.
    const clock = new FixedClock(CLOCK_ISO);
    const routineBody = parseJsonText(
      '{"id":"mara/RU2","form":"routine","title":"Unicode routine","quest":"misc","meta":{"\ue000":3,"\u{10000}":4},"\ue000":1,"\u{10000}":2}',
    );
    const [status, , createdFlag] = repo.atomic(
      () => insertRoutineObjective(repo, clock, 'mara', routineBody, null),
    );
    assert.equal(status, 200);
    assert.equal(createdFlag, false);
  } finally {
    await svc.close();
  }
});

test('20 objective creation preserves a __proto__ extra key as own data, prototype unchanged', async () => {
  const { svc, repo } = await serve();
  try {
    const rawPost = async (raw, key) => {
      const res = await fetch(`${svc.baseUrl}/v1/leaders/mara/objectives`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json', Authorization: `Bearer ${ROUTINE}`,
          'Idempotency-Key': key,
        },
        body: raw,
      });
      const text = await res.text();
      return { status: res.status, body: text ? JSON.parse(text) : null, text };
    };
    const raw = '{"id":"mara/RP1","form":"routine","title":"Proto key request","quest":"misc","__proto__":{"polluted":"yes"}}';
    const created = await rawPost(raw, 'rp1');
    assert.equal(created.status, 201, JSON.stringify(created.body));
    // Response carries the key as data, verbatim.
    assert.ok(created.text.includes('"__proto__":{"polluted":"yes"}'), created.text);
    assert.equal(Object.getPrototypeOf(created.body.extra), Object.prototype);
    assert.equal({}.polluted, undefined);

    // Persisted record: own data property, prototype untouched.
    const stored = repo.getObjective('mara/RP1');
    assert.ok(Object.prototype.hasOwnProperty.call(stored.extra, '__proto__'));
    assert.deepEqual(stored.extra['__proto__'], { polluted: 'yes' });
    assert.equal(Object.getPrototypeOf(stored.extra), Object.prototype);
    assert.equal(Object.getPrototypeOf(stored), Object.prototype);
    assert.equal({}.polluted, undefined);

    // Replay of the same payload finds the same record (the hash
    // includes the key) and still carries it.
    const replay = await rawPost(raw, 'rp1-replay');
    assert.equal(replay.status, 200, JSON.stringify(replay.body));
    assert.ok(Object.prototype.hasOwnProperty.call(replay.body.extra, '__proto__'));

    // The SQLite store round-trips it as own data too.
    const dbDir = mkdtempSync(join(tmpdir(), 'quest-proto-'));
    try {
      const dbPath = join(dbDir, 'store.db');
      const direct = new SqliteRepository(dbPath);
      direct.upsertObjective(stored);
      direct.close();
      const reopened = new SqliteRepository(dbPath);
      const round = reopened.getObjective('mara/RP1');
      assert.ok(Object.prototype.hasOwnProperty.call(round.extra, '__proto__'));
      assert.deepEqual(round.extra['__proto__'], { polluted: 'yes' });
      assert.equal(Object.getPrototypeOf(round.extra), Object.prototype);
      reopened.close();
    } finally { rmSync(dbDir, { recursive: true, force: true }); }
    assert.equal({}.polluted, undefined);

    // The same merge path on update preserves a replacement value.
    const handlers = createServeLifecycleHandlers(repo, new FixedClock(CLOCK_ISO));
    const [updStatus, updated] = handlers.updateObjective({
      params: { l: 'mara', id: 'mara/RP1' }, query: {}, headers: {},
      body: parseJsonText('{"__proto__":{"polluted":"updated"}}'),
      token: { session: 'claude:s3', scopes: ['write:mara'] },
    });
    assert.equal(updStatus, 200);
    assert.ok(Object.prototype.hasOwnProperty.call(updated.extra, '__proto__'));
    assert.deepEqual(updated.extra['__proto__'], { polluted: 'updated' });
    assert.equal(Object.getPrototypeOf(updated.extra), Object.prototype);
    assert.deepEqual(repo.getObjective('mara/RP1').extra['__proto__'], { polluted: 'updated' });
    assert.equal({}.polluted, undefined);
  } finally {
    await svc.close();
  }
});

for (const [kind, fields] of [
  ['goals', { owner_quote: 'build it', source: 'owner' }],
  ['quests', { goal_id: 'mara/G1' }],
]) {
  test(kind + ' retain __proto__ as ordinary creation data', async () => {
    const { svc, repo, call } = await serve();
    try {
      const res = await call('POST', '/v1/leaders/mara/' + kind,
        { ...fields, title: 'Extra field', ['__proto__']: { marker: true } });
      assert.equal(res.status, 201);
      const stored = kind === 'goals' ? repo.getGoal(res.body.id) : repo.getQuest(res.body.id);
      for (const { extra } of [res.body, stored]) {
        assert.ok(Object.hasOwn(extra, '__proto__'));
        assert.deepEqual(extra['__proto__'], { marker: true });
        assert.equal(Object.getPrototypeOf(extra), Object.prototype);
      }
    } finally { await svc.close(); }
  });
}

test('overflow exponents survive objective response and SQLite restart', async () => {
  const { svc, repo } = await serve();
  const dir = mkdtempSync(join(tmpdir(), 'quest-exponents-'));
  const db = join(dir, 'store.db');
  try {
    const res = await fetch(svc.baseUrl + '/v1/leaders/mara/objectives', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + ROUTINE,
        'Idempotency-Key': 'overflow' },
      body: '{"id":"mara/EXP","form":"routine","quest":"misc","title":"Range","bounds":[-1e400,1e400]}',
    });
    assert.equal(res.status, 201);
    const body = await res.json();
    const store = new SqliteRepository(db);
    try { store.upsertObjective(repo.getObjective(body.id)); } finally { store.close(); }
    const reopened = new SqliteRepository(db);
    try {
      assert.deepEqual([body.extra.bounds, reopened.getObjective(body.id).extra.bounds],
        [[-Infinity, Infinity], [-Infinity, Infinity]]);
    } finally { reopened.close(); }
  } finally {
    await svc.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('legacy asked_at values cannot break objective lists or poison updates', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'quest-asked-'));
  const repo = new SqliteRepository(join(dir, 'store.db'));
  const svc = await startService({ mode: 'serve', repo });
  try {
    seed(repo);
    const warn = t.mock.method(console, 'warn', () => {});
    const pt = '2026-12-29 07:10 PT';
    const iso = '2026-12-29T07:10:00-08:00';
    // Bypass current writes to simulate a store from before the fix.
    const inject = repo._conn.prepare("UPDATE objectives SET record=json_set(record,'$.asked_at',?) WHERE id=?");
    inject.run(pt, 'mara/O1');
    inject.run(pt, 'mara/O2');
    inject.run('unknown', 'mara/O3');
    const path = '/v1/leaders/mara/objectives';
    for (let i = 0; i < 2; i++) {
      const res = await svc.request('GET', path, { token: WRITE });
      assert.equal(res.status, 200);
      const values = Object.fromEntries(res.body.items.map(o => [o.id, o.asked_at]));
      assert.deepEqual(values, { 'mara/O1': iso, 'mara/O2': iso, 'mara/O3': null, 'mara/O4': null });
    }
    assert.equal(warn.mock.callCount(), 1);
    const update = (asked_at, version) => svc.request('POST', path + '/mara/O1/update', {
      token: WRITE, headers: { 'Idempotency-Key': 'update-' + version, 'If-Match': String(version) },
      body: { asked_at },
    });
    const saved = await update('2026-07-01 07:10 PT', 1);
    assert.equal(saved.status, 200);
    const raw = () => repo._conn.prepare("SELECT record FROM objectives WHERE id='mara/O1'").get().record;
    assert.equal(JSON.parse(raw()).asked_at, '2026-07-01T07:10:00-07:00');
    assertRefused(await update('unknown', 2), 422, 'validation_failed', 'asked_at');
    assert.equal(JSON.parse(raw()).version, 2);
  } finally {
    await svc.close();
    repo.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// NOT-1789 repair: the owner update must enforce a presented If-Match
// inside its transaction for every patch, not only lead-bearing ones.
// Knowledge ingest writes a replacement knowledge_uploads array under
// If-Match; two writers that read the same version must not both
// succeed, or the later array silently overwrites the earlier
// registration while its caller was told success.
test('updateObjective enforces a presented If-Match inside the transaction (stale replacement cannot overwrite)', () => {
  const repo = new MemoryRepository();
  seed(repo);
  const handlers = createServeLifecycleHandlers(repo, new FixedClock(CLOCK_ISO));
  const update = (uploads, ifMatch) => handlers.updateObjective({
    params: { l: 'mara', id: 'mara/O1' }, query: {},
    headers: ifMatch == null ? {} : { 'if-match': String(ifMatch) },
    body: { knowledge_uploads: uploads },
    token: { session: 'claude:s1', scopes: ['write:mara'] },
  });
  const first = [{ name: 'writer-one.csv', size: 10, at: CLOCK_ISO }];
  const [status, saved] = update(first, 1);
  assert.equal(status, 200);
  assert.equal(saved.version, 2);
  assert.deepEqual(repo.getObjective('mara/O1').extra.knowledge_uploads, first);

  // A second writer holding the same version-1 read sends its own
  // replacement array. If-Match enforcement must refuse it inside
  // the transaction and leave writer one's registration intact.
  const stale = [{ name: 'writer-two.csv', size: 20, at: CLOCK_ISO }];
  assert.throws(() => update(stale, 1), (e) => {
    assert.equal(e.status, 409);
    assert.equal(e.code, 'version_conflict');
    assert.equal(e.field, 'If-Match');
    return true;
  });
  const after = repo.getObjective('mara/O1');
  assert.equal(after.version, 2, 'stale writer stored nothing');
  assert.deepEqual(after.extra.knowledge_uploads, first, 'first registration survives the stale replacement');

  // The same writer at the current version still commits.
  const [retryStatus, retried] = update([...first, ...stale], 2);
  assert.equal(retryStatus, 200);
  assert.equal(retried.version, 3);
  assert.deepEqual(repo.getObjective('mara/O1').extra.knowledge_uploads, [...first, ...stale]);
});

// NOT-1932: a quest round-trips its why, finish line, date and recorded
// owner yes, plus stance links with one line of position each. Stance
// text itself stays in the knowledge store: an entry carrying text is
// refused and stored nothing. Legacy seeded quests without the new
// fields stay usable with no migration.
test('21 NOT-1932 quest why, finish line, date, owner yes and stance links round-trip', async () => {
  const { svc, repo, call } = await serve();
  try {
    const created = await call('POST', '/v1/leaders/mara/quests', {
      goal_id: 'mara/G1', title: 'Why quest', why: 'agents keep losing context',
      done_when: 'a fresh reader can plan from the quest alone', by: '2026-03-01',
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const qid = created.body.id;
    assert.equal(created.body.why, 'agents keep losing context');
    assert.equal(created.body.done_when, 'a fresh reader can plan from the quest alone');
    assert.equal(created.body.by, '2026-03-01');
    assert.equal(created.body.owner_yes ?? null, null, 'no owner yes recorded yet');
    assert.deepEqual(created.body.stances ?? [], []);
    assert.equal(created.body.state, 'active');

    const yes = await call('POST', `/v1/leaders/mara/quests/${qid}/update`, {
      owner_yes: { answer: 'Yes, build it', source: 'owner chat' },
    }, { version: repo.getQuest(qid).version });
    assert.equal(yes.status, 200, JSON.stringify(yes.body));
    assert.equal(yes.body.owner_yes.answer, 'Yes, build it');
    assert.equal(yes.body.owner_yes.source, 'owner chat');
    assert.ok(String(yes.body.owner_yes.at).startsWith('2026-01-15'), 'server stamps the yes');
    assert.equal(yes.body.state, 'active', 'recording the yes changes no state');
    assert.equal(yes.body.why, 'agents keep losing context', 'why survives the yes write');

    const stances = [
      { link: 'knowledge:stances/context-loss', position: 'context loss is the main failure' },
      { link: 'knowledge:stances/clarify-first', position: 'clarify before work starts' },
    ];
    const withStances = await call('POST', `/v1/leaders/mara/quests/${qid}/update`, { stances },
      { version: repo.getQuest(qid).version });
    assert.equal(withStances.status, 200, JSON.stringify(withStances.body));
    assert.deepEqual(withStances.body.stances, stances);

    const edited = await call('POST', `/v1/leaders/mara/quests/${qid}/update`, {
      stances: [
        { link: 'knowledge:stances/context-loss', position: 'context loss, measured weekly' },
        stances[1],
      ],
    }, { version: repo.getQuest(qid).version });
    assert.equal(edited.status, 200, JSON.stringify(edited.body));
    assert.deepEqual(edited.body.stances, [
      { link: 'knowledge:stances/context-loss', position: 'context loss, measured weekly' },
      stances[1],
    ], 'editing one stance leaves the other intact');

    // Stance text stays in the knowledge store: a text-carrying entry
    // is refused and the stored stances are unchanged.
    const rev = repo.revision;
    assertRefused(await call('POST', `/v1/leaders/mara/quests/${qid}/update`, {
      stances: [{ link: 'knowledge:stances/context-loss', position: 'x', text: 'the full stance text' }],
    }, { version: repo.getQuest(qid).version }), 422, 'validation_failed');
    assert.equal(repo.revision, rev);
    assert.deepEqual(repo.getQuest(qid).stances, edited.body.stances);

    // A legacy quest seeded without the new fields is still listed and
    // accepts the same writes with no migration or re-approval.
    const legacy = repo.getQuest('mara/G1/Q2');
    assert.equal(legacy.state, 'active');
    const legacyUpdated = await call('POST', '/v1/leaders/mara/quests/mara/G1/Q2/update', {
      why: 'drafted for a quest that predates why',
    }, { version: legacy.version });
    assert.equal(legacyUpdated.status, 200, JSON.stringify(legacyUpdated.body));
    assert.equal(legacyUpdated.body.why, 'drafted for a quest that predates why');
    assert.equal(legacyUpdated.body.state, 'active');
  } finally { await svc.close(); }
});

// NOT-1932: pause needs a reason and resume clears it; dropping needs
// the owner-agreed reason and leaves open objectives alone; the owner
// word reopens a closed quest. Distinct outcomes read back.
test('22 NOT-1932 quest pause/resume, drop with owner agreement, and owner reopen', async () => {
  const { svc, repo, call } = await serve();
  try {
    const qid = 'mara/G1/Q1';
    // Pause without a reason is refused and stores nothing.
    let rev = repo.revision;
    assertRefused(await call('POST', `/v1/leaders/mara/quests/${qid}/update`, { state: 'paused' },
      { version: repo.getQuest(qid).version }), 422, 'validation_failed', 'pause_reason');
    assert.equal(repo.revision, rev);
    assert.equal(repo.getQuest(qid).state, 'active');

    const paused = await call('POST', `/v1/leaders/mara/quests/${qid}/update`,
      { state: 'paused', pause_reason: 'waiting on the owner pastoral care slot' },
      { version: repo.getQuest(qid).version });
    assert.equal(paused.status, 200, JSON.stringify(paused.body));
    assert.equal(paused.body.state, 'paused');
    assert.equal(paused.body.pause_reason, 'waiting on the owner pastoral care slot');

    const resumed = await call('POST', `/v1/leaders/mara/quests/${qid}/update`, { state: 'active' },
      { version: repo.getQuest(qid).version });
    assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
    assert.equal(resumed.body.state, 'active');
    assert.equal(resumed.body.pause_reason, null, 'resume clears the pause reason');

    // Drop needs a reason agreed with the owner (quote + source).
    rev = repo.revision;
    assertRefused(await call('POST', `/v1/leaders/mara/quests/${qid}/close`,
      { outcome: 'dropped', reason: 'superseded by the new quest' },
      { version: repo.getQuest(qid).version }), 422, 'owner_quote_required', 'owner_quote');
    assert.equal(repo.revision, rev);

    // mara/O1 is still open on Q1: dropping succeeds and does not
    // touch the objective.
    const dropped = await call('POST', `/v1/leaders/mara/quests/${qid}/close`, {
      outcome: 'dropped', reason: 'superseded by the new quest',
      owner_quote: 'drop it, the new quest covers it', source: 'owner chat',
    }, { version: repo.getQuest(qid).version });
    assert.equal(dropped.status, 200, JSON.stringify(dropped.body));
    assert.equal(dropped.body.state, 'dropped');
    assert.equal(dropped.body.outcome, 'dropped');
    assert.equal(dropped.body.drop_reason, 'superseded by the new quest');
    assert.equal(repo.getObjective('mara/O1').status, 'active', 'open objective unchanged by the drop');

    // Reopening is the owner word: silent reopen is refused, the
    // recorded word reopens and clears the drop outcome.
    assertRefused(await call('POST', `/v1/leaders/mara/quests/${qid}/update`, { state: 'active' },
      { version: repo.getQuest(qid).version }), 422, 'owner_quote_required', 'owner_quote');
    const reopened = await call('POST', `/v1/leaders/mara/quests/${qid}/update`, {
      state: 'active', owner_quote: 'bring it back', source: 'owner chat',
    }, { version: repo.getQuest(qid).version });
    assert.equal(reopened.status, 200, JSON.stringify(reopened.body));
    assert.equal(reopened.body.state, 'active');
    assert.equal(reopened.body.outcome, null);
    assert.equal(reopened.body.drop_reason, null);
  } finally { await svc.close(); }
});

// NOT-1932 stance-specific proof: this test writes only stances, so
// its first stance assertion is the failure point before the fix
// (no earlier why/owner-yes assertion can mask it). Two open
// stances round-trip with one link and one line of position each;
// editing one leaves the other intact; stance text stays in the
// knowledge store and is refused here.
test('23 NOT-1932 stance links round-trip and edit independently', async () => {
  const { svc, repo, call } = await serve();
  try {
    const qid = 'mara/G1/Q2';
    const stances = [
      { link: 'knowledge:stances/context-loss', position: 'context loss is the main failure' },
      { link: 'knowledge:stances/clarify-first', position: 'clarify before work starts' },
    ];
    const written = await call('POST', `/v1/leaders/mara/quests/${qid}/update`, { stances },
      { version: repo.getQuest(qid).version });
    assert.equal(written.status, 200, JSON.stringify(written.body));
    assert.deepEqual(written.body.stances, stances,
      'two stance links with one line of position each round-trip');

    const edited = await call('POST', `/v1/leaders/mara/quests/${qid}/update`, {
      stances: [
        { link: 'knowledge:stances/context-loss', position: 'context loss, measured weekly' },
        stances[1],
      ],
    }, { version: repo.getQuest(qid).version });
    assert.equal(edited.status, 200, JSON.stringify(edited.body));
    assert.deepEqual(edited.body.stances, [
      { link: 'knowledge:stances/context-loss', position: 'context loss, measured weekly' },
      stances[1],
    ], 'editing one stance leaves the other intact');

    const rev = repo.revision;
    assertRefused(await call('POST', `/v1/leaders/mara/quests/${qid}/update`, {
      stances: [{ link: 'knowledge:stances/context-loss', position: 'x', text: 'the full stance text' }],
    }, { version: repo.getQuest(qid).version }), 422, 'validation_failed');
    assert.equal(repo.revision, rev, 'text-carrying stance stores nothing');
    assert.deepEqual(repo.getQuest(qid).stances, edited.body.stances,
      'stance text stays in the knowledge store, not on the quest');
  } finally { await svc.close(); }
});

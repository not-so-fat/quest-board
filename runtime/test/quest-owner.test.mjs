// NOT-1689: a different lead chat can finish the same Objective.
//
// The leader (not the chat) owns every Quest under one credential. A
// chat is a plain label; `lead` on the Quest is only a routing hint:
// a live lead routes /work and admission to that chat, an empty lead
// or a lead whose chat the existing board Sessions lifecycle confirms
// ended routes to the leader's main session (takeover, logged in
// Quest history even when the label is unchanged). Holds, resource
// exclusion and independent worker result ingestion are unchanged,
// and run-end / Dealer / stall sources stay pending on the Objective
// until recorded by stable source id (replays and failed records do
// not duplicate or lose them).
// Run: timeout 300 node --test runtime/test/quest-owner.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FixedClock } from '../src/clock.mjs';
import { startService } from '../src/harness.mjs';
import { MemoryRepository } from '../src/repository.mjs';
import { SqliteRepository } from '../src/sqlite_repository.mjs';
import { serveGetBoard } from '../src/work.mjs';
import { journalModel, needsCount } from '../src/board-journal.mjs';
import { validateSnapshot } from '../src/board-snapshot.mjs';
import { createBoardServer } from '../src/board-server.mjs';

const NOW = '2026-01-20T12:00:00-08:00';
const CHAT_A = 'claude:chat-a';
const CHAT_B = 'claude:chat-b';
const CHAT_C = 'claude:chat-c';
const OLD_CHAT = 'claude:old-lead';
const MAIN = 'claude:main-1';
const SHARED = 't-shared-personal'; // write+read personal, no session bound
const FOREIGN = 't-foreign-jin'; // write+read jin only
const SIGNALS = 't-signals-only';

function fullObjective(oid, over = {}) {
  return {
    id: oid, leader: 'personal', title: `Title ${oid}`, label: null,
    owner: 'leader:personal', session: OLD_CHAT, raised_in: OLD_CHAT,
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

async function setup(repoArg = null) {
  const svc = await startService({
    mode: 'serve', clock: new FixedClock(NOW), ...(repoArg ? { repo: repoArg } : {}),
  });
  const repo = svc.repo;
  const tok = (id, secret, leader, scopes, session = null) => repo.putToken({
    id, leader, label: id, scopes, session, run: null, revoked: false,
    _secret: secret, created_at: NOW, version: 1,
  });
  tok('tok-shared', SHARED, 'personal', ['write:personal', 'read:personal']);
  tok('tok-foreign', FOREIGN, 'jin', ['write:jin', 'read:jin']);
  tok('tok-signals', SIGNALS, null, ['signals']);
  repo.upsertGoal({
    id: 'personal/G1', leader: 'personal', title: 'Personal goal', why: null,
    priority: 1, review_date: null, state: 'active', banner: null, color: null,
    version: 1, extra: {},
  });
  let n = 0;
  const call = async (method, path, body = null, { token = SHARED, version = null } = {}) => {
    n += 1;
    const headers = {};
    if (method !== 'GET') headers['Idempotency-Key'] = `qo-${n}`;
    if (version != null) headers['If-Match'] = String(version);
    return svc.request(method, path, { body, token, headers });
  };
  const signal = (kind, key, body, leader = 'personal') => repo.putSignal({
    kind, key, leader, body, observed_at: NOW, version: 1, extra: {},
  });
  const addQuest = (lead, over = {}) => repo.upsertQuest({
    id: 'personal/G1/Q1', leader: 'personal', goal_id: 'personal/G1',
    title: 'Personal quest', summary: null, state: 'active',
    done_when: 'done line', by: '2026-02-01', done: null,
    lead, version: 1, extra: {}, ...over,
  });
  const workAs = async (session) => {
    const res = await call('GET', `/v1/leaders/personal/work?session=${encodeURIComponent(session)}`);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body;
  };
  const candIds = (w) => w.candidates.map((c) => c.objective_id);
  const questHistory = (qid = 'personal/G1/Q1') => repo.getQuest(qid)?.extra?.history ?? [];
  const takeovers = (qid) => questHistory(qid).filter((h) => h.action === 'takeover');
  const setLead = (lead, { session = CHAT_A, version, token = SHARED } = {}) =>
    call('POST', '/v1/leaders/personal/quests/personal/G1/Q1/update',
      { lead, session }, { token, version });
  return { svc, repo, call, signal, addQuest, workAs, candIds, questHistory, takeovers, setLead };
}

function mainLive(h) {
  h.signal('session', MAIN, { state: 'live', main: true });
}

test('race: two lead writes at one quest version — one wins, other 409; reread and change; both labels in history; foreign leader rejected', async () => {
  const h = await setup();
  try {
    mainLive(h);
    h.signal('session', CHAT_A, { state: 'live' });
    h.signal('session', CHAT_B, { state: 'live' });
    h.signal('session', CHAT_C, { state: 'live' });
    h.addQuest(CHAT_A);
    const q0 = h.repo.getQuest('personal/G1/Q1');
    assert.equal(q0.lead, CHAT_A);
    assert.equal(q0.version, 1);

    // The repository conditional write itself refuses a stale version
    // without mutating (single conditional write per full Quest ID).
    const staleRec = structuredClone(q0);
    staleRec.lead = CHAT_B;
    assert.equal(h.repo.conditionalUpsertQuest(staleRec, 99), null);
    assert.equal(h.repo.getQuest('personal/G1/Q1').lead, CHAT_A);

    // Race two writes at version 1: exactly one succeeds, the loser
    // gets 409 version_conflict; last successful write wins.
    const [r1, r2] = await Promise.all([
      h.setLead(CHAT_B, { session: CHAT_B, version: 1 }),
      h.setLead(CHAT_C, { session: CHAT_C, version: 1 }),
    ]);
    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 409], JSON.stringify([r1.body, r2.body]));
    const loser = r1.status === 409 ? r1 : r2;
    assert.equal(loser.body.code, 'version_conflict');
    const winnerLead = r1.status === 200 ? CHAT_B : CHAT_C;
    const winner = r1.status === 200 ? r1 : r2;
    assert.equal(winner.body.lead, winnerLead);
    assert.equal(h.repo.getQuest('personal/G1/Q1').lead, winnerLead);

    // Reread and change the lead again at the fresh version.
    const cur = h.repo.getQuest('personal/G1/Q1');
    const again = await h.setLead(CHAT_A, { session: CHAT_A, version: cur.version });
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(again.body.lead, CHAT_A);

    // Both successful labels are preserved in Quest history, in order;
    // the refused race write left no history entry.
    const changes = h.questHistory().filter((e) => e.action === 'lead_change');
    assert.deepEqual(changes.map((e) => e.to), [winnerLead, CHAT_A]);
    assert.equal(changes[0].from, CHAT_A);

    // A foreign leader's credential cannot set this Quest's lead.
    const rev = h.repo.revision;
    const foreign = await h.setLead(CHAT_B, {
      session: CHAT_B, version: h.repo.getQuest('personal/G1/Q1').version, token: FOREIGN,
    });
    assert.ok([403, 404].includes(foreign.status), JSON.stringify(foreign.body));
    assert.equal(h.repo.revision, rev, 'foreign write mutates nothing');
    assert.equal(h.repo.getQuest('personal/G1/Q1').lead, CHAT_A);

    // Malformed lead labels are refused without mutation.
    const bad = await h.setLead('no-colon-here', {
      version: h.repo.getQuest('personal/G1/Q1').version,
    });
    assert.equal(bad.status, 422, JSON.stringify(bad.body));
    assert.equal(h.repo.getQuest('personal/G1/Q1').lead, CHAT_A);
  } finally { await h.svc.close(); }
});

test('switch live leads mid-run: /work selects only the current lead, holds unchanged, main gets no duplicate work or second launch', async () => {
  const h = await setup();
  try {
    mainLive(h);
    for (const s of [CHAT_A, CHAT_B]) h.signal('session', s, { state: 'live' });
    h.addQuest(CHAT_A);
    h.repo.upsertObjective(fullObjective('personal/O-run', {
      session: CHAT_A, raised_in: CHAT_A, keys: ['k-run'], title: 'Mid-run objective',
    }));
    h.repo.upsertObjective(fullObjective('personal/O-held', {
      session: CHAT_A, raised_in: CHAT_A, status: 'hold', keys: ['k-held'], title: 'Held objective',
    }));

    // Lead A sees its eligible work; B and main do not (no duplicate
    // work for main while a live lead exists).
    assert.ok(h.candIds(await h.workAs(CHAT_A)).includes('personal/O-run'));
    assert.ok(!h.candIds(await h.workAs(CHAT_B)).includes('personal/O-run'));
    assert.ok(!h.candIds(await h.workAs(MAIN)).includes('personal/O-run'), 'main gets no duplicate while lead A is live');

    // A launches the worker; the attempt is accepted with a run.
    const att = await h.call('POST', '/v1/leaders/personal/objectives/personal/O-run/attempts',
      { session: CHAT_A }, { version: h.repo.getObjective('personal/O-run').version });
    assert.equal(att.status, 201, JSON.stringify(att.body));
    const aid = att.body.id;
    const acc = await h.call('POST', `/v1/leaders/personal/objectives/personal/O-run/attempts/${aid}/accept`,
      { run: 'run-mid-1', session: CHAT_A },
      { version: h.repo.getAttempt(aid).version });
    assert.equal(acc.status, 200, JSON.stringify(acc.body));

    // Switch the lead A -> B mid-run.
    const sw = await h.setLead(CHAT_B, {
      session: CHAT_B, version: h.repo.getQuest('personal/G1/Q1').version,
    });
    assert.equal(sw.status, 200, JSON.stringify(sw.body));

    // Only the current lead's /work selects the objective (blocked
    // in-flight for B, invisible entirely for A and for main).
    const wB = await h.workAs(CHAT_B);
    assert.ok(!h.candIds(wB).includes('personal/O-run'));
    assert.ok(wB.blocked.some((b) => b.objective_id === 'personal/O-run'), 'current lead sees the in-flight objective blocked');
    const wA = await h.workAs(CHAT_A);
    assert.ok(!h.candIds(wA).includes('personal/O-run'));
    assert.ok(!wA.blocked.some((b) => b.objective_id === 'personal/O-run'), 'old lead no longer selects it');
    const wM = await h.workAs(MAIN);
    assert.ok(!h.candIds(wM).includes('personal/O-run'), 'main gets no duplicate work after the switch');
    assert.ok(!wM.blocked.some((b) => b.objective_id === 'personal/O-run'));

    // Neither the new lead nor main can launch a second attempt: the
    // unresolved accepted attempt refuses both, by name (NOT-1984:
    // dispatch is not gated by lead/session).
    const secondB = await h.call('POST', '/v1/leaders/personal/objectives/personal/O-run/attempts',
      { session: CHAT_B }, { version: h.repo.getObjective('personal/O-run').version });
    assert.equal(secondB.status, 409, JSON.stringify(secondB.body));
    assert.equal(secondB.body.code, 'attempt_unresolved');
    assert.ok(secondB.body.message.includes(aid), secondB.body.message);
    const secondM = await h.call('POST', '/v1/leaders/personal/objectives/personal/O-run/attempts',
      { session: MAIN }, { version: h.repo.getObjective('personal/O-run').version });
    assert.equal(secondM.status, 409, JSON.stringify(secondM.body));
    assert.equal(secondM.body.code, 'attempt_unresolved');
    assert.ok(secondM.body.message.includes(aid), secondM.body.message);
    assert.ok(!secondM.body.message.includes('belongs to session'), secondM.body.message);
    assert.equal(h.repo.listAttempts('personal/O-run').length, 1, 'exactly one launch');

    // Holds remain unchanged under the new lead.
    assert.ok(wB.blocked.some((b) => b.objective_id === 'personal/O-held'
      && b.reasons.some((r) => r.includes('on hold'))));
    const heldClaim = await h.call('POST', '/v1/leaders/personal/objectives/personal/O-held/claim',
      { session: CHAT_B }, { version: h.repo.getObjective('personal/O-held').version });
    assert.equal(heldClaim.status, 422, JSON.stringify(heldClaim.body));
    assert.equal(heldClaim.body.code, 'on_hold');
    assert.equal(h.repo.getObjective('personal/O-held').status, 'hold');
    assert.equal(h.repo.getClaim('k-held'), null, 'hold took no claim');

    // Closing the current lead's chat leaves the work in place: the
    // fresh eligible objective now routes to main (blocked in-flight
    // objective visible to main as blocked, never as fresh work).
    h.repo.upsertObjective(fullObjective('personal/O-fresh', {
      session: CHAT_B, raised_in: CHAT_B, keys: ['k-fresh'], title: 'Fresh after close',
    }));
    h.signal('session', CHAT_B, { state: 'ended' });
    const wM2 = await h.workAs(MAIN);
    assert.ok(h.candIds(wM2).includes('personal/O-fresh'), 'main fallback sees fresh work once the lead chat ended');
    assert.ok(!h.candIds(wM2).includes('personal/O-run'));
    assert.ok(!h.candIds(await h.workAs(CHAT_B)).includes('personal/O-fresh'), 'ended chat no longer selects work');
  } finally { await h.svc.close(); }
});

// One takeover sub-scenario against a fresh service. `kind` gives the
// lead routing situation; `source` is which pending source main must
// settle/dispatch without opening the old chat.
async function takeoverScenario(kind, source) {
  const h = await setup();
  try {
    mainLive(h);
    if (kind === 'ended') {
      h.addQuest(OLD_CHAT);
      h.signal('session', OLD_CHAT, { state: 'ended' }); // board Sessions lifecycle: chat ended
    } else {
      h.addQuest(null); // empty lead
    }
    h.signal('session', CHAT_B, { state: 'live' });
    const qid = 'personal/G1/Q1';

    if (source === 'eligible') {
      h.repo.upsertObjective(fullObjective('personal/O-eligible', {
        keys: ['k-eligible'], title: 'Eligible takeover work',
      }));
      const w = await h.workAs(MAIN);
      assert.ok(h.candIds(w).includes('personal/O-eligible'), 'main sees eligible work via fallback');
      assert.ok(!h.candIds(await h.workAs(CHAT_B)).includes('personal/O-eligible'), 'non-main live chat gets no fallback work');
      const att = await h.call('POST', '/v1/leaders/personal/objectives/personal/O-eligible/attempts',
        { session: MAIN }, { version: h.repo.getObjective('personal/O-eligible').version });
      assert.equal(att.status, 201, JSON.stringify(att.body));
      assert.equal(h.repo.listAttempts('personal/O-eligible').length, 1, 'main dispatched the worker');
      // No second launch from main.
      const again = await h.call('POST', '/v1/leaders/personal/objectives/personal/O-eligible/attempts',
        { session: MAIN }, { version: h.repo.getObjective('personal/O-eligible').version });
      assert.equal(again.status, 409, JSON.stringify(again.body));
      assert.equal(h.repo.listAttempts('personal/O-eligible').length, 1);
    } else if (source === 'run_end') {
      const oid = 'personal/O-runend';
      const run = 'run-takeover-1';
      h.repo.upsertObjective(fullObjective(oid, { keys: ['k-runend'], title: 'Run-end takeover work' }));
      h.repo.upsertAttempt({
        id: `${oid}/A1`, objective_id: oid, leader: 'personal', kind: 'manual',
        state: 'accepted', run, version: 1, created_at: NOW, updated_at: NOW, extra: {},
      });
      // Independent worker result ingestion (no lead/session gate).
      h.repo.putResult({
        run, leader: 'personal',
        result: {
          schema: 'agent-result/1', run, status: 'complete',
          summary: 'worker finished', ledger: oid, outcome: 'done',
        },
        received_at: NOW, revision: 1,
      });
      const end = await h.call('POST', `/v1/leaders/personal/objectives/${oid}/run-end`,
        { run, state: 'complete' }, { token: SIGNALS, version: h.repo.getObjective(oid).version });
      assert.equal(end.status, 200, JSON.stringify(end.body));
      // Pending survives repeated main reads until main records it.
      for (let i = 0; i < 2; i += 1) {
        const w = await h.workAs(MAIN);
        assert.ok(w.returned.some((o) => o.id === oid), 'main sees the returned run end (read does not consume)');
      }
      assert.ok(!(await h.workAs(CHAT_B)).returned.some((o) => o.id === oid));
      const rec = await h.call('POST', `/v1/leaders/personal/objectives/${oid}/record`,
        { source: run, session: MAIN }, { version: h.repo.getObjective(oid).version });
      assert.equal(rec.status, 200, JSON.stringify(rec.body));
      assert.equal(rec.body.status, 'done', 'main settles the original attempt once');
      // Replay: still exactly one recorded source and one takeover.
      const rec2 = await h.call('POST', `/v1/leaders/personal/objectives/${oid}/record`,
        { source: run, session: MAIN }, { version: h.repo.getObjective(oid).version });
      assert.equal(rec2.status, 200, JSON.stringify(rec2.body));
      assert.deepEqual(h.repo.getObjective(oid).extra.recorded_sources, [run]);
    } else { // dealer
      const oid = 'personal/O-dealer';
      h.repo.upsertObjective(fullObjective(oid, {
        status: 'review', dealer_issue: 'NOT-777', title: 'Dealer takeover work',
      }));
      h.signal('dealer-issue', 'NOT-777', { state: 'done' });
      const w = await h.workAs(MAIN);
      assert.ok(h.candIds(w).includes(oid)
        || w.returned.some((o) => o.id === oid), 'main sees the Dealer return via fallback');
      const rec = await h.call('POST', `/v1/leaders/personal/objectives/${oid}/record`,
        { source: 'NOT-777', status: 'done', session: MAIN },
        { version: h.repo.getObjective(oid).version });
      assert.equal(rec.status, 200, JSON.stringify(rec.body));
      assert.equal(rec.body.status, 'done', 'main settles the Dealer return');
      assert.deepEqual(h.repo.getObjective(oid).extra.recorded_sources, ['NOT-777']);
    }

    // Takeover is logged in Quest history even though the label was
    // never changed, exactly once.
    const tos = h.takeovers(qid);
    assert.equal(tos.length, 1, `takeover logged once: ${JSON.stringify(h.questHistory())}`);
    assert.equal(tos[0].by, MAIN);
    assert.equal(tos[0].lead, kind === 'ended' ? OLD_CHAT : null);
    assert.equal(h.repo.getQuest(qid).lead, kind === 'ended' ? OLD_CHAT : null,
      'label stays unchanged through takeover');
    const evs = h.repo.listEvents().filter((e) => e.type === 'quest.takeover' && e.entity_id === qid);
    assert.equal(evs.length, 1, 'takeover event recorded once');

    // Main may set itself as lead afterwards (label change is a
    // separate, conditional, history-recorded write).
    const self = await h.setLead(MAIN, {
      session: MAIN, version: h.repo.getQuest(qid).version,
    });
    assert.equal(self.status, 200, JSON.stringify(self.body));
    assert.equal(h.repo.getQuest(qid).lead, MAIN);
  } finally { await h.svc.close(); }
}

test('ended_lead_main_starts_work: ended lead routes run end, Dealer return and eligible work to main', async () => {
  for (const source of ['run_end', 'dealer', 'eligible']) {
    await takeoverScenario('ended', source);
  }
});

test('empty_lead_main_starts_work: empty lead routes run end, Dealer return and eligible work to main', async () => {
  for (const source of ['run_end', 'dealer', 'eligible']) {
    await takeoverScenario('empty', source);
  }
});

test('pending sources survive reads, reopened sqlite and a failed record; replaying each source records once and wakes the dependent once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'quest-owner-'));
  const runScenario = async (makeRepo, reopen) => {
    let h = await setup(makeRepo());
    let repo = h.repo;
    try {
      mainLive(h);
      h.signal('session', CHAT_A, { state: 'live' });
      h.addQuest(CHAT_A);
      const oid = 'personal/O-src';
      const run = 'run-ci-1';
      h.repo.upsertObjective(fullObjective(oid, {
        session: CHAT_A, raised_in: CHAT_A, keys: ['k-src'], title: 'Source objective',
      }));
      h.repo.upsertObjective(fullObjective('personal/O-dep', {
        session: CHAT_A, raised_in: CHAT_A, quest: 'personal/G1/Q1',
        depends_on: [oid], title: 'Dependent objective',
      }));
      h.repo.upsertAttempt({
        id: `${oid}/A1`, objective_id: oid, leader: 'personal', kind: 'manual',
        state: 'accepted', run, version: 1, created_at: NOW, updated_at: NOW, extra: {},
      });
      // Independent worker ingestion, then a stall-style run end,
      // replayed twice: the run-end source is recorded once.
      h.repo.putResult({
        run, leader: 'personal',
        result: {
          schema: 'agent-result/1', run, status: 'complete',
          summary: 'source done', ledger: oid, outcome: 'done',
        },
        received_at: NOW, revision: 1,
      });
      for (let i = 0; i < 2; i += 1) {
        const end = await h.call('POST', `/v1/leaders/personal/objectives/${oid}/run-end`,
          { run, state: 'complete' }, { token: SIGNALS, version: h.repo.getObjective(oid).version });
        assert.equal(end.status, 200, JSON.stringify(end.body));
      }
      const runEndEvidence = h.repo.listObjectiveEvents(oid, 'evidence')
        .filter((e) => String(e.body).includes(`run-end ${run}:`));
      assert.equal(runEndEvidence.length, 1, 'replayed run end recorded once');

      // Pending survives repeated /work reads and a reopen (sqlite).
      assert.ok((await h.workAs(CHAT_A)).returned.some((o) => o.id === oid));
      assert.ok((await h.workAs(CHAT_A)).returned.some((o) => o.id === oid));
      if (reopen) {
        await h.svc.close();
        repo.close();
        h = await setup(makeRepo(true));
        repo = h.repo;
        assert.equal(h.repo.getObjective(oid).status, 'review', 'pending survives reopen');
        assert.ok((await h.workAs(CHAT_A)).returned.some((o) => o.id === oid), 'pending still returned after reopen');
      }

      // A failed record leaves the pending source in place; retry wins.
      repo.failNextCommit = true;
      const failed = await h.call('POST', `/v1/leaders/personal/objectives/${oid}/record`,
        { source: run, session: CHAT_A }, { version: h.repo.getObjective(oid).version });
      assert.equal(failed.status, 503, JSON.stringify(failed.body));
      assert.equal(h.repo.getObjective(oid).status, 'review', 'failure does not consume pending');
      assert.deepEqual(h.repo.getObjective(oid).extra.recorded_sources ?? [], []);

      // Retry, then replay twice more: one record per source.
      for (let i = 0; i < 3; i += 1) {
        const rec = await h.call('POST', `/v1/leaders/personal/objectives/${oid}/record`,
          { source: run, session: CHAT_A }, { version: h.repo.getObjective(oid).version });
        assert.equal(rec.status, 200, JSON.stringify(rec.body));
        assert.equal(rec.body.status, 'done');
      }
      assert.deepEqual(h.repo.getObjective(oid).extra.recorded_sources, [run]);
      const automated = h.repo.listObjectiveEvents(oid, 'evidence')
        .filter((e) => String(e.body).includes(`automated ${run}:`));
      assert.equal(automated.length, 1, 'one evidence record per source');

      // The dependent wakes exactly once in the current lead's work.
      const depWakes = (await h.workAs(CHAT_A)).candidates
        .filter((c) => c.objective_id === 'personal/O-dep');
      assert.equal(depWakes.length, 1, 'one dependent wake');

      // Dealer return source: replayed records still record once.
      const doid = 'personal/O-dealer-ci';
      h.repo.upsertObjective(fullObjective(doid, {
        session: CHAT_A, raised_in: CHAT_A, status: 'review',
        dealer_issue: 'NOT-4242', title: 'Dealer source objective',
      }));
      h.signal('dealer-issue', 'NOT-4242', { state: 'done' });
      for (let i = 0; i < 2; i += 1) {
        const rec = await h.call('POST', `/v1/leaders/personal/objectives/${doid}/record`,
          { source: 'NOT-4242', status: 'done', session: CHAT_A },
          { version: h.repo.getObjective(doid).version });
        assert.equal(rec.status, 200, JSON.stringify(rec.body));
      }
      assert.deepEqual(h.repo.getObjective(doid).extra.recorded_sources, ['NOT-4242']);
    } finally {
      await h.svc.close().catch(() => {});
      try { repo.close?.(); } catch { /* memory repos have no close */ }
    }
  };
  await runScenario(() => new MemoryRepository(), false);
  const dbPath = join(dir, 'quest-owner.db');
  await runScenario(() => new SqliteRepository(dbPath), true);
  rmSync(dir, { recursive: true, force: true });
});

for (const [name, ended] of [
  ['quest_lead_overrides_objective_lead', false],
  ['ended_quest_lead_falls_to_main_despite_live_objective_lead', true],
]) {
  test(name, async () => {
    const h = await setup();
    try {
      mainLive(h);
      h.addQuest(CHAT_A);
      h.signal('session', CHAT_A, { state: 'live' });
      h.signal('session', CHAT_B, { state: 'live' });
      const id = 'personal/O-route';
      const sibling = 'personal/O-sibling';
      for (const oid of [id, sibling]) h.repo.upsertObjective(fullObjective(oid));
      const path = '/v1/leaders/personal/objectives/' + id;
      const update = (lead, version) => h.call('POST', path + '/update', { lead }, { version });
      const saved = await update(CHAT_B, 1);
      assert.equal(saved.status, 200, JSON.stringify(saved.body));
      assert.equal(saved.body.lead, CHAT_B);
      assert.equal((await update(null, 1)).status, 409);
      assert.equal((await update('invalid', 2)).status, 422);
      assert.equal(h.repo.getObjective(id).lead, CHAT_B);
      // NOT-1919: the nonempty Quest lead wins over a live Objective
      // lead; a confirmed-ended Quest lead falls to main, never to the
      // Objective lead. The sibling (no Objective lead) follows the
      // same Quest route in both cases.
      if (ended) h.signal('session', CHAT_A, { state: 'ended' });
      const target = ended ? MAIN : CHAT_A;
      // /work routing is unchanged: only the routed chat sees the
      // Objective as a candidate.
      for (const session of [CHAT_A, CHAT_B, MAIN]) {
        const ids = h.candIds(await h.workAs(session));
        assert.equal(ids.includes(id), session === target);
        assert.equal(ids.includes(sibling), session === target);
      }
      // NOT-1984: dispatch is not gated by the route. On the sibling
      // Objective a non-routed chat's automatic admission succeeds
      // and the Quest lead is untouched.
      const otherChat = target === MAIN ? CHAT_B : MAIN;
      const otherLaunch = await h.call('POST', '/v1/leaders/personal/objectives/' + sibling + '/attempts',
        { session: otherChat }, { version: h.repo.getObjective(sibling).version });
      assert.equal(otherLaunch.status, 201, JSON.stringify(otherLaunch.body));
      assert.equal(h.repo.getQuest('personal/G1/Q1').lead, CHAT_A);
      const launched = await h.call('POST', path + '/attempts', { session: target }, { version: 2 });
      assert.equal(launched.status, 201, JSON.stringify(launched.body));
      // A live Quest-lead launch logs no takeover; the ended-lead main
      // launch is a takeover (label unchanged), logged exactly once.
      assert.equal(h.takeovers().length, ended ? 1 : 0);
      if (ended) {
        assert.equal(h.takeovers()[0].lead, CHAT_A);
        assert.equal(h.repo.getQuest('personal/G1/Q1').lead, CHAT_A);
      }
    } finally { await h.svc.close(); }
  });
}

// ----------------------------------------------------------------
// NOT-1924: board snapshot Quest owner + Sessions state, journal
// row/detail rendering, and the optional Move to a new chat action.
// ----------------------------------------------------------------

test('NOT-1924 snapshot: quest lead_state is running/ended/unknown/unowned from Sessions, legacy extra.lead normalized, refresh recovers', async () => {
  const h = await setup();
  try {
    const STALE = 'claude:stale-chat';
    const STALE_ENDED = 'claude:stale-ended';
    const addQ = (n, lead, extra = {}) => h.repo.upsertQuest({
      id: `personal/G1/Q${n}`, leader: 'personal', goal_id: 'personal/G1',
      title: `Quest ${n}`, summary: null, state: 'active',
      done_when: null, by: null, done: null,
      ...(lead !== undefined ? { lead } : {}),
      version: 1, extra,
    });
    addQ(1, CHAT_A); // live session -> running
    addQ(2, OLD_CHAT); // ended session -> ended
    addQ(3, CHAT_C); // no session signal -> unknown
    addQ(4, null); // unowned
    addQ(5, undefined, { lead: CHAT_B }); // legacy extra.lead, live -> running
    addQ(6, STALE); // stale live session -> unknown (freshness-aware)
    addQ(7, STALE_ENDED); // stale ended session -> ended (confirmed gone)
    addQ(8, null, { lead: CHAT_B }); // explicit null lead: unowned, extra.lead ignored
    h.signal('session', CHAT_A, { state: 'live' });
    h.signal('session', CHAT_B, { state: 'live' });
    h.signal('session', OLD_CHAT, { state: 'ended' });
    h.repo.putSignal({
      kind: 'session', key: STALE, leader: 'personal',
      body: { state: 'live' }, observed_at: '2026-01-20T09:00:00-08:00', version: 1, extra: {},
    });
    h.repo.putSignal({
      kind: 'session', key: STALE_ENDED, leader: 'personal',
      body: { state: 'ended' }, observed_at: '2026-01-20T09:00:00-08:00', version: 1, extra: {},
    });

    const clock = new FixedClock(NOW);
    const [status, board] = serveGetBoard(h.repo, clock, 'personal', undefined);
    assert.equal(status, 200);
    // Additive schema: the richer board still validates as
    // quest-board-snapshot/1.
    validateSnapshot(board);
    const byId = Object.fromEntries(
      board.goals.flatMap((g) => g.quests).map((q) => [q.id, q]),
    );
    assert.deepEqual(
      [byId['personal/G1/Q1'].lead, byId['personal/G1/Q1'].lead_state],
      [CHAT_A, 'running'],
    );
    assert.deepEqual(
      [byId['personal/G1/Q2'].lead, byId['personal/G1/Q2'].lead_state],
      [OLD_CHAT, 'ended'],
    );
    assert.deepEqual(
      [byId['personal/G1/Q3'].lead, byId['personal/G1/Q3'].lead_state],
      [CHAT_C, 'unknown'],
    );
    assert.deepEqual(
      [byId['personal/G1/Q4'].lead, byId['personal/G1/Q4'].lead_state],
      [null, null],
    );
    assert.deepEqual(
      [byId['personal/G1/Q5'].lead, byId['personal/G1/Q5'].lead_state],
      [CHAT_B, 'running'],
      'legacy extra.lead is normalized to the additive lead field',
    );
    assert.equal(byId['personal/G1/Q6'].lead_state, 'unknown', 'stale live session reads unknown, not running');
    assert.equal(byId['personal/G1/Q7'].lead_state, 'ended', 'stale confirmed-ended session still reads ended');
    assert.deepEqual(
      [byId['personal/G1/Q8'].lead, byId['personal/G1/Q8'].lead_state],
      [null, null],
      'explicit null top-level lead is authoritative over legacy extra.lead',
    );

    // Recover on refresh: a fresh live session for the unknown lead
    // (and reviving the ended one) changes the very next read.
    h.signal('session', CHAT_C, { state: 'live' });
    h.signal('session', OLD_CHAT, { state: 'live' });
    const [, board2] = serveGetBoard(h.repo, clock, 'personal', undefined);
    const byId2 = Object.fromEntries(
      board2.goals.flatMap((g) => g.quests).map((q) => [q.id, q]),
    );
    assert.equal(byId2['personal/G1/Q3'].lead_state, 'running', 'unknown recovers to running on refresh');
    assert.equal(byId2['personal/G1/Q2'].lead_state, 'running', 'ended recovers to running on refresh');
  } finally { await h.svc.close(); }
});

test('NOT-1924 conditional board read expires when a live lead signal ages out', async () => {
  const h = await setup();
  try {
    h.repo.upsertQuest({
      id: 'personal/G1/Q9', leader: 'personal', goal_id: 'personal/G1',
      title: 'Expiring lead quest', summary: null, state: 'active',
      done_when: null, by: null, done: null, lead: CHAT_A,
      version: 1, extra: {},
    });
    h.repo.putSignal({
      kind: 'session', key: CHAT_A, leader: 'personal',
      body: { state: 'live' }, observed_at: NOW, version: 1, extra: {},
    });
    const fresh = new FixedClock(NOW);
    const [s1, b1, h1] = serveGetBoard(h.repo, fresh, 'personal', undefined);
    assert.equal(s1, 200);
    const q1 = b1.goals.flatMap((g) => g.quests).find((q) => q.id === 'personal/G1/Q9');
    assert.equal(q1.lead_state, 'running');
    const etag = h1.ETag;
    // Immediate conditional revalidation still answers 304.
    const [s304] = serveGetBoard(h.repo, fresh, 'personal', etag);
    assert.equal(s304, 304);
    // Advance past the signal TTL with no write: a conditional read
    // must revalidate in full and report the lead unknown, never
    // reuse the cached running board via a revision-only 304.
    const aged = new FixedClock('2026-01-20T14:00:00-08:00');
    const [s2, b2, h2] = serveGetBoard(h.repo, aged, 'personal', etag);
    assert.equal(s2, 200, 'conditional board read after lead signal ages out revalidates');
    assert.equal(b2.revision, b1.revision);
    assert.equal(h2.ETag, etag);
    const q2 = b2.goals.flatMap((g) => g.quests).find((q) => q.id === 'personal/G1/Q9');
    assert.equal(q2.lead, CHAT_A);
    assert.equal(q2.lead_state, 'unknown');
  } finally { await h.svc.close(); }
});

test('NOT-1924 schema: legacy and partial snapshots validate, a bogus lead_state is refused', () => {
  const base = {
    schema: 'quest-board-snapshot/1', generated_at: NOW, leader: 'personal',
    goals: [{
      id: 'personal/G1', title: 'Goal',
      quests: [{ id: 'personal/G1/Q1', title: 'Quest' }],
      objectives: [], done: [],
    }],
  };
  validateSnapshot(base); // legacy: no lead/lead_state at all
  const withLead = structuredClone(base);
  withLead.goals[0].quests[0].lead = CHAT_A;
  withLead.goals[0].quests[0].lead_state = 'ended';
  validateSnapshot(withLead); // additive fields validate
  const bogus = structuredClone(withLead);
  bogus.goals[0].quests[0].lead_state = 'sleeping';
  assert.throws(() => validateSnapshot(bogus), /lead_state/);
  const bogusLead = structuredClone(withLead);
  bogusLead.goals[0].quests[0].lead = 42;
  assert.throws(() => validateSnapshot(bogusLead), /lead/);
});

test('NOT-1924 journal model: legacy/partial snapshots render unowned or unknown, producer state wins, asks intact', () => {
  const mk = (quests, signals = []) => ({
    schema: 'quest-board-snapshot/1', generated_at: NOW, leader: 'personal',
    goals: [{
      id: 'personal/G1', title: 'Goal', state: 'active',
      quests, objectives: [{
        id: 'personal/O1', title: 'Ask objective', status: 'waiting',
        waiting_on: 'owner', quest: 'personal/G1/Q1', ask: 'Approve?',
      }], done: [],
    }],
    signals,
  });
  // Legacy: no lead fields at all -> unowned, objectives/asks intact.
  let model = journalModel(mk([{ id: 'personal/G1/Q1', title: 'Legacy quest', status: 'active' }]));
  assert.equal(model.quests[0].lead, null);
  assert.equal(model.quests[0].lead_state, 'unowned');
  assert.equal(model.quests[0].tasks[0].ask, 'Approve?', 'ask survives on a legacy snapshot');
  assert.equal(needsCount(model), 1);
  assert.equal(model.misc.lead_state, 'unowned');

  // Partial: lead present, lead_state and session signal absent ->
  // unknown (the sketch's "(unknown)" flag).
  model = journalModel(mk([{ id: 'personal/G1/Q1', title: 'Partial quest', status: 'active', lead: CHAT_A }]));
  assert.deepEqual([model.quests[0].lead, model.quests[0].lead_state], [CHAT_A, 'unknown']);

  // Partial derivation from Sessions signals when lead_state absent.
  model = journalModel(mk(
    [{ id: 'personal/G1/Q1', title: 'Ended quest', status: 'active', lead: CHAT_A }],
    [{ kind: 'session', key: CHAT_A, state: 'ended' }],
  ));
  assert.equal(model.quests[0].lead_state, 'ended');
  model = journalModel(mk(
    [{ id: 'personal/G1/Q1', title: 'Live quest', status: 'active', lead: CHAT_A }],
    [{ kind: 'session', key: CHAT_A, state: 'live' }],
  ));
  assert.equal(model.quests[0].lead_state, 'running');

  // Producer lead_state wins over a contradicting signal row.
  model = journalModel(mk(
    [{ id: 'personal/G1/Q1', title: 'Producer quest', status: 'active', lead: CHAT_A, lead_state: 'ended' }],
    [{ kind: 'session', key: CHAT_A, state: 'live' }],
  ));
  assert.equal(model.quests[0].lead_state, 'ended');

  // Legacy extra.lead is the owner when no top-level lead exists.
  model = journalModel(mk([{
    id: 'personal/G1/Q1', title: 'Extra quest', status: 'active',
    extra: { lead: CHAT_B }, lead_state: 'running',
  }]));
  assert.deepEqual([model.quests[0].lead, model.quests[0].lead_state], [CHAT_B, 'running']);
});

test('NOT-1924 journal assets: row suffix sketch, distinct ended/unknown flags, move action wired in board.js', () => {
  const root = join(import.meta.dirname, '..');
  const js = readFileSync(join(root, 'assets', 'board.js'), 'utf8');
  const css = readFileSync(join(root, 'assets', 'board.css'), 'utf8');
  // Sketch: [marker] Quest title · chat A (unknown) [goal swatch] --
  // the marker branch and the swatch stay untouched, the owner
  // suffix is appended inside the title span before the swatch.
  assert.ok(js.includes("esc(q.title)+'</span>'+leadSuffix(q)"), 'row appends the owner suffix after the title');
  assert.ok(js.includes('quest-lead'), 'board.js draws the quest-lead span');
  assert.ok(js.includes("' ('"), 'ended/unknown are flagged in words');
  assert.ok(css.includes('.lead-ended{'), 'ended has its own flag style');
  assert.ok(css.includes('.lead-unknown{'), 'unknown has its own flag style');
  assert.ok(!css.includes('.lead-ended{') || css.match(/\.lead-ended\{([^}]*)\}/)[1]
    !== css.match(/\.lead-unknown\{([^}]*)\}/)[1], 'ended and unknown flags differ');
  assert.ok(css.includes('.row .t{') && css.includes('white-space:nowrap'), 'quest rows keep one line');
  // Selected detail: owner line plus the optional move action.
  assert.ok(js.includes('quest-owner'), 'selected detail shows the owner line');
  assert.ok(js.includes('Move to a new chat'), 'move action label present');
  assert.ok(js.includes("/actions/move-to-new-chat"), 'move posts through the scoped action bridge');
  assert.ok(js.includes('move_to_new_chat'), 'move renders only behind the support flag');
});

async function listenOn(server) {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${server.address().port}`;
}
async function closeServer(server) {
  server.closeAllConnections?.();
  await new Promise((r) => server.close(r));
}
function dataOfPage(page) {
  const m = /<script id="data" type="application\/json">([\s\S]*?)<\/script>/.exec(page);
  assert.ok(m, 'page embeds journal data');
  return JSON.parse(m[1]);
}

test('NOT-1924 move action: absent by default (501 without the bridge), dispatches only the selected Quest through the enabled bridge, rejects invalid scope', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'quest-owner-move-'));
  const boardFile = join(dir, 'board.json');
  const captureFile = join(dir, 'captured.json');
  writeFileSync(boardFile, JSON.stringify({
    schema: 'quest-board-snapshot/1', generated_at: NOW, leader: 'personal', revision: 3,
    goals: [{
      id: 'personal/G1', title: 'Fixture goal', state: 'active',
      quests: [{
        id: 'personal/G1/Q1', title: 'Owner quest', status: 'active',
        summary: 'Flagged owner quest', lead: CHAT_A, lead_state: 'unknown',
      }],
      objectives: [{
        id: 'personal/O1', title: 'Ask objective', status: 'waiting',
        waiting_on: 'owner', quest: 'personal/G1/Q1', ask: 'Approve?',
      }],
      done: [],
    }],
    signals: [],
  }));
  const actionScript = join(dir, 'action.mjs');
  writeFileSync(actionScript, `
import { readFileSync, writeFileSync } from 'node:fs';
const envelope = JSON.parse(readFileSync(0, 'utf8') || '{}');
writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify(envelope));
process.stdout.write(JSON.stringify({ ok: true, moved: envelope.payload?.quest_id }));
`);
  const post = (base, payload) => fetch(`${base}/actions/move-to-new-chat`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  });
  try {
    // Default: no action command -> no support flag in the page data
    // and the bridge answers a definitive 501 for a valid scope.
    const bare = createBoardServer({ snapshotCmd: `cat ${boardFile}` });
    const bareBase = await listenOn(bare);
    try {
      const page = await (await fetch(`${bareBase}/`)).text();
      const data = dataOfPage(page);
      assert.equal(data.move_to_new_chat, undefined, 'move action absent by default');
      const refused = await post(bareBase, {
        leader: 'personal', goal_id: 'personal/G1', quest_id: 'personal/G1/Q1', lead: CHAT_A,
      });
      assert.equal(refused.status, 501);
      const refusedBody = await refused.json();
      assert.equal(refusedBody.definitive, true);
    } finally { await closeServer(bare); }

    // Enabled bridge: the page advertises support and the action
    // dispatches exactly the selected Quest identity.
    const board = createBoardServer({
      snapshotCmd: `cat ${boardFile}`, actionCmd: `node ${actionScript}`,
    });
    const base = await listenOn(board);
    try {
      const page = await (await fetch(`${base}/`)).text();
      const data = dataOfPage(page);
      assert.equal(data.move_to_new_chat, true, 'move action advertised when the bridge is configured');
      assert.equal(data.leader, 'personal');

      const ok = await post(base, {
        leader: 'personal', goal_id: 'personal/G1', quest_id: 'personal/G1/Q1', lead: CHAT_A,
      });
      assert.equal(ok.status, 200, await ok.clone().text());
      const moved = await ok.json();
      assert.equal(moved.moved, 'personal/G1/Q1');
      const envelope = JSON.parse(readFileSync(captureFile, 'utf8'));
      assert.equal(envelope.action, 'move-to-new-chat');
      assert.deepEqual(
        [envelope.payload.leader, envelope.payload.goal_id, envelope.payload.quest_id, envelope.payload.lead],
        ['personal', 'personal/G1', 'personal/G1/Q1', CHAT_A],
        'bridge envelope carries leader, goal and the selected Quest only',
      );

      // Invalid scopes are rejected before dispatch: capture stays.
      // Membership cases (nonexistent Quest/Goal, bare IDs, an
      // arbitrary leader in snapshot-command mode where grants is
      // empty) pass every prefix check, so only resolving the
      // identity against the scoped snapshot refuses them.
      const before = readFileSync(captureFile, 'utf8');
      for (const [payload, status] of [
        [{ leader: 'jin', goal_id: 'personal/G1', quest_id: 'personal/G1/Q1' }, 403],
        [{ leader: 'personal', goal_id: 'personal/G2', quest_id: 'personal/G1/Q1' }, 422],
        [{ leader: 'personal', goal_id: 'personal/G1' }, 422],
        [{ leader: 'personal', quest_id: 'personal/G1/Q1' }, 422],
        [{ leader: 'personal', goal_id: 'jin/G1', quest_id: 'jin/G1/Q9' }, 403],
        [{ leader: 'personal', goal_id: 'personal/G1', quest_id: 'personal/G1/Q9' }, 422],
        [{ leader: 'personal', goal_id: 'personal/G99', quest_id: 'personal/G99/Q1' }, 422],
        [{ leader: 'personal', goal_id: 'G1', quest_id: 'Q1' }, 422],
        [{ leader: 'personal', goal_id: 'personal/G1', quest_id: 'Q1' }, 422],
        [{ leader: 'personal', goal_id: 'G1', quest_id: 'personal/G1/Q1' }, 422],
        [{ leader: 'anyone', goal_id: 'anyone/G1', quest_id: 'anyone/G1/Q1' }, 403],
      ]) {
        const res = await post(base, payload);
        assert.equal(res.status, status, JSON.stringify(payload));
        const body = await res.json();
        assert.equal(body.ok, false);
        assert.equal(body.definitive, true, 'scope refusal never ran the action');
      }
      assert.equal(readFileSync(captureFile, 'utf8'), before, 'rejected scopes never reach the action command');
    } finally { await closeServer(board); }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Red-first shape (NOT-1924 repair): this test reaches the move
// bridge FIRST -- its opening assertion posts a nonexistent Quest
// to the enabled bridge. Before snapshot-membership validation a
// prefix-consistent identity like personal/G1/Q9 dispatched to the
// action command (200, capture written); it must now be refused
// with the capture file never written, and only the Quest that
// exists in the scoped snapshot dispatches.
test('NOT-1924 move action: nonexistent Quest, bare IDs and arbitrary snapshot-command leader are refused before dispatch', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'quest-owner-move-scope-'));
  const boardFile = join(dir, 'board.json');
  const captureFile = join(dir, 'captured.json');
  writeFileSync(boardFile, JSON.stringify({
    schema: 'quest-board-snapshot/1', generated_at: NOW, leader: 'personal', revision: 3,
    goals: [{
      id: 'personal/G1', title: 'Fixture goal', state: 'active',
      quests: [{
        id: 'personal/G1/Q1', title: 'Owner quest', status: 'active',
        summary: 'Flagged owner quest', lead: CHAT_A, lead_state: 'unknown',
      }],
      objectives: [], done: [],
    }],
    signals: [],
  }));
  const actionScript = join(dir, 'action.mjs');
  writeFileSync(actionScript, `
import { readFileSync, writeFileSync } from 'node:fs';
const envelope = JSON.parse(readFileSync(0, 'utf8') || '{}');
writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify(envelope));
process.stdout.write(JSON.stringify({ ok: true, moved: envelope.payload?.quest_id }));
`);
  const post = (base, payload) => fetch(`${base}/actions/move-to-new-chat`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  });
  try {
    const board = createBoardServer({
      snapshotCmd: `cat ${boardFile}`, actionCmd: `node ${actionScript}`,
    });
    const base = await listenOn(board);
    try {
      // First reach: a Quest the scoped snapshot does not contain.
      const ghost = await post(base, {
        leader: 'personal', goal_id: 'personal/G1', quest_id: 'personal/G1/Q9', lead: CHAT_A,
      });
      assert.equal(ghost.status, 422, 'nonexistent Quest is refused, not dispatched');
      assert.equal((await ghost.json()).definitive, true);
      assert.equal(existsSync(captureFile), false, 'action command never ran for the ghost Quest');

      for (const [payload, status] of [
        [{ leader: 'personal', goal_id: 'G1', quest_id: 'Q1' }, 422],
        [{ leader: 'personal', goal_id: 'personal/G1', quest_id: 'Q1' }, 422],
        [{ leader: 'personal', goal_id: 'personal/G99', quest_id: 'personal/G99/Q1' }, 422],
        [{ leader: 'anyone', goal_id: 'anyone/G1', quest_id: 'anyone/G1/Q1' }, 403],
      ]) {
        const res = await post(base, payload);
        assert.equal(res.status, status, JSON.stringify(payload));
        assert.equal((await res.json()).ok, false);
      }
      assert.equal(existsSync(captureFile), false, 'no refused scope reached the action command');

      // The one Quest in the snapshot still dispatches, exactly it.
      const ok = await post(base, {
        leader: 'personal', goal_id: 'personal/G1', quest_id: 'personal/G1/Q1', lead: CHAT_A,
      });
      assert.equal(ok.status, 200);
      assert.equal((await ok.json()).moved, 'personal/G1/Q1');
      assert.equal(existsSync(captureFile), true, 'valid scope dispatches once');
    } finally { await closeServer(board); }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Conflicting identity aliases (move-action-conflicting-identity-aliases):
// the bridge also accepts `goal`/`quest` aliases for goal_id/quest_id.
// A request naming a valid selected Quest (goal_id/quest_id) alongside
// a DIFFERENT `quest` (or `goal`) must be refused before dispatch --
// the handler must never receive two identities for one move. Matching
// aliases are stripped so the dispatched payload carries only the
// validated canonical identity.
test('NOT-1924 move action: conflicting goal/quest aliases are refused before dispatch, matching aliases stripped', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'quest-owner-move-alias-'));
  const boardFile = join(dir, 'board.json');
  const captureFile = join(dir, 'captured.json');
  writeFileSync(boardFile, JSON.stringify({
    schema: 'quest-board-snapshot/1', generated_at: NOW, leader: 'personal', revision: 3,
    goals: [{
      id: 'personal/G1', title: 'Fixture goal', state: 'active',
      quests: [
        {
          id: 'personal/G1/Q1', title: 'Selected quest', status: 'active',
          summary: 'Flagged owner quest', lead: CHAT_A, lead_state: 'unknown',
        },
        {
          id: 'personal/G1/Q2', title: 'Other quest', status: 'active',
          summary: 'Unselected quest', lead: CHAT_B, lead_state: 'unknown',
        },
      ],
      objectives: [], done: [],
    }],
    signals: [],
  }));
  const actionScript = join(dir, 'action.mjs');
  writeFileSync(actionScript, `
import { readFileSync, writeFileSync } from 'node:fs';
const envelope = JSON.parse(readFileSync(0, 'utf8') || '{}');
writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify(envelope));
process.stdout.write(JSON.stringify({ ok: true, moved: envelope.payload?.quest_id }));
`);
  const post = (base, payload) => fetch(`${base}/actions/move-to-new-chat`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  });
  try {
    const board = createBoardServer({
      snapshotCmd: `cat ${boardFile}`, actionCmd: `node ${actionScript}`,
    });
    const base = await listenOn(board);
    try {
      // First reach: valid selected Quest plus a conflicting `quest`
      // alias naming another real Quest. Refused, handler never runs.
      const conflictQuest = await post(base, {
        leader: 'personal', goal_id: 'personal/G1', quest_id: 'personal/G1/Q1',
        quest: 'personal/G1/Q2', lead: CHAT_A,
      });
      assert.equal(conflictQuest.status, 422, 'conflicting quest alias is refused, not dispatched');
      assert.equal((await conflictQuest.json()).definitive, true);
      assert.equal(existsSync(captureFile), false, 'action command never ran for the conflicting quest alias');

      // A conflicting `goal` alias is refused the same way.
      const conflictGoal = await post(base, {
        leader: 'personal', goal_id: 'personal/G1', goal: 'personal/G99',
        quest_id: 'personal/G1/Q1', lead: CHAT_A,
      });
      assert.equal(conflictGoal.status, 422, 'conflicting goal alias is refused, not dispatched');
      assert.equal((await conflictGoal.json()).definitive, true);
      assert.equal(existsSync(captureFile), false, 'action command never ran for the conflicting goal alias');

      // The selected Quest alone (canonical fields) dispatches, and
      // matching aliases alongside it are stripped: the handler
      // receives only the validated {leader, goal_id, quest_id, lead}.
      const ok = await post(base, {
        leader: 'personal', goal_id: 'personal/G1', goal: 'personal/G1',
        quest_id: 'personal/G1/Q1', quest: 'personal/G1/Q1', lead: CHAT_A,
      });
      assert.equal(ok.status, 200, await ok.clone().text());
      assert.equal((await ok.json()).moved, 'personal/G1/Q1');
      const envelope = JSON.parse(readFileSync(captureFile, 'utf8'));
      assert.equal(envelope.payload.goal, undefined, 'goal alias is not forwarded');
      assert.equal(envelope.payload.quest, undefined, 'quest alias is not forwarded');
      assert.deepEqual(
        [envelope.payload.leader, envelope.payload.goal_id, envelope.payload.quest_id, envelope.payload.lead],
        ['personal', 'personal/G1', 'personal/G1/Q1', CHAT_A],
        'only the validated selected Quest identity reaches the bridge',
      );
    } finally { await closeServer(board); }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// NOT-1984: any chat of a leader can dispatch any Objective of that
// leader, whatever the lead. The leader write credential (checked
// before the handler) is the whole dispatch permission; `lead` only
// routes /work and wakes. On main this returns 409 other_session
// (the caller's own session named twice); the Quest lead stays put.
test('NOT-1984 any chat of the leader dispatches in a lead-less and a live-led Quest', async () => {
  const h = await setup();
  try {
    mainLive(h);
    for (const s of [CHAT_A, CHAT_B, CHAT_C]) h.signal('session', s, { state: 'live' });
    const add = (oid, title, over = {}) => h.repo.upsertObjective(fullObjective(oid, {
      session: CHAT_A, raised_in: CHAT_A, title, ...over,
    }));
    const attempt = (oid, session, token = SHARED) => h.call(
      'POST', `/v1/leaders/personal/objectives/${oid}/attempts`, { session },
      { token, version: h.repo.getObjective(oid)?.version ?? 1 },
    );
    const claim = (oid, session, token = SHARED) => h.call(
      'POST', `/v1/leaders/personal/objectives/${oid}/claim`, { session },
      { token, version: h.repo.getObjective(oid)?.version ?? 1 },
    );

    // --- Quest with no lead: side chat A dispatches its own work ---
    h.addQuest(null);
    add('personal/O-1984-a-attempt', 'orchidquokkaone');
    add('personal/O-1984-a-claim', 'basilbadgerone');
    const ownAttempt = await attempt('personal/O-1984-a-attempt', CHAT_A);
    assert.equal(ownAttempt.status, 201, JSON.stringify(ownAttempt.body));
    const ownClaim = await claim('personal/O-1984-a-claim', CHAT_A);
    assert.equal(ownClaim.status, 200, JSON.stringify(ownClaim.body));

    // --- same Quest, no lead: another live chat B dispatches A's ---
    add('personal/O-1984-b-attempt', 'cedarheronne');
    add('personal/O-1984-b-claim', 'deltadungbeetle');
    const bAttempt = await attempt('personal/O-1984-b-attempt', CHAT_B);
    assert.equal(bAttempt.status, 201, JSON.stringify(bAttempt.body));
    const bClaim = await claim('personal/O-1984-b-claim', CHAT_B);
    assert.equal(bClaim.status, 200, JSON.stringify(bClaim.body));

    // A second launch from any chat is refused by the unresolved
    // attempt, naming it — never by session, and never naming the
    // caller's own session as the owner that refused it.
    for (const [oid, session, aid] of [
      ['personal/O-1984-b-attempt', CHAT_A, bAttempt.body.id],
      ['personal/O-1984-b-claim', CHAT_A, bClaim.body.attempt_id],
    ]) {
      for (const retry of [attempt, claim]) {
        const refused = await retry(oid, session);
        assert.equal(refused.status, 409, JSON.stringify(refused.body));
        assert.equal(refused.body.code, 'attempt_unresolved');
        assert.ok(refused.body.message.includes(aid), refused.body.message);
        assert.ok(!refused.body.message.includes('belongs to session'), refused.body.message);
      }
    }

    // Title overlap keeps its refusal, naming the overlapping
    // Objective and its (other) session.
    add('personal/O-1984-overlap-a', 'Fix the paint colour picker');
    add('personal/O-1984-overlap-b', 'Fix the paint colour picker now', { keys: ['k-1984-overlap'] });
    const overlap = await claim('personal/O-1984-overlap-b', CHAT_B);
    assert.equal(overlap.status, 409, JSON.stringify(overlap.body));
    assert.equal(overlap.body.code, 'other_session');
    assert.ok(overlap.body.message.includes('personal/O-1984-overlap-a'), overlap.body.message);
    assert.ok(overlap.body.message.includes(CHAT_A), overlap.body.message);

    // --- Quest whose lead is live chat C: B still dispatches ---
    const quest = h.repo.getQuest('personal/G1/Q1');
    h.repo.upsertQuest({ ...quest, lead: CHAT_C, version: quest.version + 1 });
    add('personal/O-1984-c-attempt', 'embernewtone');
    add('personal/O-1984-c-claim', 'flintfoxglove');
    const cAttempt = await attempt('personal/O-1984-c-attempt', CHAT_B);
    assert.equal(cAttempt.status, 201, JSON.stringify(cAttempt.body));
    const cClaim = await claim('personal/O-1984-c-claim', CHAT_B);
    assert.equal(cClaim.status, 200, JSON.stringify(cClaim.body));
    assert.equal(h.repo.getQuest('personal/G1/Q1').lead, CHAT_C, 'dispatch never rewrites the Quest lead');
  } finally { await h.svc.close(); }
});

// NOT-1984, preservation: an Objective of another leader stays
// refused through either leader's path, with status and code, and
// nothing is stored. This behaviour is unchanged by the dispatch
// fix (it passed on main too), so it lives in its own test: in the
// combined scenario above, main stops at the first dispatch
// assertion and never reaches these checks, which would hide
// whether the foreign-leader refusal itself regressed.
test('NOT-1984 another leader Objective stays refused on either leader path (status, code, nothing stored)', async () => {
  const h = await setup();
  try {
    mainLive(h);
    h.signal('session', CHAT_B, { state: 'live' });
    h.repo.upsertObjective(fullObjective('jin/O-1984-foreign', {
      leader: 'jin', goal_id: null, quest: 'misc', no_goal_reason: 'misc fixture',
      session: CHAT_A, raised_in: CHAT_A, title: 'foreignobjectiveone', keys: ['k-1984-foreign'],
    }));
    for (const verb of ['attempts', 'claim']) {
      // Through this leader's path: the Objective is not this leader's.
      const ownPath = await h.call(
        'POST', `/v1/leaders/personal/objectives/jin/O-1984-foreign/${verb}`, { session: CHAT_B },
        { version: 1 },
      );
      assert.equal(ownPath.status, 404, JSON.stringify(ownPath.body));
      assert.equal(ownPath.body.code, 'not_found');
      // Through the other leader's path with only this leader's
      // credential: the token is bound to a different leader.
      const foreignPath = await h.call(
        'POST', `/v1/leaders/jin/objectives/jin/O-1984-foreign/${verb}`, { session: CHAT_B },
        { token: SHARED, version: 1 },
      );
      assert.equal(foreignPath.status, 403, JSON.stringify(foreignPath.body));
      assert.equal(foreignPath.body.code, 'forbidden');
      assert.ok(
        foreignPath.body.message.includes('different leader'),
        foreignPath.body.message,
      );
    }
    assert.equal(h.repo.listAttempts('jin/O-1984-foreign').length, 0, 'no attempt stored for another leader');
    assert.equal(
      h.repo.listClaims().filter((c) => c.objective_id === 'jin/O-1984-foreign').length, 0,
      'no claim stored for another leader',
    );
  } finally { await h.svc.close(); }
});

// Journal board tests: the Node live board renders the approved
// 2026-12-13 journal mockup (rev 3) from a single
// GET /v1/leaders/{leader}/board response. The page is the
// mockup's markup with its embedded snapshot replaced by the
// journal model (src/board-journal.mjs); the mockup's script draws
// the top frame, the two panes and the selected quest's
// objectives from that JSON. These tests pin the structure, the
// board -> model mapping, escaping, the answer envelope and the
// conditional (If-None-Match) board fetch.
import { createServer as createHttpServer } from 'node:http';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createBoardServer } from '../src/board-server.mjs';
import { renderPage } from '../src/board-render.mjs';
import { DONE_SHOWN, journalModel, needsCount, readable } from '../src/board-journal.mjs';
import { MemoryRepository } from '../src/repository.mjs';
import { FixedClock } from '../src/clock.mjs';
import { serveGetBoard } from '../src/work.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RUNTIME_ROOT = path.resolve(HERE, '..');
const LEADER = 'mara';

async function listen(server) {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${server.address().port}`;
}
async function close(server) {
  server.closeAllConnections?.();
  await new Promise((r) => server.close(r));
}

function dataOf(page) {
  const m = /<script id="data" type="application\/json">([\s\S]*?)<\/script>/.exec(page);
  assert.ok(m, 'page embeds the journal snapshot');
  return JSON.parse(m[1]);
}

// Three objectives wait on the owner with an ask; a fourth waits on
// the owner without one, so the count is exactly 3. Qnew is the
// latest active quest; Qdone is completed; O9 has no quest listed
// and lands in Miscellaneous.
function journalBoard(answer = 'Use the matte finish') {
  const done = Array.from({ length: DONE_SHOWN + 2 }, (_, i) => ({
    id: `${LEADER}/D${i}`, title: `Done objective ${i}`, status: 'done', waiting_on: 'none',
    signal_state: 'unknown', quest: `${LEADER}/G1/Qnew`, ask: null, revision: 100 + i,
  }));
  return {
    schema: 'quest-board-snapshot/1',
    generated_at: '2026-01-15T12:00:00Z',
    leader: LEADER,
    revision: 7,
    goals: [
      {
        id: `${LEADER}/G1`, title: 'Ship the fixture robot', banner: 'The Fixture Forge', state: 'active',
        why: 'Prove the journal', done_when: 'Robot ships',
        quests: [
          { id: `${LEADER}/G1/Qold`, title: 'Older quest work', summary: 'I started this first.', status: 'active', group: 'left-to-do', updated: '2026-01-10', evidence: ['run-20260110T000000-abcdef log line'] },
          { id: `${LEADER}/G1/Qnew`, title: 'Latest quest work', summary: 'I want the robot on the bench.', status: 'active', group: 'left-to-do', updated: '2026-01-20', latest_answer: answer, next: 'Apply the saved answer', evidence: ['record one'] },
          { id: `${LEADER}/G1/Qdone`, title: 'Finished quest work', summary: 'It shipped.', status: 'done', state: 'done', group: 'done', updated: '2026-01-01', evidence: [] },
        ],
        objectives: [
          { id: `${LEADER}/O1`, title: 'Running objective (NOT-42, rrun-0123abcd)', detail: 'Bench only', status: 'active', waiting_on: 'run', signal_state: 'running', quest: `${LEADER}/G1/Qnew`, session: 'claude:s1', ask: null, client: 'codex', revision: 50 },
          { id: `${LEADER}/O2`, title: 'Planned objective', label: 'iOS bench plan', status: 'active', waiting_on: 'none', signal_state: 'unknown', quest: `${LEADER}/G1/Qnew`, session: 'claude:s2', ask: null, revision: 51 },
          { id: `${LEADER}/O4`, title: 'Needs reply one', status: 'waiting', waiting_on: 'owner', signal_state: 'unknown', quest: `${LEADER}/G1/Qold`, ask: 'Approve the first thing?', session: 'claude:s1' },
          { id: `${LEADER}/O5`, title: 'Needs reply two', status: 'waiting', waiting_on: 'owner', signal_state: 'unknown', quest: `${LEADER}/G1/Qold`, ask: 'Approve the second thing?' },
          { id: `${LEADER}/O6`, title: 'Needs reply three', status: 'waiting', waiting_on: 'owner', signal_state: 'unknown', quest: `${LEADER}/G1/Qnew`, ask: 'Approve the third thing?' },
          { id: `${LEADER}/O7`, title: 'Owner wait without ask', status: 'waiting', waiting_on: 'owner', quest: `${LEADER}/G1/Qnew`, ask: null },
          { id: `${LEADER}/O8`, title: 'Canceled objective', status: 'canceled', waiting_on: 'none', quest: `${LEADER}/G1/Qnew`, ask: null },
          { id: `${LEADER}/O9`, title: 'Loose errand', status: 'active', waiting_on: 'none', quest: 'misc', ask: null },
          ...done,
        ],
        done: [],
      },
      {
        id: `${LEADER}/G2`, title: 'Keep the notebook tidy', state: 'active', banner: 'The Quiet Ledger',
        color: '#2471a3', quests: [], objectives: [], done: [],
      },
    ],
    signals: [
      { kind: 'session', key: 'claude:s1', state: 'live', memory: '512 MB', observed_at: '2026-01-15T12:00:00Z' },
      { kind: 'run', key: 'run-9', state: 'unknown', observed_at: null },
    ],
    signal_state: 'unknown',
  };
}

test('journal render: the mockup structure -- top frame, two panes, objectives', () => {
  const page = renderPage(journalBoard());
  // Top frame: QUESTS switch, NEEDS YOU, legend key, goal banners.
  assert.match(page, /<header><div class=switch><button id=prev[\s\S]*?Quests<button id=next/);
  assert.ok(page.includes('<button id=needs></button>'));
  assert.ok(page.includes('<div class=key></div>') && page.includes('<div class=goals></div>'));
  // Framed box: left quest list (active, MISCELLANEOUS, collapsed
  // COMPLETED) and the right quest page.
  assert.match(page, /<div class=frame><nav aria-label="Quest list"><div id=list><\/div><div id=misc><\/div><details><summary>Completed<\/summary><div id=completed><\/div><\/details><\/nav>/);
  assert.match(page, /<article><button id=back>[\s\S]*?<div id=page tabindex=0><\/div><\/article>/);
  // The mockup's script fills them: banners, marks, OBJECTIVES
  // divider and one objective row (mark, label, worker) per task.
  const js = readFileSync(path.join(RUNTIME_ROOT, 'assets', 'board.js'), 'utf8');
  for (const needle of ["'Objectives'", "row.className='task'", "worker.className='worker'", "' Needs you ('", "'#completed'", "'#misc'"]) {
    assert.ok(js.includes(needle), `board.js draws ${needle}`);
  }
  const css = readFileSync(path.join(RUNTIME_ROOT, 'assets', 'board.css'), 'utf8');
  for (const needle of ['background:#1c2022', 'font-family:Barlow', '.frame{', 'nav{', '.task{', '.rule svg', '--gold:#e9bd67']) {
    assert.ok(css.includes(needle), `board.css keeps the mockup's ${needle}`);
  }
  assert.ok(page.includes('/assets/board.css') && page.includes('/assets/board.js'));
  assert.ok(page.includes('/assets/barlow-condensed-medium.ttf'));
  assert.ok(page.includes('/assets/favicon.svg'));
  assert.ok(page.includes('<meta http-equiv="refresh" content="300">'), 'existing refresh kept');
  // The selected (first) quest carries its objectives in the data.
  const data = dataOf(page);
  assert.equal(data.quests[0].title, 'Latest quest work');
  assert.ok(data.quests[0].tasks.length > 0);
});

test('journal css: quest-list nav rules stay scoped off the Tack back-link nav', () => {
  // Regression (journal-back-nav-inherits-full-height): the bare
  // `nav` rules sized the quest list to the viewport on mobile
  // (min-height:calc(100svh - 226px) => 618px at 390x844), and the
  // .tack-journal-nav back-link is also a <nav>, so the scoped
  // Journal started below the fold under a tall empty area.
  const css = readFileSync(path.join(RUNTIME_ROOT, 'assets', 'board.css'), 'utf8');
  // No bare nav selector anywhere: every nav rule is scoped to the
  // quest list inside .frame (desktop, both mobile blocks, .open).
  assert.ok(!/(^|[}\n])nav\{/.test(css), 'no bare nav{ rule leaks onto other nav landmarks');
  assert.ok(!/(^|[,}])\.open nav\{/.test(css), 'mobile .open hiding stays scoped to the quest list');
  for (const scoped of ['.frame>nav{', '.frame>nav{border:0', '.open .frame>nav{', '.frame>nav{min-height:calc(100svh - 226px)']) {
    assert.ok(css.includes(scoped), `board.css scopes the quest-list nav rule: ${scoped}`);
  }
  // The back-link nav also resets the quest-list layout explicitly,
  // so it stays a one-line strip at every width.
  const backRule = /\.tack-journal-nav\{([^}]*)\}/.exec(css);
  assert.ok(backRule, 'board.css defines .tack-journal-nav');
  for (const reset of ['display:block', 'min-height:0', 'border:0', 'padding:0', 'overflow:visible']) {
    assert.ok(backRule[1].includes(reset), `.tack-journal-nav resets ${reset}`);
  }
  // The back-link itself renders only in the scoped Journal.
  const page = renderPage(journalBoard(), { backHref: '/board?leader=mara', backLeader: 'mara' });
  assert.match(page, /<nav class="tack-journal-nav"[^>]*><a[^>]*id="tack-journal-back"/);
});

test('journal model: ask rows address even a named owner as You', () => {
  const model = journalModel({ ...journalBoard(), owner: { name: 'Taylor' } });
  const asks = model.quests.flatMap(q => q.tasks).filter(t => t.ask);
  assert.deepEqual(asks.map(t => t.worker), ['You', 'You', 'You']);
});

test('journal model: goals, quest order, marks, workers, done cap, misc', () => {
  const model = journalModel(journalBoard());
  assert.deepEqual(model.goals[`${LEADER}/G1`], ['The Fixture Forge', '#acc394', 'Ship the fixture robot']);
  assert.deepEqual(model.goals[`${LEADER}/G2`], ['The Quiet Ledger', '#2471a3', 'Keep the notebook tidy']);
  assert.deepEqual(model.quests.map((q) => [q.title, q.done]), [
    ['Latest quest work', false], ['Older quest work', false], ['Finished quest work', true],
  ]);
  const qnew = model.quests[0];
  assert.equal(qnew.summary, 'I want the robot on the bench.');
  const rows = qnew.tasks.map((t) => [t.label, t.ask ? '!' : t.live ? 'live' : t.planned ? 'planned' : t.done ? 'done' : '-', t.worker]);
  assert.deepEqual(rows.slice(0, 4), [
    ['Needs reply three', '!', 'You'],
    ['Running objective', 'live', 'Codex'],
    ['iOS bench plan', 'planned', 'Claude'],
    ['Owner wait without ask', '-', 'Claude'],
  ]);
  const done = qnew.tasks.filter((t) => t.done);
  assert.equal(done.length, DONE_SHOWN, 'only the most recent done objectives show');
  assert.equal(done[0].label, `Done objective ${DONE_SHOWN + 1}`, 'newest done first');
  assert.ok(!qnew.tasks.some((t) => t.label === 'Canceled objective'), 'canceled never shows');
  assert.deepEqual(model.misc.tasks.map((t) => t.label), ['Loose errand']);
  assert.equal(needsCount(model), 3);
  // Nothing beyond what the journal shows leaves the server.
  const text = JSON.stringify(model);
  for (const leak of ['record one', 'run-20260110', 'claude:s1', 'Apply the saved answer', 'NOT-42', 'rrun-', 'Bench only']) {
    assert.ok(!text.includes(leak), `model must not carry ${leak}`);
  }
});

test('journal model: raw IDs are dropped from labels, wording kept', () => {
  assert.equal(readable('Deploy the switch (NOT-1663) and verify'), 'Deploy the switch and verify');
  assert.equal(readable('NOT-1648 merged: Deck imports'), 'Merged: Deck imports');
  assert.equal(readable('Codex resume fails (rrun-8d41833f, rrun-71d0f76d)'), 'Codex resume fails');
  assert.equal(readable('Deploy v2.2.34 (board redesign) now?'), 'Deploy v2.2.34 (board redesign) now?');
});

test('journal render: escaping keeps values inside the data script', () => {
  const board = journalBoard();
  board.goals[0].quests[1].title = '</script><script>alert(1)</script>';
  board.goals[0].objectives[1].label = 'Quote "this" & <that>';
  const page = renderPage(board);
  assert.ok(!page.includes('<script>alert(1)</script>'));
  assert.ok(page.includes('\\u003c/script>\\u003cscript>alert(1)\\u003c/script>'));
  const data = dataOf(page);
  assert.equal(data.quests[0].title, '</script><script>alert(1)</script>');
  assert.ok(data.quests[0].tasks.some((t) => t.label === 'Quote "this" & <that>'));
  const js = readFileSync(path.join(RUNTIME_ROOT, 'assets', 'board.js'), 'utf8');
  assert.ok(js.includes("+esc(q.title)+") && js.includes('textContent=t.label'), 'page script escapes values before innerHTML');
});

test('journal render: sessions listed collapsed below, lifecycle and memory (unknown when absent)', () => {
  const page = renderPage(journalBoard());
  const tail = page.slice(page.indexOf('id="sessions"'));
  assert.ok(page.indexOf('id="sessions"') > page.indexOf('</main>'), 'sessions sit below the journal');
  assert.match(tail, /^id="sessions"><summary>Sessions \(2\)<\/summary>/);
  assert.ok(!tail.slice(0, tail.indexOf('</details>')).includes('run-9'), 'run signal is not a session');
  assert.match(tail, /claude:s1<\/span> · <span class="session-memory">memory 512 MB<\/span> · <span class="session-state">live/);
  assert.match(tail, /claude:s2<\/span> · <span class="session-memory">memory unknown<\/span> · <span class="session-state">unknown/);
});

test('journal: live /board projection orders quests by activity and carries session memory', () => {
  const repo = new MemoryRepository();
  const NOW = '2026-01-20T12:00:00-08:00';
  repo.upsertGoal({
    id: 'mara/G1', leader: 'mara', title: 'Ship the fixture robot', why: null,
    priority: 1, review_date: null, state: 'active', banner: null,
    color: '#b3261e', version: 1, extra: {},
  });
  // Board order puts the older quest first; latest activity (the
  // 2026-01-20 answer event on Q2's objective) must reorder them.
  // Quest ids use the numeric form the Quest schema requires — a
  // non-numeric suffix would be omitted from the board with a
  // diagnostic instead of rendered (NOT-1709).
  for (const [id, title] of [['Q1', 'Older quest work'], ['Q2', 'Latest quest work']]) {
    repo.upsertQuest({
      id: `mara/G1/${id}`, leader: 'mara', goal_id: 'mara/G1', title,
      summary: null, state: 'active', done_when: null, by: null, done: null,
      version: 1, extra: {},
    });
  }
  const objective = (id, quest, over = {}) => ({
    id, leader: 'mara', title: id, label: null, owner: 'leader:mara',
    session: 'claude:s1', raised_in: 'claude:s1', status: 'active',
    waiting_on: 'none', check_by: null, goal_id: 'mara/G1', quest,
    no_goal_reason: null, parent: null, depends_on: [], keys: [], skip: false,
    action_class: 'internal', done_tier: null, done_check: null, client: null,
    wake: false, handed_over: false, reported: false, ask: null, asked_at: null,
    proposal_ids: [], recommendations: null, dealer_issue: null,
    routine_id: null, routine_firing_id: null, form: 'new', version: 1,
    extra: {}, ...over,
  });
  repo.upsertObjective(objective('mara/Oold', 'mara/G1/Q1', { asked_at: '2026-01-10T09:00:00-08:00' }));
  repo.upsertObjective(objective('mara/Onew', 'mara/G1/Q2'));
  repo.putObjectiveEvent({
    id: 'mara/Onew/A1', objective_id: 'mara/Onew', leader: 'mara', kind: 'answer',
    body: 'Use the matte finish', at: '2026-01-20T09:00:00-08:00', extra: { date: '2026-01-20' },
  });
  repo.putSignal({
    kind: 'session', key: 'claude:s1', leader: 'mara',
    body: { state: 'live', memory: '512 MB' }, observed_at: NOW, version: 1, extra: {},
  });
  repo.putSignal({
    kind: 'run', key: 'run-9', leader: 'mara',
    body: { state: 'running' }, observed_at: NOW, version: 1, extra: {},
  });

  const [, board] = serveGetBoard(repo, new FixedClock(NOW), 'mara', undefined);
  const page = renderPage(board);
  const data = dataOf(page);
  assert.deepEqual(data.quests.map((q) => q.title), ['Latest quest work', 'Older quest work']);
  assert.equal(data.goals['mara/G1'][1], '#b3261e', 'a goal colour from the service wins');
  const tail = page.slice(page.indexOf('id="sessions"'));
  assert.ok(/claude:s1[\s\S]*?session-memory">memory 512 MB</.test(tail), 'live memory rendered');
});

test('journal shows no cost even when the snapshot carries cost aggregates (NOT-1905)', () => {
  const board = journalBoard();
  const byId = new Map(board.goals[0].objectives.map((o) => [o.id, o]));
  byId.get(`${LEADER}/O1`).cost = { usd: 0.42, known_runs: 1, unknown_runs: 0 };
  byId.get(`${LEADER}/O2`).cost = { usd: 0.3, known_runs: 2, unknown_runs: 1 };
  byId.get(`${LEADER}/O6`).cost = { usd: null, known_runs: 0, unknown_runs: 2 };
  const model = journalModel(board);
  const qnew = model.quests.find((q) => q.title === 'Latest quest work');
  // NOT-1905: cost storage and the snapshot aggregate stay, but the
  // board model carries no cost line on tasks, quests or Misc.
  for (const t of qnew.tasks) {
    assert.equal(t.cost, undefined, `task ${t.label} shows no cost`);
  }
  assert.equal(qnew.cost, undefined, 'quest shows no cost line');
  assert.equal(model.misc.cost, undefined, 'misc shows no cost line');
  assert.ok(!('cost' in qnew.tasks[0]), 'no cost field leaves the server');

  // The rendered page and its script draw no cost text anywhere.
  const page = renderPage(board);
  const data = dataOf(page);
  assert.equal(data.quests.find((q) => q.title === 'Latest quest work').cost, undefined);
  for (const needle of ['Cost $', 'Cost unknown', 'quest-cost', '$0.42']) {
    assert.ok(!page.includes(needle), `page shows no ${needle}`);
  }
  const js = readFileSync(path.join(RUNTIME_ROOT, 'assets', 'board.js'), 'utf8');
  for (const needle of ['className=\'cost\'', 'quest-cost', 't.cost', 'q.cost']) {
    assert.ok(!js.includes(needle), `board.js draws no ${needle} (NOT-1905)`);
  }
  const css = readFileSync(path.join(RUNTIME_ROOT, 'assets', 'board.css'), 'utf8');
  assert.ok(!css.includes('.cost{') && !css.includes('.quest-cost{'), 'board.css styles no cost lines (NOT-1905)');
});

test('journal: live /board projection still sums attempt cost in the snapshot; the page shows none (NOT-1887 storage, NOT-1905 display)', () => {
  const repo = new MemoryRepository();
  const NOW = '2026-01-20T12:00:00-08:00';
  repo.upsertGoal({
    id: 'mara/G1', leader: 'mara', title: 'Ship the fixture robot', why: null,
    priority: 1, review_date: null, state: 'active', banner: null,
    color: null, version: 1, extra: {},
  });
  repo.upsertQuest({
    id: 'mara/G1/Q1', leader: 'mara', goal_id: 'mara/G1', title: 'Costed quest work',
    summary: null, state: 'active', done_when: null, by: null, done: null,
    version: 1, extra: {},
  });
  const objective = (id, over = {}) => ({
    id, leader: 'mara', title: id, label: null, owner: 'leader:mara',
    session: 'claude:s1', raised_in: 'claude:s1', status: 'active',
    waiting_on: 'none', check_by: null, goal_id: 'mara/G1', quest: 'mara/G1/Q1',
    no_goal_reason: null, parent: null, depends_on: [], keys: [], skip: false,
    action_class: 'internal', done_tier: null, done_check: null, client: null,
    wake: false, handed_over: false, reported: false, ask: null, asked_at: null,
    proposal_ids: [], recommendations: null, dealer_issue: null,
    routine_id: null, routine_firing_id: null, form: 'new', version: 1,
    extra: {}, ...over,
  });
  const attempt = (id, run, state, over = {}) => ({
    id, objective_id: id.slice(0, id.lastIndexOf('/')), leader: 'mara', kind: 'automatic',
    state, run, version: 1, created_at: NOW, updated_at: NOW, extra: {}, ...over,
  });
  repo.upsertObjective(objective('mara/O1'));
  repo.upsertObjective(objective('mara/O2'));
  repo.upsertAttempt(attempt('mara/O1/A1', 'run-1', 'complete', { cost_usd: 0.42, usage: { input_tokens: 5 } }));
  repo.upsertAttempt(attempt('mara/O1/A2', 'run-2', 'complete')); // ended, cost unknown
  repo.upsertAttempt(attempt('mara/O1/A3', 'run-3', 'accepted')); // still running: not counted
  repo.upsertAttempt(attempt('mara/O2/A1', 'run-4', 'failed', { cost_usd: null }));

  const [, board] = serveGetBoard(repo, new FixedClock(NOW), 'mara', undefined);
  const goal = board.goals.find((g) => g.id === 'mara/G1');
  const costs = Object.fromEntries(goal.objectives.map((o) => [o.id, o.cost]));
  assert.deepEqual(costs['mara/O1'], { usd: 0.42, known_runs: 1, unknown_runs: 1 });
  assert.deepEqual(costs['mara/O2'], { usd: null, known_runs: 0, unknown_runs: 1 });
  assert.deepEqual(goal.quests[0].cost, { usd: 0.42, known_runs: 1, unknown_runs: 2 });

  // NOT-1905: the snapshot JSON still carries the cost aggregates
  // above, but the rendered board shows no cost text anywhere.
  const rendered = renderPage(board);
  const data = JSON.parse(/<script id="data" type="application\/json">([\s\S]*?)<\/script>/.exec(rendered)[1]);
  const quest = data.quests.find((q) => q.title === 'Costed quest work');
  assert.equal(quest.cost, undefined, 'quest line shows no cost');
  assert.equal(quest.tasks.find((t) => t.id === 'mara/O1').cost, undefined, 'task row shows no cost');
  assert.equal(quest.tasks.find((t) => t.id === 'mara/O2').cost, undefined, 'task row shows no cost');
  for (const needle of ['Cost $', 'Cost unknown', 'quest-cost']) {
    assert.ok(!rendered.includes(needle), `page shows no ${needle}`);
  }
});

test('journal: two attempts for one run count its cost once per objective and quest (NOT-1887)', () => {
  const repo = new MemoryRepository();
  const NOW = '2026-01-20T12:00:00-08:00';
  repo.upsertGoal({
    id: 'mara/G1', leader: 'mara', title: 'Ship the fixture robot', why: null,
    priority: 1, review_date: null, state: 'active', banner: null,
    color: null, version: 1, extra: {},
  });
  repo.upsertQuest({
    id: 'mara/G1/Q1', leader: 'mara', goal_id: 'mara/G1', title: 'Costed quest work',
    summary: null, state: 'active', done_when: null, by: null, done: null,
    version: 1, extra: {},
  });
  repo.upsertObjective({
    id: 'mara/O1', leader: 'mara', title: 'Objective one', label: null,
    owner: 'leader:mara', session: 'claude:s1', raised_in: 'claude:s1',
    status: 'active', waiting_on: 'none', check_by: null, goal_id: 'mara/G1',
    quest: 'mara/G1/Q1', no_goal_reason: null, parent: null, depends_on: [],
    keys: [], skip: false, action_class: 'internal', done_tier: null,
    done_check: null, client: null, wake: false, handed_over: false,
    reported: false, ask: null, asked_at: null, proposal_ids: [],
    recommendations: null, dealer_issue: null, routine_id: null,
    routine_firing_id: null, form: 'new', version: 1, extra: {},
  });
  // runEnd stores the same run cost on every attempt linked to the
  // run, so two attempts naming run-1 carry 0.42 twice; the run's
  // cost must still count once. run-2 ended twice with no cost:
  // one unknown run, not two.
  const attempt = (id, run, over = {}) => ({
    id, objective_id: 'mara/O1', leader: 'mara', kind: 'automatic',
    state: 'complete', run, version: 1, created_at: NOW, updated_at: NOW,
    extra: {}, ...over,
  });
  repo.upsertAttempt(attempt('mara/O1/A1', 'run-1', { cost_usd: 0.42, usage: { input_tokens: 5 } }));
  repo.upsertAttempt(attempt('mara/O1/A2', 'run-1', { cost_usd: 0.42, usage: { input_tokens: 5 } }));
  repo.upsertAttempt(attempt('mara/O1/A3', 'run-2'));
  repo.upsertAttempt(attempt('mara/O1/A4', 'run-2'));

  const [, board] = serveGetBoard(repo, new FixedClock(NOW), 'mara', undefined);
  const goal = board.goals.find((g) => g.id === 'mara/G1');
  assert.deepEqual(goal.objectives[0].cost, { usd: 0.42, known_runs: 1, unknown_runs: 1 });
  assert.deepEqual(goal.quests[0].cost, { usd: 0.42, known_runs: 1, unknown_runs: 1 });
  const data = JSON.parse(/<script id="data" type="application\/json">([\s\S]*?)<\/script>/.exec(renderPage(board))[1]);
  const quest = data.quests.find((q) => q.title === 'Costed quest work');
  assert.equal(quest.cost, undefined, 'quest line shows no cost (NOT-1905)');
  assert.equal(quest.tasks.find((t) => t.id === 'mara/O1').cost, undefined, 'task row shows no cost (NOT-1905)');
});

test('journal: same run named on two objectives sums per-objective costs into the quest total (NOT-1887)', () => {
  const repo = new MemoryRepository();
  const NOW = '2026-01-20T12:00:00-08:00';
  repo.upsertGoal({
    id: 'mara/G1', leader: 'mara', title: 'Ship the fixture robot', why: null,
    priority: 1, review_date: null, state: 'active', banner: null,
    color: null, version: 1, extra: {},
  });
  repo.upsertQuest({
    id: 'mara/G1/Q1', leader: 'mara', goal_id: 'mara/G1', title: 'Costed quest work',
    summary: null, state: 'active', done_when: null, by: null, done: null,
    version: 1, extra: {},
  });
  const objective = (id) => ({
    id, leader: 'mara', title: id, label: null, owner: 'leader:mara',
    session: 'claude:s1', raised_in: 'claude:s1', status: 'active',
    waiting_on: 'none', check_by: null, goal_id: 'mara/G1', quest: 'mara/G1/Q1',
    no_goal_reason: null, parent: null, depends_on: [], keys: [], skip: false,
    action_class: 'internal', done_tier: null, done_check: null, client: null,
    wake: false, handed_over: false, reported: false, ask: null, asked_at: null,
    proposal_ids: [], recommendations: null, dealer_issue: null,
    routine_id: null, routine_firing_id: null, form: 'new', version: 1,
    extra: {},
  });
  const attempt = (id, run, over = {}) => ({
    id, objective_id: id.slice(0, id.lastIndexOf('/')), leader: 'mara', kind: 'automatic',
    state: 'complete', run, version: 1, created_at: NOW, updated_at: NOW,
    extra: {}, ...over,
  });
  repo.upsertObjective(objective('mara/O1'));
  repo.upsertObjective(objective('mara/O2'));
  // One known run (run-1, $0.42) and one unknown run (run-2) are each
  // named by an attempt on both objectives. The frozen rule is one
  // consistent sum: within an objective a run counts once, and the
  // quest total is the sum over its objectives — in the snapshot API
  // and in the rendered page alike. Deduping the run again across
  // objectives would make the API quest total ($0.42) disagree with
  // the page, which sums the objective lines ($0.84).
  repo.upsertAttempt(attempt('mara/O1/A1', 'run-1', { cost_usd: 0.42 }));
  repo.upsertAttempt(attempt('mara/O1/A2', 'run-2'));
  repo.upsertAttempt(attempt('mara/O2/A1', 'run-1', { cost_usd: 0.42 }));
  repo.upsertAttempt(attempt('mara/O2/A2', 'run-2'));

  const [, board] = serveGetBoard(repo, new FixedClock(NOW), 'mara', undefined);
  const goal = board.goals.find((g) => g.id === 'mara/G1');
  const costs = Object.fromEntries(goal.objectives.map((o) => [o.id, o.cost]));
  assert.deepEqual(costs['mara/O1'], { usd: 0.42, known_runs: 1, unknown_runs: 1 });
  assert.deepEqual(costs['mara/O2'], { usd: 0.42, known_runs: 1, unknown_runs: 1 });
  assert.deepEqual(goal.quests[0].cost, { usd: 0.84, known_runs: 2, unknown_runs: 2 });
  const data = JSON.parse(/<script id="data" type="application\/json">([\s\S]*?)<\/script>/.exec(renderPage(board))[1]);
  const quest = data.quests.find((q) => q.title === 'Costed quest work');
  assert.equal(quest.cost, undefined, 'quest line shows no cost (NOT-1905)');
  assert.equal(quest.tasks.find((t) => t.id === 'mara/O1').cost, undefined, 'task row shows no cost (NOT-1905)');
  assert.equal(quest.tasks.find((t) => t.id === 'mara/O2').cost, undefined, 'task row shows no cost (NOT-1905)');
});

test('journal server: answer envelope intact, write on next load, If-None-Match reuse', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'quest-journal-'));
  const boardFile = path.join(dir, 'board.json');
  writeFileSync(boardFile, JSON.stringify(journalBoard()));
  const stub = { requests: [], inm: [], badEtag: false };
  const upstream = createHttpServer((req, res) => {
    stub.requests.push(`${req.method} ${req.url}`);
    stub.inm.push(req.headers['if-none-match'] || '');
    const body = readFileSync(boardFile, 'utf8');
    const etag = `"${JSON.parse(body).revision}"`;
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, { ETag: stub.badEtag ? '"999"' : etag });
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), ETag: etag });
    res.end(body);
  });
  const upstreamUrl = await listen(upstream);

  // The action command is the only writer: it applies payload.answer
  // from the POST /actions envelope to the board file the upstream
  // serves (closing the ask and bumping the revision), so a changed
  // next load can only come through the POST.
  const actionScript = path.join(dir, 'action.mjs');
  writeFileSync(actionScript, `
import { readFileSync, writeFileSync } from 'node:fs';
const envelope = JSON.parse(readFileSync(0, 'utf8') || '{}');
const payload = envelope.payload || {};
if (typeof payload.answer === 'string' && payload.answer) {
  const board = JSON.parse(readFileSync(${JSON.stringify(boardFile)}, 'utf8'));
  board.revision += 1;
  for (const goal of board.goals) {
    for (const o of goal.objectives || []) {
      if (o.id === payload.objective_id) { o.ask = null; o.waiting_on = 'none'; o.title = payload.answer; }
    }
  }
  writeFileSync(${JSON.stringify(boardFile)}, JSON.stringify(board));
}
process.stdout.write(JSON.stringify({ ok: true, ...envelope }));
`);
  chmodSync(actionScript, 0o755);

  const board = createBoardServer({
    questUrl: upstreamUrl, leader: LEADER, actionCmd: `node ${actionScript}`,
  });
  const base = await listen(board);
  try {
    let res = await fetch(`${base}/`);
    const page = await res.text();
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('etag'), '"7"');
    assert.ok(page.includes('data-needs-count="3"'));
    assert.deepEqual(stub.requests, [`GET /v1/leaders/${LEADER}/board`]);
    assert.deepEqual(stub.inm, ['']);

    // Unchanged revision: one conditional fetch, 304, same page.
    res = await fetch(`${base}/`);
    assert.equal(await res.text(), page);
    assert.deepEqual(stub.inm, ['', '"7"']);

    const answered = await fetch(`${base}/actions/answer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        goal_id: `${LEADER}/G1`, quest_id: `${LEADER}/G1/Qnew`,
        objective_id: `${LEADER}/O6`, answer: 'Gloss, please',
      }),
    });
    assert.equal(answered.status, 200, await answered.clone().text().catch(() => ''));
    const echo = await answered.json();
    assert.equal(echo.action, 'answer');
    assert.equal(echo.snapshot_schema, 'quest-board-snapshot/1');
    assert.equal(echo.payload.objective_id, `${LEADER}/O6`);
    assert.equal(echo.payload.answer, 'Gloss, please');

    // The write shows on the very next load (new revision -> 200).
    res = await fetch(`${base}/`);
    const refreshed = await res.text();
    assert.equal(res.headers.get('etag'), '"8"');
    assert.ok(refreshed.includes('Gloss, please'), 'answer write visible on next load');
    assert.ok(refreshed.includes('data-needs-count="2"'));

    // A 304 naming another revision is never served from the old board.
    stub.badEtag = true;
    res = await fetch(`${base}/`);
    assert.equal(res.status, 502);
    assert.ok(!(await res.text()).includes('Gloss, please'));

    const font = await fetch(`${base}/assets/barlow-condensed-medium.ttf`);
    assert.equal(font.status, 200);
    assert.equal(font.headers.get('content-type'), 'font/ttf');
    assert.ok((await font.arrayBuffer()).byteLength > 50000);
    const fav = await fetch(`${base}/assets/favicon.svg`);
    assert.equal(fav.status, 200);
  } finally {
    await close(board);
    await close(upstream);
  }
});

// NOT-1963: a fixture with 7 done and 2 canceled objectives on Qnew,
// 3 done on Qold, and none on Qdone. Qnew also carries why/by/done_when.
function completedBoard() {
  const board = journalBoard();
  const goal = board.goals[0];
  const qnew = goal.quests.find((q) => q.id.endsWith('/Qnew'));
  Object.assign(qnew, {
    why: 'The owner needs a bench robot to test fixtures on',
    by: '2027-01-31',
    done_when: 'The bench robot passes its jig check',
  });
  goal.objectives.push(
    { id: `${LEADER}/X1`, title: 'Canceled finished one', status: 'canceled', waiting_on: 'none', quest: `${LEADER}/G1/Qnew`, ask: null, revision: 200 },
    { id: `${LEADER}/X2`, title: 'Canceled finished two', status: 'canceled', waiting_on: 'none', quest: `${LEADER}/G1/Qnew`, ask: null, revision: 201 },
    ...Array.from({ length: 3 }, (_, i) => ({
      id: `${LEADER}/E${i}`, title: `Older done objective ${i}`, status: 'done', waiting_on: 'none',
      quest: `${LEADER}/G1/Qold`, ask: null, revision: 300 + i,
    })),
  );
  return board;
}

test('journal model: real finished count and full newest-first completed list beside capped tasks (NOT-1963)', () => {
  const model = journalModel(completedBoard());
  const byTitle = Object.fromEntries(model.quests.map((q) => [q.title, q]));
  const qnew = byTitle['Latest quest work'];
  assert.equal(qnew.completed_count, 7, 'Completed (7): every done objective of the quest');
  assert.equal(qnew.completed_tasks.length, 7, 'the full finished list reaches the page model');
  assert.deepEqual(
    qnew.completed_tasks.map((t) => t.label),
    Array.from({ length: 7 }, (_, i) => `Done objective ${6 - i}`),
    'finished objectives newest first',
  );
  assert.ok(qnew.completed_tasks.every((t) => t.done), 'completed list holds only done rows');
  assert.ok(!qnew.completed_tasks.some((t) => t.label.startsWith('Canceled finished')), 'canceled objectives never appear');
  assert.ok(!qnew.tasks.some((t) => t.label.startsWith('Canceled finished')), 'canceled objectives never appear in tasks');
  assert.equal(qnew.tasks.filter((t) => t.done).length, DONE_SHOWN, 'existing capped tasks output is unchanged for Tack views');
  assert.equal(byTitle['Older quest work'].completed_count, 3, 'Completed (3) for a quest with three done');
  assert.equal(byTitle['Older quest work'].completed_tasks.length, 3);
  assert.equal(byTitle['Finished quest work'].completed_count, 0, 'no Completed line when nothing is finished');
  assert.deepEqual(byTitle['Finished quest work'].completed_tasks, []);
  assert.equal(model.misc.completed_count, 0, 'Miscellaneous has no count');
  assert.deepEqual(model.misc.completed_tasks, [], 'Miscellaneous has no completed disclosure list');

  // The full list reaches the rendered page data, and the page script
  // renders it as a closed disclosure labelled Completed (N) in place.
  const data = dataOf(renderPage(completedBoard()));
  const pageQnew = data.quests.find((q) => q.title === 'Latest quest work');
  assert.equal(pageQnew.completed_count, 7);
  assert.equal(pageQnew.completed_tasks.length, 7);
  const js = readFileSync(path.join(RUNTIME_ROOT, 'assets', 'board.js'), 'utf8');
  assert.ok(js.includes("class='completed-objectives'") || js.includes('completed-objectives'), 'board.js renders the completed disclosure');
  assert.ok(js.includes("'Completed ('"), 'board.js labels the disclosure Completed (N)');
  assert.ok(!/completed-objectives[^>]*\bopen\b/.test(js), 'the completed disclosure is closed at first');
  assert.ok(js.includes("querySelector('.frame>nav details')") || js.includes('document.querySelector(\'.frame>nav details\')') || js.includes("'.frame>nav details'"), 'the left completed-quests lookup stays scoped to the quest list, not the new disclosure');
  const css = readFileSync(path.join(RUNTIME_ROOT, 'assets', 'board.css'), 'utf8');
  assert.ok(css.includes('.completed-objectives'), 'board.css styles the completed disclosure');
  assert.ok(css.includes('.quest-line'), 'board.css styles the one-line quest summary lines');
});

test('journal model: why/by/done_when carried per quest, misc excluded (NOT-1963)', () => {
  const model = journalModel(completedBoard());
  const qnew = model.quests.find((q) => q.title === 'Latest quest work');
  assert.equal(qnew.why, 'The owner needs a bench robot to test fixtures on');
  assert.equal(qnew.by, '2027-01-31');
  assert.equal(qnew.done_when, 'The bench robot passes its jig check');
  const qold = model.quests.find((q) => q.title === 'Older quest work');
  assert.equal(qold.why, '', 'why empty falls back in the page script');
  assert.equal(qold.summary, 'I started this first.');
  assert.equal(model.misc.why, '');
  assert.equal(model.misc.by, '');
  assert.equal(model.misc.done_when, '');
});

test('journal summary display rules in the page script: fallbacks, full text, escaping (NOT-1963)', () => {
  const js = readFileSync(path.join(RUNTIME_ROOT, 'assets', 'board.js'), 'utf8');
  // Why: why, else summary without the prefix, else explicit not recorded.
  assert.ok(js.includes("q.why||q.summary||'not recorded'"), 'why falls back why -> summary -> not recorded');
  assert.ok(js.includes("'Why: "), 'why line carries the Why: prefix when why is recorded');
  assert.ok(js.includes('Why: not recorded'), 'both empty shows Why: not recorded');
  // Date first on its line, then done-when, each with its explicit fallback.
  assert.ok(js.includes("'By '"), 'date line starts with By <date>');
  assert.ok(js.includes("'No date'"), 'missing by shows No date');
  assert.ok(js.includes("'Done when: not recorded'"), 'missing done_when shows Done when: not recorded');
  assert.ok(js.includes("'misc'"), 'Miscellaneous keeps its current text with no summary lines');
  // A cut line shows its full text on click/keyboard activation and in title.
  assert.ok(js.includes('quest-line'), 'summary lines are activatable quest-line elements');
  assert.ok(js.includes('.title='), 'summary lines carry their full text in title');
  assert.ok(js.includes('expanded'), 'activating a summary line expands it in place');
  // Values are escaped before innerHTML or assigned as textContent.
  assert.ok(js.includes('esc(') && js.includes('textContent'), 'quest summary values are escaped or set as text');

  // Escaping on the real render path: a why holding < and & stays data.
  const board = completedBoard();
  board.goals[0].quests.find((q) => q.id.endsWith('/Qnew')).why = 'Mix <b>half</b> & match';
  const page = renderPage(board);
  assert.ok(!page.includes('<b>half</b>'), 'why markup never reaches the page as HTML');
  const data = dataOf(page);
  assert.equal(
    data.quests.find((q) => q.title === 'Latest quest work').why,
    'Mix <b>half</b> & match',
    'the raw why reaches the page data for escaped rendering',
  );
});

test('journal summary: all four quest fields null render explicit fallbacks, no blank paragraph (NOT-1963)', () => {
  const board = completedBoard();
  const qnew = board.goals[0].quests.find((q) => q.id.endsWith('/Qnew'));
  Object.assign(qnew, { why: null, summary: null, by: null, done_when: null });
  const model = journalModel(board);
  const quest = model.quests.find((q) => q.title === 'Latest quest work');
  assert.deepEqual([quest.why, quest.summary, quest.by, quest.done_when], ['', '', '', '']);
  const js = readFileSync(path.join(RUNTIME_ROOT, 'assets', 'board.js'), 'utf8');
  assert.ok(js.includes('Why: not recorded') && js.includes('No date') && js.includes('Done when: not recorded'));
  assert.ok(!js.includes("'<p>'+esc(q.summary)+'</p>'"), 'the old single summary paragraph is gone');
});

test('journal screenshots: fixture quest and CI capture step for Completed (7) (NOT-1963 ci)', async () => {
  const shots = await import('../scripts/journal-screenshots.mjs');
  assert.equal(shots.EXPECTED_COMPLETED, 'Completed (7)');
  assert.deepEqual(shots.VIEWPORTS, [{ width: 1440, height: 900 }, { width: 390, height: 844 }]);
  const records = shots.journalFixtureRecords();
  const quest = records.quests[0];
  assert.ok(quest.why.length > 80 && quest.done_when.length > 80, 'long why and done_when text in the fixture');
  assert.equal(quest.by, '2027-01-31');
  const byStatus = (s) => records.objectives.filter((o) => o.status === s).length;
  assert.equal(byStatus('done'), 7, 'fixture has more than five done objectives');
  assert.equal(byStatus('canceled'), 2);
  assert.equal(byStatus('active'), 2);
  const model = journalModel({
    schema: 'quest-board-snapshot/1', leader: shots.LEADER,
    goals: [{
      id: records.goals[0].id, title: records.goals[0].title, banner: records.goals[0].banner,
      state: 'active', quests: records.quests,
      objectives: records.objectives.map((o, i) => ({ ...o, revision: 100 + i })),
    }],
  });
  assert.equal(model.quests[0].completed_count, 7);
  assert.equal(model.quests[0].completed_tasks.length, 7);
  const workflow = readFileSync(path.join(RUNTIME_ROOT, '..', '.github', 'workflows', 'quest-runtime.yml'), 'utf8');
  const start = workflow.indexOf('- name: Capture journal screenshots');
  assert.ok(start >= 0, 'quest-runtime workflow captures journal screenshots');
  const step = workflow.slice(start, workflow.indexOf('- name:', start + 10));
  assert.ok(step.includes('journal-screenshots.mjs'), 'journal capture step runs the journal screenshot script');
  assert.ok(workflow.includes('journal-screenshots/*.png'), 'journal screenshots upload as an artifact');
  const script = readFileSync(path.join(RUNTIME_ROOT, 'scripts', 'journal-screenshots.mjs'), 'utf8');
  assert.ok(script.includes('EXPECTED_COMPLETED') && script.includes('never showed'), 'capture fails naming the expected Completed text');
});

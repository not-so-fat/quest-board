// Journal board tests (NOT-1686): the Node live board renders the
// approved journal from a single GET /v1/leaders/{leader}/board
// response -- goal colour bar + legend, NEEDS YOU (n) cycling to
// the next owner ask, latest active quest first with n/m done,
// objective rows with filled/hollow state marks whose click opens
// initially-closed detail (answer + continue), and session signals
// below the quests. No value is recomputed in the page beyond
// counting/ordering the rows the board response itself carries.
import { createServer as createHttpServer } from 'node:http';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createBoardServer } from '../src/board-server.mjs';
import { renderPage } from '../src/board-render.mjs';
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

// Three objectives wait on the owner with an ask; a fourth asks
// nothing, so the count must be exactly 3. Q-new is the latest
// active quest (updated 2026-01-20) and holds 1 done of 3.
function journalBoard(answer = 'Use the matte finish') {
  return {
    schema: 'quest-board-snapshot/1',
    generated_at: '2026-01-15T12:00:00Z',
    leader: LEADER,
    revision: 7,
    goals: [
      {
        id: `${LEADER}/G1`, title: 'Ship the fixture robot', state: 'active',
        color: '#b3261e', why: 'Prove the journal', done_when: 'Robot ships',
        quests: [
          { id: `${LEADER}/G1/Qold`, title: 'Older quest work', status: 'active', group: 'left-to-do', updated: '2026-01-10', evidence: [] },
          { id: `${LEADER}/G1/Qnew`, title: 'Latest quest work', status: 'active', group: 'left-to-do', updated: '2026-01-20', latest_answer: answer, next: 'Apply the saved answer', evidence: ['record one'] },
          { id: `${LEADER}/G1/Qdone`, title: 'Finished quest work', status: 'done', group: 'done', updated: '2026-01-01', evidence: [] },
        ],
        objectives: [
          { id: `${LEADER}/O1`, title: 'Running objective', detail: 'Bench only', status: 'active', waiting_on: 'run', signal_state: 'running', quest: `${LEADER}/G1/Qnew`, session: 'claude:s1', ask: null },
          { id: `${LEADER}/O2`, title: 'Planned objective', detail: 'Later', status: 'active', waiting_on: 'none', signal_state: 'unknown', quest: `${LEADER}/G1/Qnew`, session: 'claude:s2', ask: null },
          { id: `${LEADER}/O3`, title: 'Done objective', status: 'done', waiting_on: 'none', signal_state: 'unknown', quest: `${LEADER}/G1/Qnew`, ask: null },
          { id: `${LEADER}/O4`, title: 'Needs reply one', status: 'waiting', waiting_on: 'owner', signal_state: 'unknown', quest: `${LEADER}/G1/Qold`, ask: 'Approve the first thing?', session: 'claude:s1' },
          { id: `${LEADER}/O5`, title: 'Needs reply two', status: 'waiting', waiting_on: 'owner', signal_state: 'unknown', quest: `${LEADER}/G1/Qold`, ask: 'Approve the second thing?' },
          { id: `${LEADER}/O6`, title: 'Needs reply three', status: 'waiting', waiting_on: 'owner', signal_state: 'unknown', quest: `${LEADER}/G1/Qnew`, ask: 'Approve the third thing?' },
          { id: `${LEADER}/O7`, title: 'Owner wait without ask', status: 'waiting', waiting_on: 'owner', quest: `${LEADER}/G1/Qnew`, ask: null },
        ],
        done: [],
      },
      {
        id: `${LEADER}/G2`, title: 'Keep the notebook tidy', state: 'active',
        color: '#2471a3', quests: [], objectives: [], done: [],
      },
    ],
    signals: [
      { kind: 'session', key: 'claude:s1', state: 'live', memory: '512 MB', observed_at: '2026-01-15T12:00:00Z' },
      { kind: 'session', key: 'claude:s3' },
      { kind: 'run', key: 'run-9', state: 'unknown', observed_at: null },
    ],
    signal_state: 'unknown',
  };
}

test('journal: NEEDS YOU count equals owner-waiting objectives with an ask (3)', () => {
  const page = renderPage(journalBoard());
  assert.ok(page.includes('NEEDS YOU (3)'), page.slice(0, 600));
  assert.ok(page.includes('data-needs-count="3"'));
  assert.equal(page.split('data-needs-you="true"').length - 1, 3);
});

test('journal: goal colour bar and legend come from the board response', () => {
  const page = renderPage(journalBoard());
  assert.ok(page.includes('legend'), 'legend present');
  assert.ok(page.includes('background:#b3261e'), 'G1 colour bar');
  assert.ok(page.includes('background:#2471a3'), 'G2 colour bar');
  assert.ok(page.indexOf('Ship the fixture robot') < page.indexOf('Keep the notebook tidy'));
});

test('journal: latest active quest first, n/m done per quest', () => {
  const page = renderPage(journalBoard());
  const latest = page.indexOf('Latest quest work');
  const older = page.indexOf('Older quest work');
  const finished = page.indexOf('Finished quest work');
  assert.ok(latest > -1 && older > -1 && finished > -1);
  assert.ok(latest < older, 'latest active quest first');
  assert.ok(older < finished, 'done quest after active quests');
  assert.ok(page.includes('1/5 done'), 'Qnew holds 5 objectives, 1 done');
});

test('journal: latest-activity order compares instants across timezone offsets', () => {
  const board = journalBoard();
  // Qzulu at 16:00Z is earlier than Qoffset at 09:00-08:00 (=17:00Z),
  // even though the offset stamp sorts lower lexicographically.
  board.goals[0].quests = [
    { id: `${LEADER}/G1/Qzulu`, title: 'Zulu quest work', status: 'active', group: 'left-to-do', updated: '2026-01-20T16:00:00Z', evidence: [] },
    { id: `${LEADER}/G1/Qoffset`, title: 'Offset quest work', status: 'active', group: 'left-to-do', updated: '2026-01-20T09:00:00-08:00', evidence: [] },
  ];
  board.goals[0].objectives = [];
  const page = renderPage(board);
  assert.ok(page.indexOf('Offset quest work') < page.indexOf('Zulu quest work'),
    'quest with the later instant (17:00Z) listed first despite lexicographic order');
});

test('journal: filled mark for running, hollow for planned, closed detail with answer+continue', () => {
  const page = renderPage(journalBoard());
  const around = (needle) => {
    const i = page.indexOf(needle);
    return page.slice(Math.max(0, i - 300), i + 200);
  };
  const runningRow = around('Running objective');
  assert.ok(runningRow.includes('◀'), `running mark filled: ${runningRow.slice(0, 300)}`);
  assert.ok(runningRow.includes('aria-label="Running"'));
  const plannedRow = around('Planned objective');
  assert.ok(plannedRow.includes('◁'), `planned mark hollow: ${plannedRow.slice(0, 200)}`);
  assert.ok(plannedRow.includes('aria-label="Planned"'));
  // Initially closed: no objective detail starts open.
  assert.ok(!/<details[^>]*\sopen(\s|atten)/.test(page) && !page.includes('<details class="objective" open'));
  assert.ok(page.includes('<details class="objective"'));
  // Detail carries the answer and a Continue (resume) action.
  assert.ok(page.includes('Use the matte finish'), 'answer shown in detail');
  assert.ok(page.includes('>Continue</button>'));
  assert.ok(page.includes('data-action="resume"'));
  assert.ok(page.includes('Approve the first thing?'), 'ask shown');
});

test('journal: sessions listed below quests, lifecycle and memory shown (unknown when absent)', () => {
  const page = renderPage(journalBoard());
  const sessionsAt = page.indexOf('Sessions');
  assert.ok(sessionsAt > page.indexOf('Finished quest work'), 'sessions below quests');
  const tail = page.slice(sessionsAt);
  assert.ok(tail.includes('claude:s1'), 'session signal key listed');
  assert.ok(tail.includes('claude:s2'), 'objective-only session listed');
  // Only session signals belong in Sessions: the run signal must not
  // appear as a session row.
  assert.ok(!tail.includes('run-9'), 'run signal is not listed as a session');
  // Known lifecycle and memory for claude:s1.
  assert.ok(/claude:s1[\s\S]*?session-state">live</.test(tail), 'known session state shown for s1');
  assert.ok(/claude:s1[\s\S]*?session-memory">memory 512 MB</.test(tail), 'known memory shown for s1');
  // claude:s2 has no signal: lifecycle and memory are both the
  // literal "unknown", in their own spans (not a stray word elsewhere).
  assert.ok(/claude:s2[\s\S]*?session-state">unknown</.test(tail), 'unknown lifecycle for s2');
  assert.ok(/claude:s2[\s\S]*?session-memory">memory unknown</.test(tail), 'unknown memory for s2');
  // A session signal carrying neither state nor memory also renders
  // both as the literal "unknown".
  assert.ok(/claude:s3[\s\S]*?session-state">unknown</.test(tail), 'unknown lifecycle for bare session signal s3');
  assert.ok(/claude:s3[\s\S]*?session-memory">memory unknown</.test(tail), 'unknown memory for bare session signal s3');
});

test('journal: waiting objective offers an Answer control carrying the typed value', () => {
  const page = renderPage(journalBoard());
  const at = page.indexOf('Needs reply one');
  assert.ok(at > -1);
  const detail = page.slice(at, page.indexOf('</details>', at));
  assert.ok(detail.includes('Approve the first thing?'), 'ask shown in the waiting detail');
  assert.ok(detail.includes('data-action="answer"'), 'Answer button in the waiting detail');
  assert.ok(detail.includes('>Answer</button>'), 'Answer label');
  assert.ok(
    detail.includes('data-answer-input="mara/O4"'),
    'answer input bound to the waiting objective',
  );
  assert.ok(detail.includes('data-objective-id="mara/O4"'), 'objective id on the answer control');
  const js = readFileSync(path.join(RUNTIME_ROOT, 'assets', 'board.js'), 'utf8');
  assert.ok(js.includes('data-answer-input'), 'JS reads the typed answer value');
  assert.ok(js.includes('[data-answer-input="'), 'JS scopes the answer field to this objective');
  assert.ok(js.includes('payload.answer'), 'JS puts the answer value in the POST payload');
});

test('journal: escaping and assets', () => {
  const board = journalBoard();
  board.goals[0].objectives[0].title = '<script>alert(1)</script>';
  const page = renderPage(board);
  assert.ok(!page.includes('<script>alert(1)</script>'));
  assert.ok(page.includes('&lt;script&gt;'));
  const css = readFileSync(path.join(RUNTIME_ROOT, 'assets', 'board.css'), 'utf8');
  assert.ok(css.includes('.goal-bar') && css.includes('.needs-you') && css.includes('.objective'));
  const js = readFileSync(path.join(RUNTIME_ROOT, 'assets', 'board.js'), 'utf8');
  assert.ok(js.includes('data-needs-you'), 'JS cycles NEEDS YOU targets');
  assert.ok(js.includes('/actions/'), 'JS keeps POST /actions envelope');
  assert.ok(page.includes('/assets/board.css') && page.includes('/assets/board.js'));
  assert.ok(page.includes('/assets/favicon.svg'), 'favicon linked');
});

test('journal: live /board projection carries quest updated + session memory (no fixture injection)', () => {
  const repo = new MemoryRepository();
  const NOW = '2026-01-20T12:00:00-08:00';
  repo.upsertGoal({
    id: 'mara/G1', leader: 'mara', title: 'Ship the fixture robot', why: null,
    priority: 1, review_date: null, state: 'active', banner: null,
    color: '#b3261e', version: 1, extra: {},
  });
  // Board order puts the older quest first; latest activity (the
  // 2026-01-20 answer event on Qnew's objective) must reorder them.
  repo.upsertQuest({
    id: 'mara/G1/Qold', leader: 'mara', goal_id: 'mara/G1', title: 'Older quest work',
    summary: null, state: 'active', done_when: null, by: null, done: null,
    version: 1, extra: {},
  });
  repo.upsertQuest({
    id: 'mara/G1/Qnew', leader: 'mara', goal_id: 'mara/G1', title: 'Latest quest work',
    summary: null, state: 'active', done_when: null, by: null, done: null,
    version: 1, extra: {},
  });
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
  repo.upsertObjective(objective('mara/Oold', 'mara/G1/Qold', {
    asked_at: '2026-01-10T09:00:00-08:00',
    extra: { answers: [{ date: '2026-01-12', body: 'Later answer' }] },
  }));
  repo.upsertObjective(objective('mara/Onew', 'mara/G1/Qnew'));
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
  const quests = board.goals[0].quests;
  const qold = quests.find((q) => q.id === 'mara/G1/Qold');
  const qnew = quests.find((q) => q.id === 'mara/G1/Qnew');
  assert.ok(qold && qnew, 'both quests on the live board');
  assert.ok(typeof qnew.updated === 'string' && qnew.updated.startsWith('2026-01-20'),
    `live board carries Qnew updated/activity, got ${JSON.stringify(qnew.updated)}`);
  assert.ok(typeof qold.updated === 'string' && qold.updated.startsWith('2026-01-12'),
    `live board carries Qold updated/activity (latest answer stamp), got ${JSON.stringify(qold.updated)}`);
  const s1 = board.signals.find((s) => s.kind === 'session' && s.key === 'claude:s1');
  assert.equal(s1?.memory, '512 MB', 'live board carries session memory from the signal body');

  const page = renderPage(board);
  assert.ok(page.indexOf('Latest quest work') < page.indexOf('Older quest work'),
    'latest active quest first on the live projection');
  const tail = page.slice(page.indexOf('Sessions'));
  assert.ok(!tail.includes('run-9'), 'live run signal not listed as a session');
  assert.ok(/claude:s1[\s\S]*?session-memory">memory 512 MB</.test(tail), 'live memory rendered');
});

test('journal server: live board only, answer envelope intact, write on next load', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'quest-journal-'));
  const boardFile = path.join(dir, 'board.json');
  writeFileSync(boardFile, JSON.stringify(journalBoard()));
  const stub = { requests: [] };
  const upstream = createHttpServer((req, res) => {
    stub.requests.push(`${req.method} ${req.url}`);
    const body = readFileSync(boardFile, 'utf8');
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
  });
  const upstreamUrl = await listen(upstream);

  // The action command is the only writer: it applies payload.answer
  // from the POST /actions envelope to the board file the upstream
  // serves, so a changed next load can only come through the POST.
  const actionScript = path.join(dir, 'action.mjs');
  writeFileSync(actionScript, `
import { readFileSync, writeFileSync } from 'node:fs';
const raw = readFileSync(0, 'utf8');
const envelope = JSON.parse(raw || '{}');
const payload = envelope.payload || {};
if (typeof payload.answer === 'string' && payload.answer) {
  const board = JSON.parse(readFileSync(${JSON.stringify(boardFile)}, 'utf8'));
  for (const goal of board.goals) {
    for (const quest of goal.quests || []) {
      if (quest.id === payload.quest_id) quest.latest_answer = payload.answer;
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
    let page = await res.text();
    assert.equal(res.status, 200);
    assert.ok(page.includes('NEEDS YOU (3)'));
    assert.ok(page.includes('Use the matte finish'));
    assert.ok(page.includes('data-action="answer"'), 'waiting detail offers Answer on the live page');
    assert.deepEqual(stub.requests, [`GET /v1/leaders/${LEADER}/board`]);

    // Favicon asset is served by the board server.
    const fav = await fetch(`${base}/assets/favicon.svg`);
    assert.equal(fav.status, 200);

    // Continue keeps the NOT-1660 envelope on POST /actions/resume.
    const cont = await fetch(`${base}/actions/resume`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ goal_id: `${LEADER}/G1`, quest_id: `${LEADER}/G1/Qnew`, objective_id: `${LEADER}/O2` }),
    });
    assert.equal(cont.status, 200, await cont.clone().text().catch(() => ''));
    const echo = await cont.json();
    assert.equal(echo.action, 'resume');
    assert.equal(echo.snapshot_schema, 'quest-board-snapshot/1');
    assert.equal(echo.payload.quest_id, `${LEADER}/G1/Qnew`);
    assert.equal(echo.payload.objective_id, `${LEADER}/O2`);
    assert.ok(!('answer' in echo.payload), 'resume payload gains no answer field');

    // Answer submits the typed value in the same envelope...
    const answered = await fetch(`${base}/actions/answer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        goal_id: `${LEADER}/G1`, quest_id: `${LEADER}/G1/Qnew`,
        objective_id: `${LEADER}/O6`, answer: 'Gloss, please',
      }),
    });
    assert.equal(answered.status, 200, await answered.clone().text().catch(() => ''));
    const answerEcho = await answered.json();
    assert.equal(answerEcho.action, 'answer');
    assert.equal(answerEcho.snapshot_schema, 'quest-board-snapshot/1');
    assert.equal(answerEcho.payload.objective_id, `${LEADER}/O6`);
    assert.equal(answerEcho.payload.answer, 'Gloss, please');

    // ...and that write (applied by the action command from the
    // payload to O6's quest latest_answer) appears on the very next
    // load, replacing the old answer.
    res = await fetch(`${base}/`);
    page = await res.text();
    assert.ok(page.includes('Gloss, please'), 'answer write visible on next load');
    assert.ok(!page.includes('Use the matte finish'));
  } finally {
    await close(board);
    await close(upstream);
  }
});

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
      { kind: 'session', key: 'claude:s1', state: 'live', observed_at: '2026-01-15T12:00:00Z' },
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

test('journal: sessions listed below quests, unknown shown as "unknown"', () => {
  const page = renderPage(journalBoard());
  const sessionsAt = page.indexOf('Sessions');
  assert.ok(sessionsAt > page.indexOf('Finished quest work'), 'sessions below quests');
  const tail = page.slice(sessionsAt);
  assert.ok(tail.includes('claude:s1'), 'session signal key listed');
  assert.ok(tail.includes('claude:s2'), 'objective-only session listed');
  assert.ok(tail.includes('unknown'), 'unknown lifecycle/memory shown as unknown');
  assert.ok(tail.includes('live'), 'known session state shown');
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

test('journal server: live board only, action envelope intact, write on next load', async () => {
  const stub = { board: journalBoard(), requests: [] };
  const upstream = createHttpServer((req, res) => {
    stub.requests.push(`${req.method} ${req.url}`);
    const body = JSON.stringify(stub.board);
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
  });
  const upstreamUrl = await listen(upstream);

  const dir = mkdtempSync(path.join(tmpdir(), 'quest-journal-'));
  const actionScript = path.join(dir, 'action.sh');
  writeFileSync(actionScript, '#!/usr/bin/env bash\ncat\n');
  chmodSync(actionScript, 0o755);

  const board = createBoardServer({
    questUrl: upstreamUrl, leader: LEADER, actionCmd: `bash ${actionScript}`,
  });
  const base = await listen(board);
  try {
    let res = await fetch(`${base}/`);
    let page = await res.text();
    assert.equal(res.status, 200);
    assert.ok(page.includes('NEEDS YOU (3)'));
    assert.ok(page.includes('Use the matte finish'));
    assert.deepEqual(stub.requests, [`GET /v1/leaders/${LEADER}/board`]);

    // Favicon asset is served by the board server.
    const fav = await fetch(`${base}/assets/favicon.svg`);
    assert.equal(fav.status, 200);

    // Continue keeps the NOT-1660 envelope on POST /actions/resume.
    const action = await fetch(`${base}/actions/resume`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ goal_id: `${LEADER}/G1`, quest_id: `${LEADER}/G1/Qnew`, objective_id: `${LEADER}/O2` }),
    });
    assert.equal(action.status, 200, await action.clone().text().catch(() => ''));
    const echo = await action.json();
    assert.equal(echo.action, 'resume');
    assert.equal(echo.snapshot_schema, 'quest-board-snapshot/1');
    assert.equal(echo.payload.quest_id, `${LEADER}/G1/Qnew`);
    assert.equal(echo.payload.objective_id, `${LEADER}/O2`);

    // A board write appears on the very next load (no cache).
    stub.board = journalBoard('Use the gloss finish');
    res = await fetch(`${base}/`);
    page = await res.text();
    assert.ok(page.includes('Use the gloss finish'), 'write visible on next load');
    assert.ok(!page.includes('Use the matte finish'));
  } finally {
    await close(board);
    await close(upstream);
  }
});

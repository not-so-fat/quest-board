// Board screenshots (NOT-1783 operator evidence): real Chromium
// against the real Node quest service (fake) seeded with the
// board-first two-leader fixture (running / ask / done / stuck /
// planned / misc objectives and an upcoming routine), rendering the
// installed Tack Board at /tack?leader=all at desktop 1440x900 and
// mobile 390x844. CI uploads the PNGs as a workflow artifact so an
// operator can compare layout at the exact head without a local
// browser. Dependency-free CDP (Node 22 global WebSocket + fetch),
// same pattern as browser-perf.mjs.
//
// Usage:
//   node runtime/scripts/board-screenshots.mjs [--out-dir DIR]
//     [--chrome PATH]
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBoardServer } from '../src/board-server.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const RUNTIME_ROOT = resolve(HERE, '..');

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};
const outDir = resolve(opt('--out-dir', 'board-screenshots'));
const chromeOpt = opt('--chrome', process.env.CHROME_BIN ?? null);
const VIEWPORTS = [
  { width: 1440, height: 900, name: 'tack-board-1440x900.png' },
  { width: 390, height: 844, name: 'tack-board-390x844.png' },
];

const MARA = 'mara';
const JIN = 'jin';
const MARA_SECRET = 'qs-fixture-mara-read';
const JIN_SECRET = 'qs-fixture-jin-read';

function freePort() {
  return new Promise((resolvePromise, reject) => {
    const srv = createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolvePromise(port));
    });
  });
}

async function waitFor(url, { timeoutMs = 30000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return res;
    } catch (e) { lastError = e; }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`timed out waiting for ${url}: ${lastError}`);
}

function findChrome(explicit) {
  const candidates = [
    explicit,
    ...['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'chrome']
      .flatMap((n) => (process.env.PATH ?? '').split(':').map((d) => join(d, n))),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  ].filter(Boolean);
  for (const c of candidates) if (existsSync(c)) return c;
  const probe = spawnSync('which', ['google-chrome'], { encoding: 'utf8' });
  if (probe.status === 0) return probe.stdout.trim();
  throw new Error('no Chromium/Chrome binary found (set --chrome or CHROME_BIN)');
}

// The board-first fixture (two leaders): a running objective, an
// owner ask, a done objective and a stuck one under mara's goal, a
// planned objective under jin's goal, a goal-less misc objective,
// and one upcoming routine per leader shape the Board aggregates.
function objective(leader, n, overrides = {}) {
  return {
    id: `${leader}/O${n}`, leader,
    title: `Fixture objective ${n}`, label: null,
    owner: `leader:${leader}`,
    session: 'claude:session-shared-1', raised_in: 'claude:session-shared-1',
    status: 'active', waiting_on: 'none', check_by: '2026-01-20',
    goal_id: `${leader}/G1`, quest: `${leader}/G1/Q1`, no_goal_reason: null,
    parent: null, depends_on: [], keys: [], skip: false,
    action_class: 'internal', done_tier: 'file', done_check: null,
    client: null, wake: false, handed_over: false, reported: false,
    ask: null, asked_at: null, proposal_ids: [], recommendations: null,
    dealer_issue: null, routine_id: null, routine_firing_id: null, version: 1,
    ...overrides,
  };
}

function quest(leader, qn, title) {
  return {
    id: `${leader}/G1/Q${qn}`, leader, goal_id: `${leader}/G1`, title,
    summary: `${title} summary`, state: 'active',
    done_when: `${title} is done and verified`, by: null, done: null,
    version: 1, status: 'active', group: 'in-flight', waiting_on: 'none',
    ask: null, latest_answer: null, next: 'Next fixture step',
    updated: '2026-01-14', check_by: '2026-01-20', evidence: [],
  };
}

function boardFor(leader, goalTitle, quests, objectives) {
  return {
    schema: 'quest-board-snapshot/1',
    generated_at: '2026-01-15T12:00:00Z',
    title: `${leader} board-first board`,
    leader,
    goals: [{
      id: `${leader}/G1`, title: goalTitle, state: 'active',
      why: 'Board-first fixture', done_when: 'Board-first fixture done',
      objectives, quests, done: [],
    }],
  };
}

function fixtureState() {
  const maraBoard = boardFor(MARA, 'Mara board goal', [
    quest(MARA, 1, 'Mara running quest'),
    quest(MARA, 2, 'Mara stuck quest'),
  ], [
    objective(MARA, 1, { title: 'Running fixture objective', waiting_on: 'run', signal_state: 'running' }),
    objective(MARA, 2, {
      title: 'Ask fixture objective', status: 'waiting', waiting_on: 'owner',
      signal_state: 'unknown', ask: 'Mara board ask?', asked_at: '2026-01-15T12:00:00-08:00',
    }),
    objective(MARA, 3, {
      title: 'Done fixture objective', status: 'done', signal_state: 'unknown',
      done_check: 'fixture record',
    }),
    objective(MARA, 4, {
      title: 'Stuck fixture objective', waiting_on: 'run', signal_state: 'unknown',
      quest: `${MARA}/G1/Q2`,
    }),
  ]);
  maraBoard.goals.push({
    id: 'none', title: 'No goal', unlinked: true, quests: [],
    objectives: [objective(MARA, 9, {
      title: 'Misc fixture objective', goal_id: null, quest: 'misc',
      signal_state: 'unknown',
    })],
    done: [],
  });
  const jinBoard = boardFor(JIN, 'Jin board goal', [
    quest(JIN, 1, 'Jin planned quest'),
  ], [
    objective(JIN, 1, { title: 'Jin planned objective', signal_state: 'unknown' }),
  ]);
  const token = (id, secret, leader) => ({
    id, secret, leader, label: `${leader} fixture reader`, scopes: [`read:${leader}`],
    session: null, run: null, revoked: false, version: 1,
  });
  const routine = (leader, id, title, schedule) => ({
    id, leader, title, label: null, schedule, timezone: 'America/Los_Angeles',
    instructions: 'Run the fixture check.', enabled: true, hosted_scheduler: false,
    goal_id: `${leader}/G1`, quest: `${leader}/G1/Q1`, no_goal_reason: null,
    action_class: 'internal', done_tier: 'verified',
    done_check: 'the check run is verified by a stored result',
    owner: `leader:${leader}`, created_at: '2026-01-15T05:00:00-08:00',
    last_fired_at: null, last_objective_id: null, version: 1,
    extra: { enabled_at: '2026-01-15T05:00:00-08:00' },
  });
  return {
    tokens: [
      token('tok-mara-read', MARA_SECRET, MARA),
      token('tok-jin-read', JIN_SECRET, JIN),
    ],
    boards: { [MARA]: maraBoard, [JIN]: jinBoard },
    routines: [
      routine(MARA, 'morning-check', 'Morning fixture check', 'daily 06:00'),
      routine(JIN, 'jin-check', 'Jin fixture check', 'daily 07:00'),
    ],
  };
}

// Minimal CDP client over the Node 22 global WebSocket (flatten
// sessions), mirroring browser-perf.mjs.
class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 0;
    this.pending = new Map();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id != null && this.pending.has(msg.id)) {
        const { resolvePromise, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(JSON.stringify(msg.error)));
        else resolvePromise(msg.result);
      }
    });
  }
  send(method, params = {}) {
    const id = ++this.nextId;
    return new Promise((resolvePromise, reject) => {
      this.pending.set(id, { resolvePromise, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
}

async function launchChrome(chrome) {
  const port = await freePort();
  const userDataDir = mkdtempSync(join(tmpdir(), 'quest-board-shots-'));
  const child = spawn(chrome, [
    '--headless=new', '--disable-gpu', '--no-sandbox',
    '--remote-debugging-address=127.0.0.1', `--remote-debugging-port=${port}`,
    `--user-data-dir=${userDataDir}`, '--window-size=1440,900', 'about:blank',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  child.stderr.on('data', () => {});
  const deadline = Date.now() + 30000;
  let version = null;
  while (Date.now() < deadline && !version) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (res.ok) version = await res.json();
    } catch { /* retry */ }
    if (!version) await new Promise((r) => setTimeout(r, 200));
  }
  if (!version) throw new Error('Chrome DevTools endpoint did not come up');
  const ws = new WebSocket(version.webSocketDebuggerUrl);
  await new Promise((resolvePromise, reject) => {
    ws.addEventListener('open', resolvePromise, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  const cdp = new Cdp(ws);
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const session = (method, params = {}) => new Promise((resolvePromise, reject) => {
    const id = ++cdp.nextId;
    cdp.pending.set(id, { resolvePromise, reject });
    ws.send(JSON.stringify({ id, sessionId, method, params }));
  });
  return {
    child, ws, session,
    cleanup: () => rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }),
  };
}

async function evalJs(session, expression) {
  const res = await session('Runtime.evaluate', {
    expression, returnByValue: true, awaitPromise: true,
  });
  if (res.exceptionDetails) throw new Error(JSON.stringify(res.exceptionDetails).slice(0, 400));
  return res.result?.value;
}

async function main() {
  mkdirSync(outDir, { recursive: true });
  const fakePort = await freePort();
  const fakeUrl = `http://127.0.0.1:${fakePort}`;
  const fake = spawn(process.execPath, [
    join(RUNTIME_ROOT, 'bin', 'quest-service.mjs'), 'fake',
    '--host', '127.0.0.1', '--port', String(fakePort),
  ], { cwd: RUNTIME_ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  fake.stderr.on('data', (d) => process.stderr.write(`fake: ${d}`));
  let board = null;
  let chromeChild = null;
  let ws = null;
  let cleanup = () => {};
  try {
    await waitFor(`${fakeUrl}/__fake/requests`);
    const put = await fetch(`${fakeUrl}/__fake/state`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(fixtureState()),
    });
    if (!put.ok) throw new Error(`seeding board-first fixture failed: ${put.status} ${await put.text()}`);

    const boardPort = await freePort();
    board = createBoardServer({
      questUrl: fakeUrl,
      leader: MARA,
      leaders: [
        { leader: MARA, token: MARA_SECRET },
        { leader: JIN, token: JIN_SECRET },
      ],
      tack: true,
      host: '127.0.0.1', port: boardPort,
    });
    await new Promise((resolvePromise) => board.listen(boardPort, '127.0.0.1', resolvePromise));
    const pageUrl = `http://127.0.0.1:${boardPort}/tack?leader=all`;
    await waitFor(pageUrl);

    const chrome = findChrome(chromeOpt);
    const launched = await launchChrome(chrome);
    chromeChild = launched.child;
    ws = launched.ws;
    cleanup = launched.cleanup;
    const { session } = launched;
    await session('Page.enable');
    await session('Runtime.enable');
    const written = [];
    for (const vp of VIEWPORTS) {
      await session('Emulation.setDeviceMetricsOverride', {
        width: vp.width, height: vp.height, deviceScaleFactor: 1,
        mobile: vp.width < 500,
      });
      await session('Page.navigate', { url: pageUrl });
      const deadline = Date.now() + 20000;
      let populated = false;
      while (Date.now() < deadline && !populated) {
        try {
          populated = await evalJs(session,
            `document.readyState === 'complete' && !!document.querySelector('.tack-goal-card')`);
        } catch { populated = false; }
        if (!populated) await new Promise((r) => setTimeout(r, 200));
      }
      if (!populated) throw new Error(`board never populated at ${vp.width}x${vp.height}`);
      // Let the served Manrope font land before capturing.
      await evalJs(session, `document.fonts.ready.then(() => true)`);
      await new Promise((r) => setTimeout(r, 350));
      const shot = await session('Page.captureScreenshot', { format: 'png' });
      const path = join(outDir, vp.name);
      writeFileSync(path, Buffer.from(shot.data, 'base64'));
      written.push(path);
      console.log(`screenshot ${vp.width}x${vp.height}: ${path}`);
    }
    console.log(JSON.stringify({ pass: true, url: pageUrl, screenshots: written }, null, 2));
  } finally {
    try { ws?.close(); } catch { /* gone */ }
    try { chromeChild?.kill('SIGKILL'); } catch { /* gone */ }
    if (board) await new Promise((resolvePromise) => board.close(resolvePromise));
    fake.kill('SIGTERM');
    try { cleanup(); } catch { /* best-effort */ }
  }
}

await main();

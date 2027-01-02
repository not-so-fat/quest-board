// Journal screenshots (NOT-1963 [ci] evidence): real Chromium
// against the REAL quest service (`quest-service serve` over a
// temp --db seeded with invented fixture records, the same
// SqliteRepository seeding browser-perf.mjs uses) plus the live
// board server in its plain journal mode (no --tack). The fixture
// quest carries a long why and done_when, a by date, 2 open
// objectives, 7 done objectives and 2 canceled ones, so the page
// must show Completed (7) with the disclosure closed, and opening
// it must reveal all seven finished rows in place. Captures run
// at 1440x900 and 390x844, closed and open. The run fails loudly
// naming the page URL if the expected Completed (7) text never
// appears, so a wrong or capped page can never pass CI.
// Dependency-free CDP (Node 22 global WebSocket + fetch), same
// pattern as browser-perf.mjs.
//
// Usage:
//   node runtime/scripts/journal-screenshots.mjs [--out-dir DIR] [--chrome PATH]
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const RUNTIME_ROOT = resolve(HERE, '..');

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};

export const VIEWPORTS = [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
];
export const EXPECTED_COMPLETED = 'Completed (7)';
export const LEADER = 'mara';

const LONG_WHY = 'The owner needs a bench robot that can hold a fixture steady through a whole '
  + 'afternoon of trials without drifting, slipping, or asking anyone to babysit it';
const LONG_DONE_WHEN = 'The bench robot holds the fixture through a full afternoon of trials '
  + 'with no drift recorded and every jig check passing on the first run';

// Invented fixture records only, in the shape browser-perf.mjs
// seeds through SqliteRepository. Done objectives are inserted in
// order so the last one is the newest finished row.
export function journalFixtureRecords() {
  const leader = LEADER;
  const tokens = [
    { id: 'tok-admin', secret: 'journal-shots-admin', leader: null, label: 'journal admin', scopes: ['admin'], session: null, run: null, revoked: false, version: 1 },
    { id: `tok-${leader}-write`, secret: `journal-shots-${leader}-rw`, leader, label: 'journal writer', scopes: [`write:${leader}`, `read:${leader}`], session: `claude:journal-shots-${leader}`, run: null, revoked: false, version: 1 },
  ];
  const goals = [{
    id: `${leader}/G1`, leader, title: 'Fixture forge goal', why: 'Prove the journal finished count',
    priority: 1, review_date: null, state: 'active', banner: 'The Fixture Forge', color: null, version: 1, extra: {},
  }];
  const quests = [{
    id: `${leader}/G1/Q1`, leader, goal_id: `${leader}/G1`, title: 'Fixture bench quest',
    summary: 'Older summary text sits behind the recorded why',
    why: LONG_WHY, by: '2027-01-31', done_when: LONG_DONE_WHEN,
    state: 'active', done: null, version: 1, extra: {},
  }];
  const objective = (n, title, status, over = {}) => ({
    id: `${leader}/J${n}`, leader, title, label: null, owner: `leader:${leader}`,
    session: `claude:journal-shots-${leader}`, raised_in: `claude:journal-shots-${leader}`,
    status, waiting_on: 'none', check_by: null, goal_id: `${leader}/G1`, quest: `${leader}/G1/Q1`,
    no_goal_reason: null, parent: null, depends_on: [], keys: [], skip: false,
    action_class: 'internal', done_tier: status === 'done' ? 'file' : null,
    done_check: status === 'done' ? `fixture check ${n} recorded` : null,
    client: null, wake: false, handed_over: false, reported: false, ask: null, asked_at: null,
    proposal_ids: [], recommendations: null, dealer_issue: null, routine_id: null,
    routine_firing_id: null, form: 'new', version: 1, extra: {}, ...over,
  });
  const objectives = [
    objective(1, 'Open fixture objective one', 'active'),
    objective(2, 'Open fixture objective two', 'active'),
    ...Array.from({ length: 7 }, (_, i) => objective(10 + i, `Finished fixture objective ${i + 1}`, 'done')),
    objective(20, 'Canceled fixture objective one', 'canceled'),
    objective(21, 'Canceled fixture objective two', 'canceled'),
  ];
  return { tokens, goals, quests, objectives };
}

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

async function waitFor(url, { token = null, timeoutMs = 30000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, token ? { headers: { Authorization: `Bearer ${token}` } } : {});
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

// Minimal CDP client over the Node 22 global WebSocket (flatten
// sessions), mirroring browser-perf.mjs.
class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 0;
    this.pending = new Map();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.method) return;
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
  const userDataDir = mkdtempSync(join(tmpdir(), 'quest-journal-shots-'));
  const env = { ...process.env };
  delete env.DBUS_SESSION_BUS_ADDRESS;
  delete env.DISPLAY;
  delete env.WAYLAND_DISPLAY;
  const child = spawn(chrome, [
    '--headless=new', '--disable-gpu', '--no-sandbox',
    '--no-first-run', '--no-default-browser-check',
    '--disable-dev-shm-usage', '--disable-extensions',
    '--disable-sync', '--disable-background-networking', '--mute-audio',
    '--remote-debugging-address=127.0.0.1', `--remote-debugging-port=${port}`,
    `--user-data-dir=${userDataDir}`, '--window-size=1440,900', 'about:blank',
  ], { stdio: ['ignore', 'pipe', 'pipe'], env });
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
    ws.addEventListener('error', reject);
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

// Poll the journal page until its state matches `want`, naming the
// page URL and the expected Completed text on timeout.
async function waitForJournalState(session, url, want) {
  const deadline = Date.now() + 30000;
  let last = null;
  while (Date.now() < deadline) {
    try {
      last = await evalJs(session, `(() => {
        const det = document.querySelector('.completed-objectives');
        const lines = [...document.querySelectorAll('.quest-line')].map((el) => el.textContent);
        return {
          summary: det ? det.querySelector('summary')?.textContent : null,
          open: det ? det.open : null,
          rows: det ? det.querySelectorAll('.completed-list .task').length : 0,
          lines,
          text: document.body ? document.body.innerText : '',
        };
      })()`);
      const summaryOk = last?.summary === EXPECTED_COMPLETED;
      const linesOk = Array.isArray(last?.lines) && last.lines.length === 2
        && last.lines[0].startsWith('Why: ')
        && last.lines[1].startsWith('By 2027-01-31')
        && last.lines[1].includes('Done when: ');
      if (summaryOk && linesOk && last.open === want.open && (want.open !== true || last.rows === 7)) return last;
    } catch { /* page still loading */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(
    `journal page at ${url} never showed ${EXPECTED_COMPLETED} (want open=${want.open}): last=${JSON.stringify(last)?.slice(0, 400)}`,
  );
}

async function capture(session, filePath) {
  await evalJs(session, `document.fonts.ready.then(() => true)`).catch(() => {});
  await new Promise((r) => setTimeout(r, 350));
  const shot = await session('Page.captureScreenshot', { format: 'png' });
  writeFileSync(filePath, Buffer.from(shot.data, 'base64'));
  console.log(`screenshot: ${filePath}`);
}

async function main() {
  const outDir = resolve(opt('--out-dir', 'journal-screenshots'));
  const chromeOpt = opt('--chrome', process.env.CHROME_BIN ?? null);
  mkdirSync(outDir, { recursive: true });
  const records = journalFixtureRecords();
  const scratch = mkdtempSync(join(tmpdir(), 'quest-journal-shots-svc-'));
  const servicePort = await freePort();
  const serviceUrl = `http://127.0.0.1:${servicePort}`;
  const tokenFile = join(scratch, 'tokens.json');
  writeFileSync(tokenFile, JSON.stringify(records.tokens));
  const { SqliteRepository } = await import('../src/sqlite_repository.mjs');
  const repo = new SqliteRepository(join(scratch, 'journal.db'));
  try {
    for (const g of records.goals) repo.upsertGoal(g);
    for (const q of records.quests) repo.upsertQuest(q);
    for (const o of records.objectives) repo.upsertObjective(o);
    for (const t of records.tokens) {
      const rec = { ...t };
      rec._secret = t.secret;
      delete rec.secret;
      repo.putToken(rec);
    }
  } finally { repo.close(); }
  const service = spawn(process.execPath, [
    join(RUNTIME_ROOT, 'bin', 'quest-service.mjs'), 'serve',
    '--host', '127.0.0.1', '--port', String(servicePort),
    '--db', join(scratch, 'journal.db'), '--token-file', tokenFile,
  ], { cwd: scratch, stdio: ['ignore', 'pipe', 'pipe'] });
  service.stderr.on('data', (d) => process.stderr.write(`serve: ${d}`));
  let board = null;
  let chromeChild = null;
  let ws = null;
  let cleanup = () => {};
  try {
    await waitFor(`${serviceUrl}/v1/leaders/${LEADER}/board`, { token: `journal-shots-${LEADER}-rw` });
    const boardPort = await freePort();
    const { createBoardServer } = await import('../src/board-server.mjs');
    board = createBoardServer({
      questUrl: serviceUrl, leader: LEADER, questToken: `journal-shots-${LEADER}-rw`,
      host: '127.0.0.1', port: boardPort,
    });
    await new Promise((resolvePromise) => board.listen(boardPort, '127.0.0.1', resolvePromise));
    const pageUrl = `http://127.0.0.1:${boardPort}/`;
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
        width: vp.width, height: vp.height, deviceScaleFactor: 1, mobile: vp.width < 500,
      });
      await session('Page.navigate', { url: pageUrl });
      // Select the first active quest, as an owner tapping the list
      // does: on mobile the journal otherwise stays on the list
      // pane and the detail (and its Completed line) is off-screen.
      let selected = false;
      for (let attempt = 0; attempt < 120 && !selected; attempt += 1) {
        try {
          selected = await evalJs(session, `(() => { const r = document.querySelector('#list .row'); if (r) { r.click(); return true; } return false; })()`) === true;
        } catch { /* page still loading */ }
        if (!selected) await new Promise((r) => setTimeout(r, 250));
      }
      if (!selected) throw new Error(`journal page at ${pageUrl} never showed a quest row to select`);
      const closed = await waitForJournalState(session, pageUrl, { open: false });
      console.log(`journal closed ${vp.width}x${vp.height}: summary=${closed.summary} lines=${JSON.stringify(closed.lines)}`);
      const closedPath = join(outDir, `journal-${vp.width}x${vp.height}-closed.png`);
      await capture(session, closedPath);
      written.push(closedPath);
      await evalJs(session, `document.querySelector('.completed-objectives summary').click()`);
      const opened = await waitForJournalState(session, pageUrl, { open: true });
      console.log(`journal open ${vp.width}x${vp.height}: summary=${opened.summary} rows=${opened.rows}`);
      const openPath = join(outDir, `journal-${vp.width}x${vp.height}-open.png`);
      await capture(session, openPath);
      written.push(openPath);
    }
    console.log(JSON.stringify({
      pass: true, url: pageUrl, expected: EXPECTED_COMPLETED, screenshots: written,
    }, null, 2));
  } finally {
    try { ws?.close(); } catch { /* gone */ }
    try { chromeChild?.kill('SIGKILL'); } catch { /* gone */ }
    if (board) await new Promise((resolvePromise) => board.close(resolvePromise));
    service.kill('SIGTERM');
    try { cleanup(); } catch { /* best-effort */ }
    try { rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* best-effort */ }
  }
}

const invokedDirectly = process.argv[1] != null
  && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (invokedDirectly) await main();

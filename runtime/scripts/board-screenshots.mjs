// Board screenshots (NOT-1783 operator evidence): real Chromium
// against the REAL installed quest service (`quest-service serve`
// over a temp --db + --token-file, the same way browser-perf's
// serve target boots it), seeded through the owner API (goals,
// quests, objectives, an ask, routines, a live run signal), plus
// the approved public mock at tack-mock@45d8a3ab captured live in
// the same run. The installed Tack Board renders at
// /tack?leader=all and the mock at /app/#/board, both at desktop
// 1440x900 and mobile 390x844. CI uploads every PNG into the one
// tack-board-screenshots artifact (real: tack-board-<size>.png,
// mock: mock-board-<size>.png) so an operator can pair them at the
// exact head. Because the counterpart is real, the run also logs
// one successful owner-API board readback, one refused read with a
// bad token, and the recovery read with the correct token — no
// fabricated success. Dependency-free CDP (Node 22 global
// WebSocket + fetch), same pattern as browser-perf.mjs. Mock files
// are never vendored into the repo: they are fetched live here.
//
// Usage:
//   node runtime/scripts/board-screenshots.mjs [--out-dir DIR]
//     [--chrome PATH] [--mock-url URL]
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
const MOCK_URL = opt(
  '--mock-url',
  process.env.TACK_MOCK_URL ?? 'https://tack-mock-notsofats-projects.vercel.app/app/#/board',
);
const VIEWPORTS = [
  { width: 1440, height: 900, name: 'tack-board-1440x900.png', mockName: 'mock-board-1440x900.png' },
  { width: 390, height: 844, name: 'tack-board-390x844.png', mockName: 'mock-board-390x844.png' },
];

const MARA = 'mara';
const JIN = 'jin';
const ADMIN_SECRET = 'qs-shots-admin';
const MARA_SECRET = 'qs-shots-mara-rw';
const JIN_SECRET = 'qs-shots-jin-rw';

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

// Owner-API call against the real serve-mode service. Any non-2xx
// is a hard failure with the service's own body — seeding must
// never silently degrade into a thinner fixture.
let apiSeq = 0;
async function api(serviceUrl, method, path, token, body = undefined, { ifMatch = null } = {}) {
  const headers = { Authorization: `Bearer ${token}` };
  if (ifMatch != null) headers['If-Match'] = String(ifMatch);
  const init = { method, headers };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    headers['Idempotency-Key'] = `board-shots-${++apiSeq}`;
    init.body = JSON.stringify(body);
  }
  const res = await fetch(`${serviceUrl}${path}`, init);
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { /* keep null */ }
  if (!res.ok) {
    throw new Error(`owner API ${method} ${path} failed: HTTP ${res.status} ${text.slice(0, 300)}`);
  }
  return parsed;
}

// Seed the two-leader board-first fixture through the owner API
// only: one goal + quests per leader, a running objective (live
// run signal), an owner ask, a stuck objective, a planned jin
// objective, a goal-less misc objective and one routine per
// leader. Returns the created records' ids/titles for readback.
async function seedViaOwnerApi(serviceUrl) {
  const created = {};
  for (const [leader, secret, goalTitle] of [
    [MARA, MARA_SECRET, 'Mara board goal'],
    [JIN, JIN_SECRET, 'Jin board goal'],
  ]) {
    const goal = await api(serviceUrl, 'POST', `/v1/leaders/${leader}/goals`, secret, {
      title: goalTitle, why: 'Board-first screenshot fixture',
      owner_quote: 'Board screenshot fixture goal', source: 'board-screenshots',
    });
    const quest1 = await api(serviceUrl, 'POST', `/v1/leaders/${leader}/quests`, secret, {
      title: `${leader === MARA ? 'Mara' : 'Jin'} running quest`,
      goal_id: goal.id, summary: 'Screenshot fixture quest',
      done_when: 'Fixture quest is done',
    });
    created[leader] = { goal: goal.id, quests: [quest1.id], objectives: [] };
    const objective = async (body) => {
      const rec = await api(serviceUrl, 'POST', `/v1/leaders/${leader}/objectives`, secret, { form: 'new', ...body });
      created[leader].objectives.push(rec.title);
      return rec;
    };
    if (leader === MARA) {
      const quest2 = await api(serviceUrl, 'POST', `/v1/leaders/${leader}/quests`, secret, {
        title: 'Mara stuck quest', goal_id: goal.id,
        summary: 'Screenshot fixture stuck quest', done_when: 'Fixture quest unstuck',
      });
      created[leader].quests.push(quest2.id);
      await objective({
        title: 'Running fixture objective', goal_id: goal.id, quest: quest1.id,
        waiting_on: 'run', run: 'run-fixture-running',
      });
      const askObj = await objective({
        title: 'Ask fixture objective', goal_id: goal.id, quest: quest1.id,
      });
      await api(serviceUrl, 'POST', `/v1/leaders/${leader}/objectives/${encodeURIComponent(askObj.id)}/ask`, secret, {
        ask: 'Mara board ask?', check_by: '2999-01-20',
      }, { ifMatch: askObj.version ?? 1 });
      await objective({
        title: 'Stuck fixture objective', goal_id: goal.id, quest: quest2.id,
        waiting_on: 'run', check_by: '2999-01-20',
      });
      await objective({ title: 'Misc fixture objective', quest: 'misc' });
      await api(serviceUrl, 'POST', `/v1/leaders/${leader}/routines`, secret, {
        id: 'morning-check', title: 'Morning fixture check', schedule: 'daily 06:00',
        timezone: 'America/Los_Angeles', instructions: 'Run the fixture check.',
        enabled: true, goal_id: goal.id, quest: quest1.id,
      });
    } else {
      await objective({
        title: 'Jin planned objective', goal_id: goal.id, quest: quest1.id,
        waiting_on: 'none',
      });
      await api(serviceUrl, 'POST', `/v1/leaders/${leader}/routines`, secret, {
        id: 'jin-check', title: 'Jin fixture check', schedule: 'daily 07:00',
        timezone: 'America/Los_Angeles', instructions: 'Run the jin fixture check.',
        enabled: true, goal_id: goal.id, quest: quest1.id,
      });
    }
  }
  // The live run signal lands last so it is fresh at capture time.
  await api(serviceUrl, 'PUT', '/v1/signals/run/run-fixture-running', ADMIN_SECRET, {
    body: { state: 'running' },
  });
  console.log(`seeded via owner API: ${JSON.stringify(created)}`);
  return created;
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

// Navigate, wait for `populatedExpr` on the NEW document (per-
// navigation nonce like browser-perf), settle fonts, capture.
async function capture(session, url, vp, fileName, populatedExpr) {
  await session('Emulation.setDeviceMetricsOverride', {
    width: vp.width, height: vp.height, deviceScaleFactor: 1,
    mobile: vp.width < 500,
  });
  await evalJs(session, `try { window.__shotsNonce = undefined; } catch {}`).catch(() => {});
  const nav = await session('Page.navigate', { url });
  if (nav?.errorText) throw new Error(`navigation to ${url} failed: ${nav.errorText}`);
  const deadline = Date.now() + 30000;
  let populated = false;
  while (Date.now() < deadline && !populated) {
    try {
      populated = await evalJs(session,
        `document.readyState === 'complete' && window.__shotsNonce === undefined && (${populatedExpr})`);
    } catch { populated = false; }
    if (!populated) await new Promise((r) => setTimeout(r, 250));
  }
  if (!populated) throw new Error(`page never populated at ${vp.width}x${vp.height}: ${url}`);
  await evalJs(session, `document.fonts.ready.then(() => true)`).catch(() => {});
  await new Promise((r) => setTimeout(r, 350));
  const shot = await session('Page.captureScreenshot', { format: 'png' });
  const path = join(outDir, fileName);
  writeFileSync(path, Buffer.from(shot.data, 'base64'));
  console.log(`screenshot ${vp.width}x${vp.height}: ${path}`);
  return path;
}

async function main() {
  mkdirSync(outDir, { recursive: true });
  const scratch = mkdtempSync(join(tmpdir(), 'quest-board-shots-svc-'));
  const servicePort = await freePort();
  const serviceUrl = `http://127.0.0.1:${servicePort}`;
  const tokenFile = join(scratch, 'tokens.json');
  const token = (id, secret, leader, scopes) => ({
    id, secret, leader, label: `${id}`, scopes, session: null, run: null,
    revoked: false, version: 1,
  });
  writeFileSync(tokenFile, JSON.stringify([
    token('tok-admin', ADMIN_SECRET, null, ['admin']),
    token('tok-mara-rw', MARA_SECRET, MARA, [`read:${MARA}`, `write:${MARA}`]),
    token('tok-jin-rw', JIN_SECRET, JIN, [`read:${JIN}`, `write:${JIN}`]),
  ]));
  const service = spawn(process.execPath, [
    join(RUNTIME_ROOT, 'bin', 'quest-service.mjs'), 'serve',
    '--host', '127.0.0.1', '--port', String(servicePort),
    '--db', join(scratch, 'board.db'), '--token-file', tokenFile,
  ], { cwd: scratch, stdio: ['ignore', 'pipe', 'pipe'] });
  service.stderr.on('data', (d) => process.stderr.write(`serve: ${d}`));
  let board = null;
  let chromeChild = null;
  let ws = null;
  let cleanup = () => {};
  try {
    await waitFor(`${serviceUrl}/v1/leaders/${MARA}/board`, { token: MARA_SECRET });
    const seeded = await seedViaOwnerApi(serviceUrl);

    // Real-counterpart proof, logged for the job output: a
    // successful owner-API board readback, a refused read with a
    // bad token, then recovery with the correct token.
    const boardRead = async (secret) => {
      const res = await fetch(`${serviceUrl}/v1/leaders/${MARA}/board`, {
        headers: { Authorization: `Bearer ${secret}` },
      });
      const text = await res.text();
      let parsed = null;
      try { parsed = JSON.parse(text); } catch { /* keep null */ }
      return { status: res.status, body: parsed };
    };
    const okRead = await boardRead(MARA_SECRET);
    const okTitles = (okRead.body?.goals || []).flatMap((g) => (g.objectives || []).map((o) => o.title));
    console.log(`real-counterpart readback: GET /v1/leaders/${MARA}/board status=${okRead.status} goal=${seeded[MARA].goal} objectives=${JSON.stringify(okTitles)}`);
    if (okRead.status !== 200 || !okTitles.includes('Running fixture objective')) {
      throw new Error(`real board readback missing seeded objective: status=${okRead.status} titles=${JSON.stringify(okTitles)}`);
    }
    const refused = await boardRead('qs-shots-bogus-token');
    console.log(`real-counterpart refused: GET /v1/leaders/${MARA}/board (bad token) status=${refused.status}`);
    if (refused.status < 400) {
      throw new Error(`bad-token board read unexpectedly succeeded: status=${refused.status}`);
    }
    const recovered = await boardRead(MARA_SECRET);
    console.log(`real-counterpart recovery: GET /v1/leaders/${MARA}/board status=${recovered.status}`);
    if (recovered.status !== 200) {
      throw new Error(`board read did not recover with the correct token: status=${recovered.status}`);
    }

    const boardPort = await freePort();
    board = createBoardServer({
      questUrl: serviceUrl,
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
      written.push(await capture(session, pageUrl, vp, vp.name,
        `!!document.querySelector('.tack-goal-card')`));
    }
    // Paired mock captures, fetched live (never vendored): the
    // public tack-mock app at the same two viewports.
    for (const vp of VIEWPORTS) {
      written.push(await capture(session, MOCK_URL, vp, vp.mockName,
        `(document.body?.innerText ?? '').trim().length > 200`));
    }
    console.log(JSON.stringify({
      pass: true, service: 'quest-service serve (real counterpart)',
      url: pageUrl, mockUrl: MOCK_URL, screenshots: written,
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

await main();

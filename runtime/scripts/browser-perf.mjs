// Browser gate (NOT-1661, [ci] criterion): real Chromium against
// the quest service + board servers with a seeded two-leader
// store of 500 objectives. Five cold navigation-to-visible-
// populated-board timings, each must be < 2000 ms; then a write
// through the service must appear on the next board reload.
// Dependency-free CDP (Node 22 global WebSocket + fetch).
//
// Usage:
//   node runtime/scripts/browser-perf.mjs [--target serve|fake]
//     [--out timings.json] [--screenshot board.png] [--runs 5]
//     [--threshold-ms 2000] [--chrome PATH]
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
const target = opt('--target', 'serve');
const runs = Number(opt('--runs', '5'));
const thresholdMs = Number(opt('--threshold-ms', '2000'));
const outPath = opt('--out', null);
const screenshotPath = opt('--screenshot', null);
const chromeOpt = opt('--chrome', process.env.CHROME_BIN ?? null);
const winW = opt('--width', '1440');
const winH = opt('--height', '900');
const objectivesPerLeader = 250;
const LEADERS = ['mara', 'june'];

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

function seedRecords() {
  const goals = []; const quests = []; const objectives = []; const tokens = [
    { id: 'tok-admin', secret: 'perf-admin', leader: null, label: 'perf admin', scopes: ['admin'], session: null, run: null, revoked: false, version: 1 },
  ];
  for (const leader of LEADERS) {
    tokens.push(
      { id: `tok-${leader}-write`, secret: `perf-${leader}-write`, leader, label: 'perf writer', scopes: [`write:${leader}`, `read:${leader}`], session: `claude:perf-${leader}`, run: null, revoked: false, version: 1 },
    );
    goals.push({
      id: `${leader}/G1`, leader, title: `Perf goal ${leader}`, why: 'perf',
      priority: 1, review_date: null, state: 'active', banner: null, color: null, version: 1,
    });
    quests.push({
      id: `${leader}/G1/Q1`, leader, goal_id: `${leader}/G1`, title: `Perf quest ${leader}`,
      summary: null, state: 'active', done_when: 'perf done', by: null, done: null, version: 1, extra: {},
    });
    for (let n = 1; n <= objectivesPerLeader; n += 1) {
      objectives.push({
        id: `${leader}/P${n}`, leader,
        title: `PerfObjective-${leader}-${String(n).padStart(3, '0')} seeded work item`,
        label: null, owner: `leader:${leader}`, session: `claude:perf-${leader}`,
        raised_in: `claude:perf-${leader}`, status: n % 10 === 0 ? 'done' : 'active',
        waiting_on: 'none', check_by: null, goal_id: `${leader}/G1`, quest: `${leader}/G1/Q1`,
        no_goal_reason: null, parent: null, depends_on: [], keys: [], skip: false,
        action_class: 'internal', done_tier: 'file',
        done_check: `perf output ${leader} ${n} exists`, client: null, wake: false,
        handed_over: false, reported: false, ask: null, asked_at: null,
        proposal_ids: [], recommendations: null, dealer_issue: null,
        routine_id: null, routine_firing_id: null, version: 1,
      });
    }
  }
  return { goals, quests, objectives, tokens };
}

async function startServer(scratch, records) {
  const servicePort = await freePort();
  const serviceUrl = `http://127.0.0.1:${servicePort}`;
  const bin = join(RUNTIME_ROOT, 'bin', 'quest-service.mjs');
  let child;
  if (target === 'fake') {
    const fixturePath = join(scratch, 'fixture.json');
    writeFileSync(fixturePath, JSON.stringify({
      tokens: records.tokens, goals: records.goals, quests: records.quests,
      objectives: records.objectives, focus: {},
    }));
    child = spawn(process.execPath, [bin, 'fake', '--host', '127.0.0.1',
      '--port', String(servicePort), '--fixtures', fixturePath],
      { cwd: scratch, stdio: ['ignore', 'pipe', 'pipe'] });
  } else if (target === 'serve') {
    const dbPath = join(scratch, 'perf.db');
    const tokenFile = join(scratch, 'tokens.json');
    writeFileSync(tokenFile, JSON.stringify(records.tokens));
    const { SqliteRepository } = await import(join(RUNTIME_ROOT, 'src/sqlite_repository.mjs'));
    const repo = new SqliteRepository(dbPath);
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
    child = spawn(process.execPath, [bin, 'serve', '--host', '127.0.0.1',
      '--port', String(servicePort), '--db', dbPath, '--token-file', tokenFile],
      { cwd: scratch, stdio: ['ignore', 'pipe', 'pipe'] });
  } else {
    throw new Error(`unknown --target ${target} (serve|fake)`);
  }
  child.stderr.on('data', (d) => process.stderr.write(`${target}: ${d}`));
  await waitFor(`${serviceUrl}/v1/leaders/${LEADERS[0]}/board`, { token: `perf-${LEADERS[0]}-write` });
  return { child, serviceUrl, servicePort };
}

// Minimal CDP client over the Node 22 global WebSocket.
class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 0;
    this.pending = new Map();
    this.eventListeners = new Set();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.method) {
        for (const fn of [...this.eventListeners]) fn(msg);
        return;
      }
      if (msg.id != null && this.pending.has(msg.id)) {
        const { resolvePromise, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(JSON.stringify(msg.error)));
        else resolvePromise(msg.result);
      }
    });
  }
  // Subscribe to CDP events (messages with a method and no id).
  // Returns an unsubscribe function.
  onEvent(fn) {
    this.eventListeners.add(fn);
    return () => this.eventListeners.delete(fn);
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
  const userDataDir = mkdtempSync(join(tmpdir(), 'quest-chrome-'));
  // A headless launch must never inherit a (possibly malformed) dbus
  // or display address from the environment: on CI that made Chrome
  // loop "Could not parse server address" and never expose DevTools.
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
    `--user-data-dir=${userDataDir}`, `--window-size=${winW},${winH}`, 'about:blank',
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
    child, ws, session, cdp, sessionId,
    cleanup: () => rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }),
  };
}

async function evalJs(session, expression) {
  const res = await session('Runtime.evaluate', { expression, returnByValue: true });
  if (res.exceptionDetails) throw new Error(JSON.stringify(res.exceptionDetails).slice(0, 400));
  return res.result?.value;
}

// Page.navigate resolves as soon as the navigation is requested; it
// does not wait for the new document. On run two and later the
// previous document already satisfies the populated check, so polling
// that check alone can record a "cold" time for a load that has not
// happened yet. Tie the wait to this navigation's own new document
// two ways, either of which alone would suffice:
//   1. a Page.frameNavigated event for the main frame whose loaderId
//      matches the loaderId returned by this Page.navigate (the
//      listener is registered before the navigate is sent, so an
//      event racing the navigate response is not lost), and
//   2. a per-navigation marker property set on the old document's
//      window before navigating: it is present in the old document
//      (so the populated check cannot pass there) and absent in the
//      new document, whose window starts fresh.
export function newDocumentPopulatedExpression(nonce, populatedExpr) {
  void nonce;
  return `(window.__questPerfNonce === undefined && (${populatedExpr}))`;
}

export async function navigateAndWaitForPopulated({
  session, cdp, sessionId, url, populatedExpr, nonce,
  evalInPage = evalJs, timeoutMs = 15000, pollMs = 25,
}) {
  const seenFrames = [];
  const off = cdp.onEvent((msg) => {
    if (msg.sessionId != null && sessionId != null && msg.sessionId !== sessionId) return;
    if (msg.method !== 'Page.frameNavigated') return;
    const frame = msg.params?.frame;
    if (frame && !frame.parentId) seenFrames.push(frame);
  });
  try {
    try {
      await evalInPage(session, `window.__questPerfNonce = ${JSON.stringify(nonce)}; true`);
    } catch { /* old document already gone; the loaderId gate remains */ }
    const nav = await session('Page.navigate', { url });
    if (nav?.errorText) throw new Error(`navigation failed: ${nav.errorText}`);
    const loaderId = nav?.loaderId || null;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const hasNewFrame = loaderId
        ? seenFrames.some((f) => f.loaderId === loaderId)
        : seenFrames.length > 0;
      if (hasNewFrame) {
        let visible = false;
        try {
          visible = await evalInPage(session, newDocumentPopulatedExpression(nonce, populatedExpr));
        } catch { visible = false; }
        if (visible) return { loaderId, frameId: nav?.frameId ?? null };
      }
      await new Promise((r) => setTimeout(r, pollMs));
    }
    throw new Error(`populated board never became visible on the new document for ${url}`);
  } finally {
    off?.();
  }
}

async function main() {
  const scratch = mkdtempSync(join(tmpdir(), 'quest-perf-'));
  const records = seedRecords();
  const { child: service, serviceUrl } = await startServer(scratch, records);
  const boardPort = await freePort();
  const board = spawn(join(RUNTIME_ROOT, 'bin', 'quest-board'), [
    'serve', '--quest-url', serviceUrl, '--leader', LEADERS[0],
    '--quest-token', `perf-${LEADERS[0]}-write`,
    '--host', '127.0.0.1', '--port', String(boardPort),
  ], { cwd: scratch, stdio: ['ignore', 'pipe', 'pipe'] });
  board.stderr.on('data', (d) => process.stderr.write(`board: ${d}`));
  const pageUrl = `http://127.0.0.1:${boardPort}/`;
  await waitFor(pageUrl);

  const chrome = findChrome(chromeOpt);
  const { child: chromeChild, ws, session, cdp, sessionId, cleanup } = await launchChrome(chrome);
  const timings = [];
  const result = { target, url: pageUrl, serviceUrl, runs, thresholdMs, timings, writeVisibleAfterReload: false };
  try {
    await session('Page.enable');
    await session('Runtime.enable');
    await session('Network.enable');
    await session('Network.setCacheDisabled', { cacheDisabled: true });
    // The journal draws objective rows from its data script into
    // #page under an uppercase transform, so read #page's text (the
    // rendered rows, not the JSON and not the upper-cased innerText).
    const populated = `document.readyState === 'complete'
      && document.body != null
      && (document.getElementById('page')?.textContent ?? '').includes('PerfObjective-${LEADERS[0]}-001')`;
    for (let i = 0; i < runs; i += 1) {
      await session('Network.clearBrowserCache');
      const started = performance.now();
      // Wait for THIS navigation's new document (frameNavigated with
      // its loaderId, marker absent) before recording the time; the
      // previous run's populated board must never satisfy the check.
      await navigateAndWaitForPopulated({
        session, cdp, sessionId, url: pageUrl, populatedExpr: populated,
        nonce: `perf-run-${i}-${Date.now()}`,
      });
      const ms = Math.round((performance.now() - started) * 10) / 10;
      timings.push(ms);
      console.log(`cold run ${i + 1}: ${ms} ms`);
    }
    if (screenshotPath) {
      const shot = await session('Page.captureScreenshot', { format: 'png' });
      writeFileSync(screenshotPath, Buffer.from(shot.data, 'base64'));
    }
    // A write through the service appears on the next reload.
    const leader = LEADERS[0];
    const res = await fetch(`${serviceUrl}/v1/leaders/${leader}/objectives`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer perf-${leader}-write`,
        'Idempotency-Key': `perf-write-${Date.now()}` },
      body: JSON.stringify({ form: 'new', id: `${leader}/PERF-WRITE`,
        title: 'PerfObjective-WRITE after reload check', goal_id: `${leader}/G1`, quest: `${leader}/G1/Q1` }),
    });
    if (res.status >= 400) throw new Error(`perf write refused: ${res.status} ${await res.text()}`);
    try {
      await navigateAndWaitForPopulated({
        session, cdp, sessionId, url: pageUrl,
        populatedExpr: `(document.getElementById('page')?.textContent ?? '').includes('PerfObjective-WRITE')`,
        nonce: `perf-write-${Date.now()}`,
      });
      result.writeVisibleAfterReload = true;
    } catch {
      throw new Error('write did not appear on next reload');
    }
  } finally {
    try { ws.close(); } catch { /* gone */ }
    chromeChild.kill('SIGKILL');
    service.kill('SIGTERM');
    board.kill('SIGTERM');
    // A just-killed Chrome can still be flushing its profile; removing
    // the user-data dir before it exits races (ENOTEMPTY on macOS) and
    // would mask the gate result recorded above. Wait for the exit,
    // then clean up best-effort: a leftover temp dir must never fail
    // a gate whose timings were already measured.
    await new Promise((resolvePromise) => {
      const timer = setTimeout(resolvePromise, 5000);
      chromeChild.once('exit', () => { clearTimeout(timer); resolvePromise(); });
    });
    try { cleanup(); } catch { /* best-effort temp cleanup */ }
    try { rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* best-effort */ }
  }
  result.maxMs = Math.max(...timings);
  result.pass = timings.length === runs && timings.every((ms) => ms < thresholdMs)
    && result.writeVisibleAfterReload;
  if (outPath) writeFileSync(outPath, `${JSON.stringify(result, null, 2)}\n`);
  console.log(JSON.stringify(result, null, 2));
  if (!result.pass) process.exit(1);
}

const invokedDirectly = process.argv[1] != null
  && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (invokedDirectly) await main();

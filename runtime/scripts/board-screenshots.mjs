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
// On a /goal capture path (NOT-1784) the same run additionally
// proves the goal slice on this counterpart: direct focused-quest
// open, a scoped objective create + goal-page readback, a
// no-write-scope refusal, and recovery (proveGoalCounterpart).
// On an /objective capture path (NOT-1785) it proves the run
// slice instead: the seeded passed run opens with its decision,
// account and evidence, an unknown run is explicit, a foreign
// selection is refused, and the passed run recovers
// (proveObjectiveCounterpart).
// On a /knowledge capture path (NOT-1789) it proves the knowledge
// slice: each seeded run's pack shows only its recorded citation,
// an unknown run is explicit, a local-file ingest succeeds once
// beside a definitive failed ingest, a foreign scope is refused,
// and the pack recovers (proveKnowledgeCounterpart).
//
// Capture is gated on the NEW document committing for the target
// URL (new main-frame loaderId, then load, then a location.href +
// route-selector check); a stale document, an unchanged loaderId, a
// route mismatch or a timeout fails the run naming the URL and no
// PNG is written for that capture. The timeout bounds the WHOLE
// navigation + verification operation — including pending CDP calls
// (Page.getFrameTree / Page.navigate / Page.reload and the
// route-check Runtime.evaluate) — so an unresponsive mock rejects
// at the deadline naming the URL instead of hanging until the CI
// job times out. Sibling Tack views reuse this script via
// --path / --mock-route (plus --selector /
// --mock-selector for their route-specific element).
//
// With --installed-prefix DIR (NOT-1789 knowledge CI step) the real
// counterpart AND the board are the installed candidate: both
// quest-service and quest-board are spawned from
// DIR/node_modules/.bin (a bare .bin dir also works) and the
// source-tree board server is never imported or started. A prefix
// whose binaries are missing fails the run naming the missing
// binary — there is no fallback to the checkout. CI packs
// runtime/, installs the tarball offline into the prefix, and
// passes it for the knowledge capture so the proof exercises the
// actual installed component, not the source tree.
//
// Usage:
//   node runtime/scripts/board-screenshots.mjs [--out-dir DIR]
//     [--chrome PATH] [--mock-url URL] [--path PATH]
//     [--mock-route HASH_ROUTE] [--selector CSS] [--mock-selector CSS]
//     [--installed-prefix DIR]
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// NOTE: no static import of ../src/board-server.mjs. The default
// (source-tree) mode dynamically imports createBoardServer in
// main(); the installed-candidate mode never loads it, so an
// --installed-prefix run cannot silently exercise the checkout.
// The one helper the proofs need (scoped-selection parsing) is
// defined locally below with the same semantics.
function parseGoalSelection(value) {
  const raw = String(value ?? '');
  const sep = raw.indexOf('::');
  if (sep > 0) return { leader: raw.slice(0, sep), id: raw.slice(sep + 2) };
  return { leader: '', id: raw };
}

const HERE = dirname(fileURLToPath(import.meta.url));
const RUNTIME_ROOT = resolve(HERE, '..');

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};
export const DEFAULT_PATH = '/tack?leader=all';
export const DEFAULT_MOCK_ROUTE = '#/board';
export const DEFAULT_MOCK_URL = 'https://tack-mock-notsofats-projects.vercel.app/app/';
export const VIEWPORTS = [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
];

// --- Route / URL helpers (exported for tests/board-screenshots.test.mjs)

export function slugForRoute(route) {
  const clean = String(route ?? '')
    .split('?')[0]
    .replace(/^#/, '')
    .split('/')
    .filter(Boolean)
    .join('-')
    .replace(/[^a-zA-Z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return clean || 'route';
}

export function screenshotNames(route, vp) {
  const slug = slugForRoute(route);
  return {
    realName: `tack-${slug}-${vp.width}x${vp.height}.png`,
    mockName: `mock-${slug}-${vp.width}x${vp.height}.png`,
  };
}

export function buildMockUrl(mockUrl, mockRoute) {
  const base = String(mockUrl ?? DEFAULT_MOCK_URL).split('#')[0];
  if (!mockRoute) return base;
  const route = mockRoute.startsWith('#')
    ? mockRoute
    : `#${mockRoute.startsWith('/') ? mockRoute : `/${mockRoute}`}`;
  return `${base}${route}`;
}

export function buildTargetUrl(baseUrl, path) {
  const p = String(path ?? DEFAULT_PATH);
  if (/^https?:\/\//.test(p)) return p;
  const base = String(baseUrl).replace(/\/+$/, '');
  return `${base}${p.startsWith('/') ? p : `/${p}`}`;
}

export function urlsMatch(actual, target) {
  if (actual == null || target == null) return false;
  if (actual === target) return true;
  try {
    return new URL(actual).href === new URL(target).href;
  } catch {
    return false;
  }
}

// Current Chrome CDP splits the fragment out of a frame's URL:
// Page.frameNavigated reports `"url":"https://…/app/"` plus a
// separate `"urlFragment":"#/board"`, so frame.url alone never
// equals a hash-route target (this falsely route-mismatched the
// mock capture in CI, PR #66 @ 936865f, while the hash-less real
// captures passed). Reconstruct the committed document URL before
// comparing. Older Chrome folds the fragment into url and sends no
// urlFragment, in which case url is used unchanged (never doubled).
export function frameDocumentUrl(frame) {
  const url = frame?.url;
  if (!url) return url ?? null;
  const fragment = frame?.urlFragment;
  if (!fragment || url.includes('#')) return url;
  return `${url}${fragment.startsWith('#') ? fragment : `#${fragment}`}`;
}

export function routeCheckExpression(targetUrl, selector) {
  void targetUrl;
  return `({ href: location.href, ok: !!document.querySelector(${JSON.stringify(selector)}) })`;
}

// Race a promise against a deadline. The underlying CDP call may
// never settle (unresponsive target); the race still rejects at the
// deadline with the caller's URL-naming error. Promise.race keeps a
// handler on the losing promise, so a late rejection stays handled.
async function withTimeout(promise, ms, makeError) {
  if (ms <= 0) throw makeError();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(makeError()), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

const MARA = 'mara';
const JIN = 'jin';
const ADMIN_SECRET = 'qs-shots-admin';
const MARA_SECRET = 'qs-shots-mara-rw';
const JIN_SECRET = 'qs-shots-jin-rw';

// Resolve the installed candidate's binaries from an install
// prefix (DIR/node_modules/.bin, or DIR itself when it is a .bin
// directory). Both binaries must exist; a missing one fails naming
// it — an installed-mode run never falls back to source-tree bins.
// Exported for tests/board-screenshots.test.mjs.
export function resolveInstalledBinaries(installedPrefix) {
  if (!installedPrefix) {
    throw new Error('installed candidate: --installed-prefix is required to resolve installed binaries');
  }
  const root = resolve(String(installedPrefix));
  const binDir = basename(root) === '.bin' ? root : join(root, 'node_modules', '.bin');
  const questService = join(binDir, 'quest-service');
  const questBoard = join(binDir, 'quest-board');
  for (const bin of [questService, questBoard]) {
    if (!existsSync(bin)) {
      throw new Error(
        `installed candidate binary missing: ${bin} (install the packed @not-so-fat/quest-service candidate into ${root} first)`,
      );
    }
  }
  return { binDir, questService, questBoard };
}

// CLI args for the installed quest-board equivalent of the
// in-process createBoardServer config used in source-tree mode:
// Tack shell on, both configured leaders with their own grants,
// pointing at the (installed) quest-service counterpart.
// Exported for tests/board-screenshots.test.mjs.
export function buildInstalledBoardArgs({ serviceUrl, boardPort }) {
  return [
    'serve', '--tack',
    '--host', '127.0.0.1', '--port', String(boardPort),
    '--quest-url', serviceUrl,
    '--leader', MARA, '--leader', JIN,
    '--leader-token', `${MARA}=${MARA_SECRET}`,
    '--leader-token', `${JIN}=${JIN_SECRET}`,
  ];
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
      // NOT-1785 (tack.run.v1): a checked objective with a real
      // attempt + stored result, seeded through the owner API only
      // (manual claim -> accept -> complete, one evidence line, and
      // the run result submitted with the admin grant), so the
      // /objective capture reads back a genuine passed run.
      const checked = await objective({
        title: 'Checked fixture objective', goal_id: goal.id, quest: quest1.id,
        waiting_on: 'run', done_check: 'fixture jig record passes', check_by: '2999-01-20',
      });
      created[leader].checked = { objectiveId: checked.id, run: 'run-check-passed' };
      const claim = await api(serviceUrl, 'POST',
        `/v1/leaders/${leader}/objectives/${encodeURIComponent(checked.id)}/claim`, secret, {
          run: 'run-check-passed', session: 'claude:screenshot-session-1',
          session_override: 'claude:screenshot-session-1',
        }, { ifMatch: checked.version ?? 1 });
      const attempt = claim.attempt;
      await api(serviceUrl, 'POST',
        `/v1/leaders/${leader}/objectives/${encodeURIComponent(checked.id)}/attempts/${encodeURIComponent(attempt.id)}/accept`,
        secret, { run: 'run-check-passed' }, { ifMatch: attempt.version ?? 1 });
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 1100));
      await api(serviceUrl, 'POST',
        `/v1/leaders/${leader}/objectives/${encodeURIComponent(checked.id)}/attempts/${encodeURIComponent(attempt.id)}/complete`,
        secret, { run: 'run-check-passed' }, { ifMatch: 2 });
      await api(serviceUrl, 'POST',
        `/v1/leaders/${leader}/objectives/${encodeURIComponent(checked.id)}/evidence`, secret, {
          body: 'Fixture check evidence from the screenshot run',
        }, { ifMatch: checked.version ?? 1 });
      await api(serviceUrl, 'POST', '/v1/runs/run-check-passed/result', ADMIN_SECRET, {
        schema: 'agent-result/1', run: 'run-check-passed', status: 'complete',
        summary: 'Fixture run reached the mark',
        detail: 'The fixture arm reached the jig mark.',
        evidence: ['Fixture jig record from the screenshot run'],
        ledger: checked.id,
        // NOT-1789 (tack.knowledge.v1): the passed run's recorded
        // citation, read back on the Knowledge pack for this run.
        sources: ['fixture-timings.csv'],
        verified: [{
          claim: 'the fixture arm reaches the mark',
          failed_first: 'fixture reading stayed red',
          passes_now: 'fixture reading turned green',
        }],
        unverified: [],
      });
      // NOT-1789: a second, failed attempt on the same objective
      // citing a different source, so the Knowledge capture can
      // switch runs and only the citing run shows its reference.
      const checkedNow = await api(serviceUrl, 'GET',
        `/v1/leaders/${leader}/objectives/${encodeURIComponent(checked.id)}`, secret);
      const claimFailed = await api(serviceUrl, 'POST',
        `/v1/leaders/${leader}/objectives/${encodeURIComponent(checked.id)}/claim`, secret, {
          run: 'run-check-failed', session: 'claude:screenshot-session-2',
          session_override: 'claude:screenshot-session-2',
        }, { ifMatch: checkedNow.version ?? 1 });
      const failedAttempt = claimFailed.attempt;
      await api(serviceUrl, 'POST',
        `/v1/leaders/${leader}/objectives/${encodeURIComponent(checked.id)}/attempts/${encodeURIComponent(failedAttempt.id)}/accept`,
        secret, { run: 'run-check-failed' }, { ifMatch: failedAttempt.version ?? 1 });
      await api(serviceUrl, 'POST',
        `/v1/leaders/${leader}/objectives/${encodeURIComponent(checked.id)}/attempts/${encodeURIComponent(failedAttempt.id)}/fail`,
        secret, { run: 'run-check-failed' }, { ifMatch: 2 });
      await api(serviceUrl, 'POST', '/v1/runs/run-check-failed/result', ADMIN_SECRET, {
        schema: 'agent-result/1', run: 'run-check-failed', status: 'failed',
        summary: 'Fixture run missed the mark',
        detail: 'The fixture arm missed the jig mark.',
        evidence: ['Failed fixture reading from the screenshot run'],
        ledger: checked.id,
        sources: ['fixture-failed-note.txt'],
        verified: [],
        unverified: [{ claim: 'the fixture arm reaches the mark', because: 'fixture reading stayed red' }],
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

// tack.goal.v1 real-counterpart proof (NOT-1784): when the capture
// path is a goal page, exercise THAT path — not only the generic
// board read — against the real serve counterpart. Opens the
// requested quest directly (focus marker + contract header),
// creates an objective there through the board's scoped write
// (/actions/create; the board server holds the leader's own write
// grant, no token reaches the page), reads it back on a reload of
// the goal page, then proves the no-write-scope refusal (explicit
// unavailable goal page with no form, definitive create refusal)
// and recovery on the goal path. Any mismatch throws, so CI can
// never pass on a fabricated goal success. Runs after the captures
// so the proof objective never alters the paired screenshots; the
// seeded service is throwaway temp state either way. Exported for
// tests/board-screenshots.test.mjs.
export async function proveGoalCounterpart({ base, goalPath, fetchFn = fetch }) {
  const root = String(base).replace(/\/+$/, '');
  const parsed = new URL(goalPath, `${root}/`);
  const goalSel = parseGoalSelection(parsed.searchParams.get('goal') ?? '');
  const questSel = parseGoalSelection(parsed.searchParams.get('quest') ?? '');
  const leader = goalSel.leader || questSel.leader || '';
  const goalId = goalSel.id || '';
  const questId = questSel.id || '';
  if (!leader || !goalId || !questId) {
    throw new Error(`goal counterpart proof needs leader/goal/quest selections in ${goalPath}`);
  }
  const title = 'Goal counterpart fixture objective';
  const getGoal = async (path) => {
    const res = await fetchFn(`${root}${path.startsWith('/') ? path : `/${path}`}`);
    return { status: res.status, headers: res.headers, text: await res.text() };
  };
  const postCreate = async (body) => {
    const res = await fetchFn(`${root}/actions/create`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': body.idempotency_key,
      },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    let parsedBody = null;
    try { parsedBody = JSON.parse(text); } catch { /* keep null */ }
    return { status: res.status, body: parsedBody, text };
  };
  const focusMarker = `data-focus-quest="${leader}::${questId}"`;

  // Direct open of the requested quest on the goal path.
  const opened = await getGoal(parsed.pathname + parsed.search);
  console.log(`real-counterpart goal open: GET ${goalPath} status=${opened.status} x-tack-goal=${opened.headers.get('x-tack-goal')}`);
  if (opened.status !== 200 || opened.headers.get('x-tack-goal') !== 'tack.goal.v1'
    || !opened.text.includes(focusMarker)) {
    throw new Error(`goal counterpart direct open failed: status=${opened.status} focus=${opened.text.includes(focusMarker)}`);
  }

  // Create in that quest through the scoped board write.
  const created = await postCreate({
    leader, goal_id: goalId, quest: questId, place: 'quest',
    title, idempotency_key: 'goal-counterpart-objective-1',
  });
  console.log(`real-counterpart goal create: POST /actions/create status=${created.status} ok=${created.body?.ok} quest=${created.body?.objective?.quest}`);
  if (created.status !== 201 || created.body?.ok !== true
    || created.body?.objective?.quest !== questId || created.body?.objective?.title !== title) {
    throw new Error(`goal counterpart create failed: status=${created.status} body=${created.text.slice(0, 300)}`);
  }

  // Readback on a reload of the goal path.
  const readback = await getGoal(parsed.pathname + parsed.search);
  console.log(`real-counterpart goal readback: GET ${goalPath} status=${readback.status} objective=${created.body.objective.id}`);
  if (readback.status !== 200 || !readback.text.includes(title)) {
    throw new Error(`goal counterpart readback missing created objective: status=${readback.status}`);
  }

  // Refusal without write scope: an unconfigured leader's goal is an
  // explicit unavailable page with no form, and its create is refused
  // definitively (nothing persists, no other scope leaks).
  const unavailable = await getGoal(`/goal?goal=${encodeURIComponent('nobody::nobody/G1')}`);
  const refused = await postCreate({
    leader: 'nobody', goal_id: 'nobody/G1', quest: 'nobody/G1/Q2', place: 'quest',
    title: 'Goal counterpart foreign objective', idempotency_key: 'goal-counterpart-foreign-1',
  });
  console.log(`real-counterpart goal refused: unavailable page=${unavailable.text.includes('Unavailable')} create status=${refused.status} code=${refused.body?.code}`);
  if (!unavailable.text.includes('Unavailable') || unavailable.text.includes('tack-new-objective-form')
    || refused.body?.ok !== false || refused.body?.definitive !== true) {
    throw new Error(`goal counterpart refusal case failed: unavailable=${unavailable.text.includes('Unavailable')} refused=${JSON.stringify(refused.body)}`);
  }

  // Recovery: the goal path still reads back after the refusal.
  const recovered = await getGoal(parsed.pathname + parsed.search);
  console.log(`real-counterpart goal recovery: GET ${goalPath} status=${recovered.status}`);
  if (recovered.status !== 200 || !recovered.text.includes(title)) {
    throw new Error(`goal counterpart readback did not recover: status=${recovered.status}`);
  }
  return {
    leader, goalId, questId, title,
    objectiveId: created.body.objective.id,
  };
}

// Slice out the <section> element whose opening tag carries the
// marker attribute, honouring nested sections. Returns null when
// no such section (or no matching close) exists — callers must
// treat null as absent, never fall back to whole-page substrings.
// Exported for tests/board-screenshots.test.mjs.
export function sectionContainingMarker(text, marker) {
  const idx = String(text).indexOf(marker);
  if (idx < 0) return null;
  const start = text.lastIndexOf('<section', idx);
  if (start < 0) return null;
  const tagEnd = text.indexOf('>', start);
  if (tagEnd < 0 || tagEnd < idx) return null;
  let depth = 0;
  const re = /<section\b[^>]*>|<\/section\s*>/g;
  re.lastIndex = start;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (m[0].startsWith('</')) {
      depth -= 1;
      if (depth === 0) return text.slice(start, re.lastIndex);
    } else if (!m[0].endsWith('/>')) {
      depth += 1;
    }
  }
  return null;
}

export function selectedRunSection(text, run) {
  return sectionContainingMarker(text, `data-run="${run}"`);
}

export function objectiveEvidenceSection(text) {
  return sectionContainingMarker(text, 'data-route-slot="objective-evidence"');
}

// tack.run.v1 real-counterpart proof (NOT-1785): when the capture
// path is an objective page, exercise THAT path against the real
// serve counterpart seeded above — the passed run opens with its
// Passed decision, account/session and evidence on the deep link,
// an unknown run is an explicit notice, a selection for a leader
// with no grant is an explicit unavailable page leaking no data,
// and the passed run recovers on reload. Any mismatch throws, so
// CI can never pass on a fabricated run success. Runs after the
// captures. Exported for tests/board-screenshots.test.mjs.
export async function proveObjectiveCounterpart({ base, objectivePath, fetchFn = fetch }) {
  const root = String(base).replace(/\/+$/, '');
  const parsed = new URL(objectivePath, `${root}/`);
  const objectiveSel = parseGoalSelection(parsed.searchParams.get('objective') ?? '');
  const leader = objectiveSel.leader || '';
  const objectiveId = objectiveSel.id || '';
  const run = parsed.searchParams.get('run') || '';
  if (!leader || !objectiveId || !run) {
    throw new Error(`objective counterpart proof needs leader/objective/run selections in ${objectivePath}`);
  }
  const getObjective = async (path) => {
    const res = await fetchFn(`${root}${path.startsWith('/') ? path : `/${path}`}`);
    return { status: res.status, headers: res.headers, text: await res.text() };
  };

  // Direct open of the seeded passed run on the deep link. The
  // readback is parsed, not substring-scanned as a whole page: the
  // selected-run section (the <section> carrying
  // data-run="<run>", which also carries its data-decision) must
  // itself contain the Passed decision, the seeded summary, the
  // account/session and the run's result evidence — those values
  // appearing in another run's section or in the objective history
  // must never pass this proof. The seeded objective evidence is
  // unlinked to a run, so it is asserted in the separate
  // objective-evidence history section where it is recorded.
  const seededAccount = 'claude:screenshot-session-1';
  const seededSummary = 'Fixture run reached the mark';
  const seededResultEvidence = 'Fixture jig record from the screenshot run';
  const seededEvidence = 'Fixture check evidence from the screenshot run';
  const runMarker = `data-run="${run}"`;
  const passedRunPresent = (text) => {
    const runSection = selectedRunSection(text, run);
    const historySection = objectiveEvidenceSection(text);
    return runSection != null
      && historySection != null
      && runSection.includes('data-decision="passed"')
      && runSection.includes(seededSummary)
      && runSection.includes(seededAccount)
      && runSection.includes(seededResultEvidence)
      && historySection.includes(seededEvidence);
  };
  const opened = await getObjective(parsed.pathname + parsed.search);
  console.log(`real-counterpart objective open: GET ${objectivePath} status=${opened.status} x-tack-run=${opened.headers.get('x-tack-run')} selectedRun=${opened.text.includes(runMarker)} evidence=${opened.text.includes(seededResultEvidence)}`);
  if (opened.status !== 200 || opened.headers.get('x-tack-run') !== 'tack.run.v1'
    || !passedRunPresent(opened.text)) {
    throw new Error(`objective counterpart passed-run open failed: status=${opened.status} passed=${opened.text.includes('data-decision="passed"')} selectedRun=${opened.text.includes(runMarker)} evidence=${opened.text.includes(seededResultEvidence)}`);
  }

  // Unknown run: explicit notice, never a fabricated selection.
  const unknown = new URLSearchParams(parsed.search);
  unknown.set('run', 'run-counterpart-unknown');
  const unknownPage = await getObjective(`${parsed.pathname}?${unknown.toString()}`);
  console.log(`real-counterpart objective unknown-run: GET run=run-counterpart-unknown status=${unknownPage.status} notice=${unknownPage.text.includes('not found for this objective')}`);
  if (unknownPage.status !== 200 || !unknownPage.text.includes('not found for this objective')) {
    throw new Error('objective counterpart unknown-run case failed: no explicit notice');
  }

  // Refusal without scope: an unconfigured leader's objective is an
  // explicit unavailable page and leaks no other scope's result —
  // neither its summary, its account/session, its seeded evidence,
  // nor the selected-run marker may appear there.
  const unavailable = await getObjective(`/objective?objective=${encodeURIComponent('nobody::nobody/O1')}`);
  const leaked = unavailable.text.includes(seededSummary)
    || unavailable.text.includes(seededAccount)
    || unavailable.text.includes(seededResultEvidence)
    || unavailable.text.includes(seededEvidence)
    || unavailable.text.includes(runMarker);
  console.log(`real-counterpart objective refused: unavailable page=${unavailable.text.includes('Unavailable')} leaked=${leaked}`);
  if (!unavailable.text.includes('Unavailable') || leaked) {
    throw new Error('objective counterpart refusal case failed: foreign selection not explicitly unavailable');
  }

  // Recovery: the deep link still shows the passed run — selected
  // marker, decision, account and seeded evidence — after that.
  const recovered = await getObjective(parsed.pathname + parsed.search);
  console.log(`real-counterpart objective recovery: GET ${objectivePath} status=${recovered.status}`);
  if (recovered.status !== 200 || !passedRunPresent(recovered.text)) {
    throw new Error(`objective counterpart passed-run readback did not recover: status=${recovered.status}`);
  }
  return { leader, objectiveId, run };
}

// tack.knowledge.v1 real-counterpart proof (NOT-1789): when the
// capture path is a knowledge page, exercise THAT path against
// the real serve counterpart seeded above — the passed run's
// pack shows only its recorded citation, switching to the failed
// run shows only that run's, an unknown run is an explicit
// notice, a local-file ingest succeeds once (a failed ingest is
// a definitive refusal and a duplicate replays, neither changing
// the listed sources), a leader with no grant is refused without
// leaking, and the pack recovers. Any mismatch throws, so CI can
// never pass on a fabricated citation. Runs after the captures.
// Exported for tests/board-screenshots.test.mjs.
export async function proveKnowledgeCounterpart({
  base, knowledgePath, objectiveId = 'mara/O2', fetchFn = fetch,
}) {
  const root = String(base).replace(/\/+$/, '');
  const parsed = new URL(knowledgePath, `${root}/`);
  const run = parsed.searchParams.get('run') || '';
  const leaderParam = parsed.searchParams.get('leader') || '';
  const leader = leaderParam && leaderParam !== 'all' ? leaderParam : MARA;
  if (!run) {
    throw new Error(`knowledge counterpart proof needs a run selection in ${knowledgePath}`);
  }
  const seededCited = 'fixture-timings.csv';
  const otherCited = 'fixture-failed-note.txt';
  const uploadedName = 'fixture-knowledge-upload.csv';
  const getKnowledge = async (path) => {
    const res = await fetchFn(`${root}${path.startsWith('/') ? path : `/${path}`}`);
    return { status: res.status, headers: res.headers, text: await res.text() };
  };
  const packOf = (text) => sectionContainingMarker(text, 'data-route-slot="knowledge-pack"');
  const passedPackPresent = (text) => {
    const pack = packOf(text);
    return pack != null
      && pack.includes(`data-run="${leader}::${run}"`)
      && pack.includes(seededCited)
      && !pack.includes(otherCited);
  };
  const postIngest = async (body, key) => {
    const res = await fetchFn(`${root}/knowledge/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    let parsedBody = null;
    try { parsedBody = JSON.parse(text); } catch { /* keep null */ }
    return { status: res.status, body: parsedBody, text };
  };

  // Direct open of the seeded passed run's pack on the deep link:
  // the pack section itself must carry this run's marker and its
  // recorded citation, and must not carry the other run's.
  const opened = await getKnowledge(parsed.pathname + parsed.search);
  console.log(`real-counterpart knowledge open: GET ${knowledgePath} status=${opened.status} x-tack-knowledge=${opened.headers.get('x-tack-knowledge')} pack=${passedPackPresent(opened.text)}`);
  if (opened.status !== 200 || opened.headers.get('x-tack-knowledge') !== 'tack.knowledge.v1'
    || !passedPackPresent(opened.text)) {
    throw new Error(`knowledge counterpart passed-run open failed: status=${opened.status} pack=${passedPackPresent(opened.text)}`);
  }

  // Switch runs: the failed run's pack shows only its citation.
  const switched = await getKnowledge(`/knowledge?leader=${encodeURIComponent(leader)}&run=run-check-failed`);
  const switchedPack = packOf(switched.text);
  console.log(`real-counterpart knowledge switch: GET run=run-check-failed status=${switched.status} pack=${switchedPack != null && switchedPack.includes(otherCited) && !switchedPack.includes(seededCited)}`);
  if (switched.status !== 200 || switchedPack == null
    || !switchedPack.includes(otherCited) || switchedPack.includes(seededCited)) {
    throw new Error('knowledge counterpart run switch failed: packs do not isolate per-run citations');
  }

  // Unknown run: explicit notice, never a fabricated selection.
  const unknown = await getKnowledge(`/knowledge?leader=${encodeURIComponent(leader)}&run=run-counterpart-unknown`);
  console.log(`real-counterpart knowledge unknown-run: status=${unknown.status} notice=${unknown.text.includes('was not found in this scope')}`);
  if (unknown.status !== 200 || !unknown.text.includes('was not found in this scope')) {
    throw new Error('knowledge counterpart unknown-run case failed: no explicit notice');
  }

  // Failed ingest: an empty file name is a definitive refusal.
  const failedIngest = await postIngest(
    { leader, objective_id: objectiveId, filename: '', size: 0 },
    'knowledge-counterpart-empty-1',
  );
  console.log(`real-counterpart knowledge failed ingest: status=${failedIngest.status} definitive=${failedIngest.body?.definitive}`);
  if (failedIngest.status !== 422 || failedIngest.body?.definitive !== true) {
    throw new Error(`knowledge counterpart failed-ingest case failed: status=${failedIngest.status} body=${failedIngest.text.slice(0, 300)}`);
  }

  // Ingest succeeds once; a duplicate submission replays and the
  // source is still listed exactly once (counts cannot inflate).
  const ingestBody = { leader, objective_id: objectiveId, filename: uploadedName, size: 2048 };
  const ingested = await postIngest(ingestBody, 'knowledge-counterpart-upload-1');
  console.log(`real-counterpart knowledge ingest: status=${ingested.status} ok=${ingested.body?.ok} source=${ingested.body?.source?.name}`);
  if (ingested.status !== 200 || ingested.body?.ok !== true || ingested.body?.source?.name !== uploadedName) {
    throw new Error(`knowledge counterpart ingest failed: status=${ingested.status} body=${ingested.text.slice(0, 300)}`);
  }
  const duplicate = await postIngest(ingestBody, 'knowledge-counterpart-upload-1');
  if (duplicate.status !== 200 || duplicate.body?.ok !== true) {
    throw new Error(`knowledge counterpart duplicate ingest failed: status=${duplicate.status} body=${duplicate.text.slice(0, 300)}`);
  }
  const afterIngest = await getKnowledge(parsed.pathname + parsed.search);
  const listed = (afterIngest.text.match(new RegExp(`data-source-name="${uploadedName}"`, 'g')) || []).length;
  console.log(`real-counterpart knowledge ingest readback: listed=${listed}`);
  if (afterIngest.status !== 200 || listed !== 1 || !passedPackPresent(afterIngest.text)) {
    throw new Error(`knowledge counterpart ingest readback failed: listed=${listed} pack=${passedPackPresent(afterIngest.text)}`);
  }

  // Refusal without scope: an unconfigured leader is explicitly
  // unavailable and leaks no other scope's citations or uploads.
  const unavailable = await getKnowledge('/knowledge?leader=nobody&run=run-check-passed');
  const leaked = unavailable.text.includes(seededCited)
    || unavailable.text.includes(otherCited)
    || unavailable.text.includes(uploadedName);
  console.log(`real-counterpart knowledge refused: unavailable page=${unavailable.text.includes('Unavailable')} leaked=${leaked}`);
  if (!unavailable.text.includes('Unavailable') || leaked) {
    throw new Error('knowledge counterpart refusal case failed: foreign scope not explicitly unavailable');
  }

  // Recovery: the deep link still shows the passed run's pack.
  const recovered = await getKnowledge(parsed.pathname + parsed.search);
  console.log(`real-counterpart knowledge recovery: GET ${knowledgePath} status=${recovered.status}`);
  if (recovered.status !== 200 || !passedPackPresent(recovered.text)) {
    throw new Error('knowledge counterpart passed-run readback did not recover');
  }
  return { leader, run, objectiveId, uploaded: uploadedName };
}

// Minimal CDP client over the Node 22 global WebSocket (flatten
// sessions), mirroring browser-perf.mjs.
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
  const userDataDir = mkdtempSync(join(tmpdir(), 'quest-board-shots-'));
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
  const res = await session('Runtime.evaluate', {
    expression, returnByValue: true, awaitPromise: true,
  });
  if (res.exceptionDetails) throw new Error(JSON.stringify(res.exceptionDetails).slice(0, 400));
  return res.result?.value;
}

// Verify the committed document is actually at the target route:
// location.href must match the target URL AND the route-specific
// CSS selector must be present. Polls (SPA routes render after
// load) until the deadline; every failure names the target URL.
export async function verifyRoute({
  session, targetUrl, selector, timeoutMs = 30000, pollMs = 250, evalInPage = evalJs,
}) {
  const deadline = Date.now() + timeoutMs;
  let lastHref = null;
  let lastError = null;
  while (Date.now() < deadline) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    try {
      // Bound each evaluate by the remaining budget: a hung
      // Runtime.evaluate must reject naming the URL at the deadline,
      // not wait out the CI job timeout.
      const res = await withTimeout(
        Promise.resolve().then(() => evalInPage(session, routeCheckExpression(targetUrl, selector))),
        remaining,
        () => new Error(`timed out waiting for route verification Runtime.evaluate for ${targetUrl}`),
      );
      if (res?.href != null) lastHref = res.href;
      if (res && urlsMatch(res.href, targetUrl) && res.ok) return res.href;
    } catch (e) { lastError = e; }
    if (Date.now() >= deadline) break;
    await new Promise((r) => setTimeout(r, pollMs));
  }
  throw new Error(
    `route verification failed for ${targetUrl}: location.href=${lastHref} selector=${selector} not satisfied`
    + (lastError ? ` (${lastError.message ?? lastError})` : ''),
  );
}

// Navigate and wait ONLY for this navigation's new main-frame
// document: a Page.frameNavigated whose loaderId is the one returned
// by Page.navigate (or, when none is returned, any loaderId other
// than the main frame's loaderId before navigating), whose URL
// matches the target, followed by Page.loadEventFired. The listener
// is registered before navigating so a racing commit is not lost.
// A stale document, an unchanged loaderId, a navigation to a
// different page, or a timeout rejects naming the target URL.
// Exported for tests/board-screenshots.test.mjs (fake CDP stream).
export async function navigateAndWaitForDocument({
  session, cdp, sessionId, url, selector,
  timeoutMs = 30000, pollMs = 25, evalInPage = evalJs,
}) {
  // The deadline starts NOW, before any CDP call: it bounds the
  // whole operation (getFrameTree, navigate, possible reload, the
  // commit/load wait and route verification), so a pending CDP
  // request that never resolves rejects naming the URL instead of
  // hanging past the CI job timeout.
  const deadline = Date.now() + timeoutMs;
  const timeoutError = (method) => new Error(
    `timed out waiting for new main-frame document for ${url} (${method} did not resolve within ${timeoutMs}ms)`,
  );
  const boundedSession = async (method, params = {}) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw timeoutError(method);
    return withTimeout(
      Promise.resolve().then(() => session(method, params)),
      remaining,
      () => timeoutError(method),
    );
  };
  const frames = []; // {frame, seq} for main-frame commits
  const loadSeqs = [];
  let seq = 0;
  const off = cdp.onEvent((msg) => {
    if (msg.sessionId != null && sessionId != null && msg.sessionId !== sessionId) return;
    seq += 1;
    if (msg.method === 'Page.frameNavigated') {
      const frame = msg.params?.frame;
      if (frame && !frame.parentId) frames.push({ frame, seq });
    } else if (msg.method === 'Page.loadEventFired') {
      loadSeqs.push(seq);
    }
  });
  try {
    let previousLoaderId = null;
    try {
      const tree = await boundedSession('Page.getFrameTree', {});
      previousLoaderId = tree?.frameTree?.frame?.loaderId ?? tree?.frame?.loaderId ?? null;
    } catch (e) {
      // A deadline expiry is fatal (it names the URL); any other
      // getFrameTree failure just means the old document is gone and
      // the navigate loaderId gate remains.
      if (Date.now() >= deadline || /timed out waiting for new main-frame document/.test(e?.message ?? '')) throw e;
    }
    const nav = await boundedSession('Page.navigate', { url });
    if (nav?.errorText) {
      throw new Error(`navigation to ${url} failed: ${nav.errorText}`);
    }
    const navLoaderId = nav?.loaderId || null;
    if (navLoaderId && previousLoaderId != null && navLoaderId === previousLoaderId) {
      // Page.navigate handed back the CURRENT document's loaderId:
      // no new main-frame document committed for this navigation, so
      // a frameNavigated/load pair carrying that loaderId would be
      // the stale document. Reject naming the URL instead of letting
      // the predicate below match frame.loaderId === navLoaderId.
      throw new Error(
        `unchanged loaderId ${navLoaderId} for ${url}: Page.navigate returned the loaderId of the previous main-frame document; no new document committed`,
      );
    }
    if (!navLoaderId) {
      // No loaderId means Chrome treated this as a same-document
      // navigation — the identical URL including its fragment (the
      // second-viewport mock capture) or a hash-only change. No new
      // document commits and no frameNavigated/load will ever
      // arrive, so waiting would only time out (verified against
      // real Chrome). Force a fresh commit via reload; the gate
      // below then requires a loaderId other than the pre-navigation
      // one, followed by load + route verification, so the stale
      // document still cannot satisfy this capture.
      try {
        await boundedSession('Page.reload', { ignoreCache: true });
      } catch (e) {
        if (/timed out waiting for new main-frame document/.test(e?.message ?? '')) throw e;
        throw new Error(`navigation to ${url} failed: same-document reload: ${e.message ?? e}`);
      }
    }
    while (Date.now() < deadline) {
      const committed = frames.find(({ frame }) => {
        if (!frame.loaderId) return false;
        // Never the previous document, even when Page.navigate
        // returned a loaderId: an unchanged loaderId (== the
        // pre-navigation one) is the stale document, not a commit.
        if (previousLoaderId != null && frame.loaderId === previousLoaderId) return false;
        if (navLoaderId) return frame.loaderId === navLoaderId;
        return true;
      });
      if (committed) {
        const committedUrl = frameDocumentUrl(committed.frame);
        if (!urlsMatch(committedUrl, url)) {
          throw new Error(
            `route mismatch for ${url}: new main-frame document committed at ${committedUrl} (loaderId ${committed.frame.loaderId})`,
          );
        }
        if (loadSeqs.some((s) => s > committed.seq)) {
          const remaining = Math.max(0, deadline - Date.now());
          const href = await verifyRoute({
            session, targetUrl: url, selector,
            timeoutMs: remaining, pollMs: Math.min(250, Math.max(pollMs, 5)), evalInPage,
          });
          return { loaderId: committed.frame.loaderId, frameId: nav?.frameId ?? committed.frame.id, url: committedUrl, href };
        }
      }
      await new Promise((r) => setTimeout(r, pollMs));
    }
    throw new Error(
      `timed out waiting for new main-frame document for ${url} (loaderId=${navLoaderId ?? 'unknown'}, previousLoaderId=${previousLoaderId ?? 'unknown'})`,
    );
  } finally {
    off?.();
  }
}

// Navigate (gated on the new document, see above), verify the route,
// settle fonts, capture. On any failure this throws BEFORE writing
// a PNG, so a failed capture never leaves a misleading file behind.
async function capture({ session, cdp, sessionId, url, vp, fileName, selector, outDir }) {
  const bounded = (promise, label) => withTimeout(promise, 30000, () => new Error(
    `timed out waiting for ${label} for ${url}`,
  ));
  await bounded(session('Emulation.setDeviceMetricsOverride', {
    width: vp.width, height: vp.height, deviceScaleFactor: 1,
    mobile: vp.width < 500,
  }), 'Emulation.setDeviceMetricsOverride');
  await navigateAndWaitForDocument({ session, cdp, sessionId, url, selector });
  await bounded(evalJs(session, `document.fonts.ready.then(() => true)`), 'document.fonts.ready').catch(() => {});
  await new Promise((r) => setTimeout(r, 350));
  const shot = await bounded(session('Page.captureScreenshot', { format: 'png' }), 'Page.captureScreenshot');
  const path = join(outDir, fileName);
  writeFileSync(path, Buffer.from(shot.data, 'base64'));
  console.log(`screenshot ${vp.width}x${vp.height}: ${path}`);
  return path;
}

async function main() {
  const outDir = resolve(opt('--out-dir', 'board-screenshots'));
  const chromeOpt = opt('--chrome', process.env.CHROME_BIN ?? null);
  const realPath = opt('--path', DEFAULT_PATH);
  const mockRoute = opt('--mock-route', DEFAULT_MOCK_ROUTE);
  const realSelector = opt('--selector', '.tack-goal-card');
  const mockSelector = opt('--mock-selector', '.boardgrid');
  const MOCK_URL = buildMockUrl(
    opt('--mock-url', process.env.TACK_MOCK_URL ?? `${DEFAULT_MOCK_URL}#/board`),
    mockRoute,
  );
  mkdirSync(outDir, { recursive: true });
  // Installed-candidate mode (NOT-1789 knowledge CI step): resolve
  // both product binaries from the install prefix up front so a
  // missing install fails before any capture, naming the binary.
  const installedPrefix = opt(
    '--installed-prefix',
    process.env.QUEST_BOARD_INSTALLED_PREFIX ?? null,
  );
  const installed = installedPrefix ? resolveInstalledBinaries(installedPrefix) : null;
  if (installed) {
    console.log(`installed candidate: quest-service=${installed.questService} quest-board=${installed.questBoard}`);
  }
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
  // In installed mode the real counterpart is the installed
  // quest-service binary from the candidate prefix; otherwise the
  // checkout's bin/quest-service.mjs (source-tree mode).
  const service = installed
    ? spawn(installed.questService, [
      'serve',
      '--host', '127.0.0.1', '--port', String(servicePort),
      '--db', join(scratch, 'board.db'), '--token-file', tokenFile,
    ], { cwd: scratch, stdio: ['ignore', 'pipe', 'pipe'] })
    : spawn(process.execPath, [
      join(RUNTIME_ROOT, 'bin', 'quest-service.mjs'), 'serve',
      '--host', '127.0.0.1', '--port', String(servicePort),
      '--db', join(scratch, 'board.db'), '--token-file', tokenFile,
    ], { cwd: scratch, stdio: ['ignore', 'pipe', 'pipe'] });
  service.stderr.on('data', (d) => process.stderr.write(`serve: ${d}`));
  let board = null;
  let boardChild = null;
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
    if (installed) {
      // Installed component under proof: spawn the candidate's
      // quest-board binary against the candidate's quest-service.
      // The source-tree board server is not imported on this path.
      boardChild = spawn(
        installed.questBoard,
        buildInstalledBoardArgs({ serviceUrl, boardPort }),
        { cwd: scratch, stdio: ['ignore', 'pipe', 'pipe'] },
      );
      boardChild.stderr.on('data', (d) => process.stderr.write(`board: ${d}`));
    } else {
      const { createBoardServer } = await import('../src/board-server.mjs');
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
    }
    const pageUrl = buildTargetUrl(`http://127.0.0.1:${boardPort}`, realPath);
    await waitFor(pageUrl);

    const chrome = findChrome(chromeOpt);
    const launched = await launchChrome(chrome);
    chromeChild = launched.child;
    ws = launched.ws;
    cleanup = launched.cleanup;
    const { session, cdp, sessionId } = launched;
    await session('Page.enable');
    await session('Runtime.enable');
    const written = [];
    for (const vp of VIEWPORTS) {
      written.push(await capture({
        session, cdp, sessionId, url: pageUrl, vp,
        fileName: screenshotNames(mockRoute, vp).realName,
        selector: realSelector, outDir,
      }));
    }
    // Paired mock captures, fetched live (never vendored): the
    // public tack-mock app at the same two viewports.
    for (const vp of VIEWPORTS) {
      written.push(await capture({
        session, cdp, sessionId, url: MOCK_URL, vp,
        fileName: screenshotNames(mockRoute, vp).mockName,
        selector: mockSelector, outDir,
      }));
    }
    // tack.goal.v1 counterpart proof, only on a goal capture path:
    // direct quest open, scoped objective create/readback, refusal
    // without write scope, and recovery — all on /goal against the
    // real serve service (see proveGoalCounterpart). After the
    // captures so the proof objective cannot alter the screenshots.
    let goalCounterpart = null;
    if (new URL(pageUrl).pathname === '/goal') {
      goalCounterpart = await proveGoalCounterpart({
        base: `http://127.0.0.1:${boardPort}`,
        goalPath: realPath,
      });
    }
    // tack.run.v1 counterpart proof, only on an objective capture
    // path: passed-run deep link, unknown-run notice, refusal
    // without scope, and recovery — all on /objective against the
    // real serve service (see proveObjectiveCounterpart).
    let objectiveCounterpart = null;
    if (new URL(pageUrl).pathname === '/objective') {
      objectiveCounterpart = await proveObjectiveCounterpart({
        base: `http://127.0.0.1:${boardPort}`,
        objectivePath: realPath,
      });
    }
    // tack.knowledge.v1 counterpart proof, only on a knowledge
    // capture path: per-run packs, unknown-run notice, ingest +
    // failed-ingest retry, refusal without scope, and recovery —
    // all on /knowledge against the real serve service (see
    // proveKnowledgeCounterpart).
    let knowledgeCounterpart = null;
    if (new URL(pageUrl).pathname === '/knowledge') {
      knowledgeCounterpart = await proveKnowledgeCounterpart({
        base: `http://127.0.0.1:${boardPort}`,
        knowledgePath: realPath,
        objectiveId: seeded[MARA].checked?.objectiveId ?? 'mara/O2',
      });
    }
    console.log(JSON.stringify({
      pass: true,
      service: installed
        ? 'installed quest-service + installed quest-board (packed candidate, real counterpart)'
        : 'quest-service serve (real counterpart)',
      installedCandidate: installed
        ? { questService: installed.questService, questBoard: installed.questBoard }
        : null,
      url: pageUrl, mockUrl: MOCK_URL, path: realPath, mockRoute,
      screenshots: written,
      goalCounterpart,
      objectiveCounterpart,
      knowledgeCounterpart,
    }, null, 2));
  } finally {
    try { ws?.close(); } catch { /* gone */ }
    try { chromeChild?.kill('SIGKILL'); } catch { /* gone */ }
    if (board) await new Promise((resolvePromise) => board.close(resolvePromise));
    if (boardChild) {
      boardChild.kill('SIGTERM');
      await Promise.race([
        new Promise((resolvePromise) => boardChild.once('exit', resolvePromise)),
        new Promise((resolvePromise) => setTimeout(resolvePromise, 5000)),
      ]);
      try { boardChild.kill('SIGKILL'); } catch { /* gone */ }
    }
    service.kill('SIGTERM');
    try { cleanup(); } catch { /* best-effort */ }
    try { rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* best-effort */ }
  }
}

const invokedDirectly = process.argv[1] != null
  && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (invokedDirectly) await main();

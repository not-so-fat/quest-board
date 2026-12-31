// NOT-1812: a paired screenshot must only be taken from the NEW
// document committed for the target URL. The previous implementation
// cleared a nonce on the OLD document and then waited for that same
// value, so the stale real Board (which already satisfied the generic
// body-length check) could be captured as the "mock" and CI passed.
//
// These tests drive the navigation wait with a scripted fake CDP
// event stream — no browser. The fake old document is fully
// "populated" (route selector present) at the old URL; the wait must
// not settle until a new main-frame loaderId commits at the target
// URL and the load event fires, and the in-page route check
// (location.href + route selector) must pass on that new document.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildMockUrl,
  buildTargetUrl,
  frameDocumentUrl,
  navigateAndWaitForDocument,
  routeCheckExpression,
  screenshotNames,
  slugForRoute,
  urlsMatch,
  verifyRoute,
} from '../runtime/scripts/board-screenshots.mjs';
// Namespace import for the NOT-1784 goal counterpart proof: tolerant
// of a missing export on a pre-fix tree, so the test below fails on
// its behaviour assertion rather than at module link time.
import * as boardShots from '../runtime/scripts/board-screenshots.mjs';
import { createServer as createHttpServer } from 'node:http';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const REAL_URL = 'http://127.0.0.1:8765/tack?leader=all';
const MOCK_URL = 'https://tack-mock.example/app/#/board';
const OLD_LOADER = 'loader-old';
const NEW_LOADER = 'loader-new';

const tick = () => new Promise((r) => setTimeout(r, 10));

// Fake CDP surface matching browser-perf.mjs / board-screenshots.mjs:
// cdp.onEvent(fn) -> unsubscribe, cdp.emit(msg); session() answers
// Page.getFrameTree / Page.navigate; evalInPage answers the real
// route-check expression against a simulated document.
function fakeBrowser({ navLoaderId = NEW_LOADER, navResult = null, hangOn = null, hangEval = false } = {}) {
  const listeners = new Set();
  const state = {
    // Old document: the stale real Board, fully populated.
    href: REAL_URL,
    selectorPresent: true,
    navigated: false,
    reloaded: false,
  };
  const cdp = {
    onEvent(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    emit(msg) {
      for (const fn of [...listeners]) fn(msg);
    },
  };
  const sessionId = 'session-1';
  async function session(method) {
    if (method === hangOn) return new Promise(() => {}); // never resolves
    if (method === 'Page.getFrameTree') {
      return {
        frameTree: {
          frame: { id: 'frame-1', loaderId: OLD_LOADER, url: REAL_URL },
        },
      };
    }
    if (method === 'Page.navigate') {
      state.navigated = true;
      return navResult ?? { frameId: 'frame-1', loaderId: navLoaderId };
    }
    if (method === 'Page.reload') {
      state.reloaded = true;
      return {};
    }
    throw new Error(`unexpected ${method}`);
  }
  async function evalInPage(_session, expression) {
    if (hangEval) return new Promise(() => {}); // never resolves
    if (expression.includes('location.href')) {
      return { href: state.href, ok: state.selectorPresent };
    }
    throw new Error(`unexpected expression: ${expression.slice(0, 80)}`);
  }
  function frameNavigated(frame) {
    cdp.emit({
      sessionId,
      method: 'Page.frameNavigated',
      params: { frame: { id: 'frame-1', ...frame } },
    });
  }
  function loadFired() {
    cdp.emit({ sessionId, method: 'Page.loadEventFired', params: { timestamp: 1 } });
  }
  // Switch the simulated document to the new one, then emit its
  // commit + load events in CDP order.
  function commitNewDocument({ url = MOCK_URL, loaderId = NEW_LOADER, selectorPresent = true } = {}) {
    state.href = url;
    state.selectorPresent = selectorPresent;
    frameNavigated({ loaderId, url });
    loadFired();
  }
  return { cdp, session, sessionId, evalInPage, state, frameNavigated, loadFired, commitNewDocument };
}

function waitFor(browser, overrides = {}) {
  return navigateAndWaitForDocument({
    session: browser.session,
    cdp: browser.cdp,
    sessionId: browser.sessionId,
    url: MOCK_URL,
    selector: '.boardgrid',
    timeoutMs: 800,
    pollMs: 5,
    evalInPage: browser.evalInPage,
    ...overrides,
  });
}

test('navigation wait ignores the stale populated document until the new main-frame document commits and loads', async () => {
  const browser = fakeBrowser();
  let settled = false;
  const waiting = waitFor(browser, { timeoutMs: 5000 }).then((value) => {
    settled = true;
    return value;
  });

  // Navigated, but the old document is still there and already
  // satisfies any populated/selector check at the OLD href. The wait
  // must not settle on it.
  await tick();
  await tick();
  assert.equal(browser.state.navigated, true);
  assert.equal(browser.state.href, REAL_URL);
  assert.equal(settled, false, 'settled on the stale document before the new navigation committed');

  // A subframe navigation with the new loaderId must not commit it.
  browser.state.href = MOCK_URL;
  browser.cdp.emit({
    sessionId: browser.sessionId,
    method: 'Page.frameNavigated',
    params: {
      frame: {
        id: 'frame-child', parentId: 'frame-1', loaderId: NEW_LOADER, url: MOCK_URL,
      },
    },
  });
  browser.loadFired();
  await tick();
  assert.equal(settled, false, 'settled on a subframe navigation');

  // The old loaderId (unchanged) at the target URL must not release it.
  browser.frameNavigated({ loaderId: OLD_LOADER, url: MOCK_URL });
  browser.loadFired();
  await tick();
  assert.equal(settled, false, 'settled on an unchanged loaderId');

  // New main-frame document commits at the target URL, but load has
  // not fired yet: still waiting.
  browser.frameNavigated({ loaderId: NEW_LOADER, url: MOCK_URL });
  await tick();
  await tick();
  assert.equal(settled, false, 'settled before Page.loadEventFired for the new document');

  // Load fires; the route check (href + selector) now passes on the
  // new document.
  browser.loadFired();
  const result = await waiting;
  assert.equal(settled, true);
  assert.equal(result.loaderId, NEW_LOADER);
  assert.equal(result.href, MOCK_URL);
});

test('stale document with an unchanged loaderId rejects naming the target URL', async () => {
  const browser = fakeBrowser();
  const waiting = waitFor(browser, { timeoutMs: 200 });
  // Attach the rejection assertion before driving events.
  const assertion = assert.rejects(waiting, (err) => {
    assert.match(err.message, /timed out/);
    assert.ok(err.message.includes(MOCK_URL), `error must name the target URL: ${err.message}`);
    return true;
  });
  await tick();
  // Only the stale document "commits" again — same loaderId.
  browser.frameNavigated({ loaderId: OLD_LOADER, url: MOCK_URL });
  browser.loadFired();
  await assertion;
});

test('Page.navigate returning the previous loaderId rejects as unchanged naming the target URL', async () => {
  // Page.getFrameTree reports OLD_LOADER for the current document
  // and Page.navigate returns that SAME loaderId: no new document
  // committed for this navigation. A frameNavigated + load carrying
  // the unchanged loaderId at the target URL must not satisfy the
  // wait (the earlier predicate accepted frame.loaderId ===
  // navLoaderId even when navLoaderId equalled the previous
  // loaderId, so the stale document could settle the capture).
  const browser = fakeBrowser({ navLoaderId: OLD_LOADER });
  const waiting = waitFor(browser, { timeoutMs: 2000 });
  const assertion = assert.rejects(waiting, (err) => {
    assert.match(err.message, /unchanged loaderId/);
    assert.ok(err.message.includes(MOCK_URL), `error must name the target URL: ${err.message}`);
    assert.ok(err.message.includes(OLD_LOADER), `error should name the unchanged loaderId: ${err.message}`);
    return true;
  });
  await tick();
  browser.state.href = MOCK_URL;
  browser.frameNavigated({ loaderId: OLD_LOADER, url: MOCK_URL });
  browser.loadFired();
  await assertion;
});

test('new document for a different page rejects as a route mismatch naming the target URL', async () => {
  const browser = fakeBrowser();
  const waiting = waitFor(browser, { timeoutMs: 5000 });
  const assertion = assert.rejects(waiting, (err) => {
    assert.match(err.message, /route mismatch/);
    assert.ok(err.message.includes(MOCK_URL), `error must name the target URL: ${err.message}`);
    assert.ok(err.message.includes(REAL_URL), `error should name the actual URL: ${err.message}`);
    return true;
  });
  await tick();
  // The navigate's own new loader commits, but at the wrong page.
  browser.commitNewDocument({ url: REAL_URL });
  await assertion;
});

test('new document whose CDP frame URL splits off the fragment (urlFragment) resolves', async () => {
  // Real Chrome (CI, PR #66 @ 936865f): Page.frameNavigated reports
  // `"url":"https://…/app/","urlFragment":"#/board"` — the fragment
  // is NOT part of frame.url. Comparing frame.url verbatim to the
  // hash-route target falsely throws "route mismatch" for the mock
  // even though the committed document is exactly the target page
  // (location.href carries the full `#/board`). The wait must
  // reconstruct the document URL from url + urlFragment.
  const browser = fakeBrowser();
  const waiting = waitFor(browser, { timeoutMs: 5000 }).then((value) => value);
  await tick();
  browser.state.href = MOCK_URL;
  browser.state.selectorPresent = true;
  browser.frameNavigated({
    loaderId: NEW_LOADER,
    url: 'https://tack-mock.example/app/',
    urlFragment: '#/board',
  });
  browser.loadFired();
  const result = await waiting;
  assert.equal(result.loaderId, NEW_LOADER);
  assert.equal(result.url, MOCK_URL);
  assert.equal(result.href, MOCK_URL);
});

test('new document committed at the wrong fragment still rejects as a route mismatch', async () => {
  const browser = fakeBrowser();
  const waiting = waitFor(browser, { timeoutMs: 5000 });
  const assertion = assert.rejects(waiting, (err) => {
    assert.match(err.message, /route mismatch/);
    assert.ok(err.message.includes(MOCK_URL), `error must name the target URL: ${err.message}`);
    return true;
  });
  await tick();
  browser.state.href = 'https://tack-mock.example/app/#/goal';
  browser.frameNavigated({
    loaderId: NEW_LOADER,
    url: 'https://tack-mock.example/app/',
    urlFragment: '#/goal',
  });
  browser.loadFired();
  await assertion;
});

test('same-document navigation with no loaderId reloads and waits for the new document', async () => {
  // Real Chrome: re-navigating to the identical URL including its
  // fragment (the second-viewport mock capture) is a same-document
  // no-op — Page.navigate returns no loaderId and no new document
  // ever commits. The wait must force a reload commit and still
  // gate on a NEW loaderId, never settle on the current document.
  const browser = fakeBrowser({ navResult: { frameId: 'frame-1' } });
  let settled = false;
  const waiting = waitFor(browser, { timeoutMs: 5000 }).then((value) => {
    settled = true;
    return value;
  });
  await tick();
  await tick();
  assert.equal(browser.state.reloaded, true, 'wait did not force a fresh document commit');
  assert.equal(settled, false, 'settled on the stale document after a same-document navigation');
  // The reload commits a new document at the target URL.
  browser.commitNewDocument();
  const result = await waiting;
  assert.equal(settled, true);
  assert.equal(result.loaderId, NEW_LOADER);
  assert.equal(result.href, MOCK_URL);
});

test('route verification failure after commit and load rejects naming the target URL', async () => {
  const browser = fakeBrowser();
  const waiting = waitFor(browser, { timeoutMs: 300 });
  const assertion = assert.rejects(waiting, (err) => {
    assert.ok(err.message.includes(MOCK_URL), `error must name the target URL: ${err.message}`);
    return true;
  });
  await tick();
  // New document at the right URL, but the route selector never appears.
  browser.commitNewDocument({ selectorPresent: false });
  await assertion;
});

test('navigation error rejects naming the target URL', async () => {
  const browser = fakeBrowser({
    navResult: { frameId: 'frame-1', loaderId: NEW_LOADER, errorText: 'net::ERR_NAME_NOT_RESOLVED' },
  });
  await assert.rejects(waitFor(browser, { timeoutMs: 5000 }), (err) => {
    assert.ok(err.message.includes(MOCK_URL), `error must name the target URL: ${err.message}`);
    assert.match(err.message, /ERR_NAME_NOT_RESOLVED/);
    return true;
  });
});

test('route check expression verifies location.href plus the route selector', () => {
  const expr = routeCheckExpression(MOCK_URL, '.boardgrid');
  assert.match(expr, /location\.href/);
  assert.ok(expr.includes('.boardgrid'));
  // urlsMatch is exact after URL normalization.
  assert.equal(urlsMatch(MOCK_URL, MOCK_URL), true);
  assert.equal(urlsMatch(REAL_URL, MOCK_URL), false);
  assert.equal(urlsMatch('https://tack-mock.example/app/#/goal', MOCK_URL), false);
  assert.equal(urlsMatch(null, MOCK_URL), false);
  // CDP frame URLs: fragment split into urlFragment is rejoined;
  // a fragment already folded into url is never doubled.
  assert.equal(
    frameDocumentUrl({ url: 'https://tack-mock.example/app/', urlFragment: '#/board' }),
    MOCK_URL,
  );
  assert.equal(frameDocumentUrl({ url: MOCK_URL }), MOCK_URL);
  assert.equal(frameDocumentUrl({ url: MOCK_URL, urlFragment: '#/board' }), MOCK_URL);
  assert.equal(frameDocumentUrl({ url: REAL_URL }), REAL_URL);
  assert.equal(frameDocumentUrl({}), null);
});

test('screenshot names and target URLs follow the requested route', () => {
  assert.equal(slugForRoute('#/board'), 'board');
  assert.equal(slugForRoute('/tack?leader=all'), 'tack');
  assert.deepEqual(screenshotNames('#/board', { width: 1440, height: 900 }), {
    realName: 'tack-board-1440x900.png',
    mockName: 'mock-board-1440x900.png',
  });
  assert.deepEqual(screenshotNames('#/goal/1', { width: 390, height: 844 }), {
    realName: 'tack-goal-1-390x844.png',
    mockName: 'mock-goal-1-390x844.png',
  });
  // --mock-route replaces any hash on --mock-url; --path is appended
  // to the real board origin (or used verbatim when absolute).
  assert.equal(
    buildMockUrl('https://tack-mock.example/app/#/board', '#/goal'),
    'https://tack-mock.example/app/#/goal',
  );
  assert.equal(
    buildMockUrl('https://tack-mock.example/app/', 'skills'),
    'https://tack-mock.example/app/#/skills',
  );
  assert.equal(
    buildTargetUrl('http://127.0.0.1:8765', '/tack?leader=all'),
    'http://127.0.0.1:8765/tack?leader=all',
  );
  assert.equal(
    buildTargetUrl('http://127.0.0.1:8765/', 'https://example.test/x'),
    'https://example.test/x',
  );
});

// --- Pending CDP calls must be bounded by the navigation deadline ---
// The deadline previously started only AFTER Page.getFrameTree,
// Page.navigate and Page.reload resolved, so an unresponsive mock
// could leave Page.navigate pending forever and CI would time out
// without the script ever naming the target URL. The whole
// navigation + verification operation is now bounded by timeoutMs,
// including every pending CDP request it awaits.

test('Page.navigate that never resolves rejects at the deadline naming the target URL', { timeout: 3000 }, async () => {
  const browser = fakeBrowser({ hangOn: 'Page.navigate' });
  const started = Date.now();
  await assert.rejects(waitFor(browser, { timeoutMs: 300 }), (err) => {
    assert.match(err.message, /timed out/);
    assert.ok(err.message.includes(MOCK_URL), `error must name the target URL: ${err.message}`);
    assert.ok(err.message.includes('Page.navigate'), `error must name the pending call: ${err.message}`);
    return true;
  });
  assert.ok(Date.now() - started < 2500, 'did not reject promptly at the deadline');
});

test('Page.getFrameTree that never resolves rejects at the deadline naming the target URL', { timeout: 3000 }, async () => {
  const browser = fakeBrowser({ hangOn: 'Page.getFrameTree' });
  await assert.rejects(waitFor(browser, { timeoutMs: 300 }), (err) => {
    assert.match(err.message, /timed out/);
    assert.ok(err.message.includes(MOCK_URL), `error must name the target URL: ${err.message}`);
    assert.ok(err.message.includes('Page.getFrameTree'), `error must name the pending call: ${err.message}`);
    return true;
  });
});

test('Page.reload that never resolves rejects at the deadline naming the target URL', { timeout: 3000 }, async () => {
  const browser = fakeBrowser({ navResult: { frameId: 'frame-1' }, hangOn: 'Page.reload' });
  await assert.rejects(waitFor(browser, { timeoutMs: 300 }), (err) => {
    assert.match(err.message, /timed out/);
    assert.ok(err.message.includes(MOCK_URL), `error must name the target URL: ${err.message}`);
    assert.ok(err.message.includes('Page.reload'), `error must name the pending call: ${err.message}`);
    return true;
  });
});

test('Runtime.evaluate that never resolves during route verification rejects naming the target URL', { timeout: 3000 }, async () => {
  const browser = fakeBrowser({ hangEval: true });
  const waiting = waitFor(browser, { timeoutMs: 400 });
  const assertion = assert.rejects(waiting, (err) => {
    assert.ok(err.message.includes(MOCK_URL), `error must name the target URL: ${err.message}`);
    return true;
  });
  await tick();
  // New document commits and loads, but the route-check evaluate hangs.
  browser.commitNewDocument();
  await assertion;
});

test('verifyRoute rejects when the route-check evaluate never resolves', { timeout: 3000 }, async () => {
  const browser = fakeBrowser({ hangEval: true });
  await assert.rejects(
    verifyRoute({
      session: browser.session,
      targetUrl: MOCK_URL,
      selector: '.boardgrid',
      timeoutMs: 300,
      pollMs: 5,
      evalInPage: browser.evalInPage,
    }),
    (err) => {
      assert.match(err.message, /route verification failed/);
      assert.ok(err.message.includes(MOCK_URL), `error must name the target URL: ${err.message}`);
      return true;
    },
  );
});

// NOT-1784: on a /goal capture the script must prove the goal slice
// itself against its counterpart — direct focused-quest open,
// scoped objective create + goal-page readback, no-write-scope
// refusal, recovery — instead of only the generic /board read.
// Driven here against a scripted local board (real HTTP), so a
// proof that skipped the create/readback or accepted a fabricated
// refusal would fail.
test('goal counterpart proof creates in the focused quest and reads back, with refusal and recovery', { timeout: 10000 }, async () => {
  assert.equal(typeof boardShots.proveGoalCounterpart, 'function', 'proveGoalCounterpart exported by board-screenshots.mjs');
  const seen = { creates: [], goalGets: 0 };
  let createdTitle = null;
  const server = createHttpServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/goal') {
      seen.goalGets += 1;
      if ((url.searchParams.get('goal') || '').startsWith('nobody::')) {
        res.writeHead(200, { 'x-tack-goal': 'tack.goal.v1', 'content-type': 'text/html' });
        res.end('<p>Unavailable — this goal could not be read for nobody</p>');
        return;
      }
      res.writeHead(200, { 'x-tack-goal': 'tack.goal.v1', 'content-type': 'text/html' });
      res.end(`<section data-focus-quest="mara::mara/G1/Q2">${createdTitle ?? ''}</section>`);
      return;
    }
    if (req.method === 'POST' && url.pathname === '/actions/create') {
      let raw = '';
      req.on('data', (chunk) => { raw += chunk; });
      req.on('end', () => {
        const body = JSON.parse(raw);
        seen.creates.push(body);
        if (body.leader === 'nobody') {
          res.writeHead(403, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, definitive: true, code: 'forbidden', error: 'leader is not authorized on this board' }));
          return;
        }
        createdTitle = body.title;
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          objective: { id: 'mara/O99', title: body.title, quest: body.quest, goal_id: body.goal_id },
        }));
      });
      return;
    }
    res.writeHead(404); res.end('not found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const summary = await boardShots.proveGoalCounterpart({
      base,
      goalPath: '/goal?leader=all&goal=mara%3A%3Amara%2FG1&quest=mara%3A%3Amara%2FG1%2FQ2',
    });
    assert.equal(summary.objectiveId, 'mara/O99');
    assert.equal(summary.questId, 'mara/G1/Q2');
    assert.equal(seen.creates.length, 2, 'one scoped create plus the refused nobody create');
    assert.equal(seen.creates[0].quest, 'mara/G1/Q2', 'create targets the directly-opened second quest');
    assert.equal(seen.creates[0].place, 'quest');
    assert.equal(seen.creates[1].leader, 'nobody');
    assert.ok(seen.goalGets >= 4, `goal path opened, read back, refused page, recovered (saw ${seen.goalGets})`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('goal counterpart proof rejects when the scoped create is refused', { timeout: 10000 }, async () => {
  assert.equal(typeof boardShots.proveGoalCounterpart, 'function', 'proveGoalCounterpart exported by board-screenshots.mjs');
  const server = createHttpServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/goal') {
      res.writeHead(200, { 'x-tack-goal': 'tack.goal.v1', 'content-type': 'text/html' });
      res.end('<section data-focus-quest="mara::mara/G1/Q2"></section>');
      return;
    }
    if (req.method === 'POST' && url.pathname === '/actions/create') {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, definitive: true, code: 'forbidden', error: 'refused' }));
      return;
    }
    res.writeHead(404); res.end('not found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    await assert.rejects(
      boardShots.proveGoalCounterpart({
        base,
        goalPath: '/goal?leader=all&goal=mara%3A%3Amara%2FG1&quest=mara%3A%3Amara%2FG1%2FQ2',
      }),
      /goal counterpart create failed/,
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

// NOT-1785: on an /objective capture the script must prove the run
// slice itself against its counterpart — the seeded passed run
// opens on its deep link with Passed decision, account and
// evidence, an unknown run is explicit, a foreign selection is
// refused without leaking, and the passed run recovers. Driven
// here against a scripted local board (real HTTP), so a proof
// that accepted a fabricated passed run would fail.
test('objective counterpart proof opens the passed run by deep link, with unknown-run notice, refusal and recovery', { timeout: 10000 }, async () => {
  assert.equal(typeof boardShots.proveObjectiveCounterpart, 'function', 'proveObjectiveCounterpart exported by board-screenshots.mjs');
  const seen = { gets: [] };
  const server = createHttpServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/objective') {
      seen.gets.push(url.searchParams.get('run') || url.searchParams.get('objective') || '');
      if ((url.searchParams.get('objective') || '').startsWith('nobody::')) {
        res.writeHead(200, { 'x-tack-run': 'tack.run.v1', 'content-type': 'text/html' });
        res.end('<p>Unavailable — this objective could not be read for nobody</p>');
        return;
      }
      res.writeHead(200, { 'x-tack-run': 'tack.run.v1', 'content-type': 'text/html' });
      if (url.searchParams.get('run') === 'run-counterpart-unknown') {
        res.end('<p>Run run-counterpart-unknown was not found for this objective — showing the latest run.</p>');
        return;
      }
      res.end('<section data-run="run-check-passed"><span data-decision="passed">Passed</span><p>Fixture run reached the mark</p><p>claude:screenshot-session-1</p><ul><li>Fixture jig record from the screenshot run</li></ul></section><section data-route-slot="objective-evidence"><ul><li>Fixture check evidence from the screenshot run</li></ul></section>');
      return;
    }
    res.writeHead(404); res.end('not found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const summary = await boardShots.proveObjectiveCounterpart({
      base,
      objectivePath: '/objective?leader=all&objective=mara%3A%3Amara%2FO2&run=run-check-passed',
    });
    assert.equal(summary.leader, 'mara');
    assert.equal(summary.objectiveId, 'mara/O2');
    assert.equal(summary.run, 'run-check-passed');
    assert.equal(seen.gets.filter((g) => g === 'run-check-passed').length, 2, 'deep link opened, then recovered');
    assert.ok(seen.gets.includes('run-counterpart-unknown'), 'unknown run case exercised');
    assert.ok(seen.gets.some((g) => g.startsWith('nobody::')), 'foreign selection case exercised');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('objective counterpart proof rejects when the passed run does not read back', { timeout: 10000 }, async () => {
  assert.equal(typeof boardShots.proveObjectiveCounterpart, 'function', 'proveObjectiveCounterpart exported by board-screenshots.mjs');
  const server = createHttpServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/objective') {
      res.writeHead(200, { 'x-tack-run': 'tack.run.v1', 'content-type': 'text/html' });
      res.end('<span data-decision="failed">Failed</span>');
      return;
    }
    res.writeHead(404); res.end('not found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    await assert.rejects(
      boardShots.proveObjectiveCounterpart({
        base,
        objectivePath: '/objective?leader=all&objective=mara%3A%3Amara%2FO2&run=run-check-passed',
      }),
      /objective counterpart passed-run open failed/,
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

// A Passed badge, summary and account somewhere in the HTML are not
// the selected run: without the selected-run marker and the seeded
// evidence the proof must reject, even when every other marker is
// present. Likewise a refused (foreign) page leaking the seeded
// account or evidence must reject instead of passing as unavailable.
test('objective counterpart proof rejects a passed page missing the selected run or its evidence, and a refused page leaking account/evidence', { timeout: 10000 }, async () => {
  assert.equal(typeof boardShots.proveObjectiveCounterpart, 'function', 'proveObjectiveCounterpart exported by board-screenshots.mjs');
  const objectivePath = '/objective?leader=all&objective=mara%3A%3Amara%2FO2&run=run-check-passed';
  const withServer = async (pageFor, check) => {
    const server = createHttpServer((req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/objective') {
        res.writeHead(200, { 'x-tack-run': 'tack.run.v1', 'content-type': 'text/html' });
        res.end(pageFor(url));
        return;
      }
      res.writeHead(404); res.end('not found');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const base = `http://127.0.0.1:${server.address().port}`;
      await check(base);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  };

  // Passed + summary + account present, but no selected-run marker
  // and no seeded evidence: must reject at the open step.
  await withServer(
    () => '<span data-decision="passed">Passed</span><p>Fixture run reached the mark</p><p>claude:screenshot-session-1</p>',
    async (base) => {
      await assert.rejects(
        boardShots.proveObjectiveCounterpart({ base, objectivePath }),
        /objective counterpart passed-run open failed/,
      );
    },
  );

  // Correct open, but the foreign-selection page leaks the seeded
  // account and evidence beside its Unavailable notice: must reject
  // at the refusal step, never pass as a clean refusal.
  const passedPage = '<section data-run="run-check-passed"><span data-decision="passed">Passed</span><p>Fixture run reached the mark</p><p>claude:screenshot-session-1</p><ul><li>Fixture jig record from the screenshot run</li></ul></section><section data-route-slot="objective-evidence"><ul><li>Fixture check evidence from the screenshot run</li></ul></section>';
  await withServer(
    (url) => {
      if ((url.searchParams.get('objective') || '').startsWith('nobody::')) {
        return '<p>Unavailable — this objective could not be read for nobody</p><p>claude:screenshot-session-1</p><ul><li>Fixture jig record from the screenshot run</li></ul>';
      }
      if (url.searchParams.get('run') === 'run-counterpart-unknown') {
        return '<p>Run run-counterpart-unknown was not found for this objective — showing the latest run.</p>';
      }
      return passedPage;
    },
    async (base) => {
      await assert.rejects(
        boardShots.proveObjectiveCounterpart({ base, objectivePath }),
        /objective counterpart refusal case failed/,
      );
    },
  );
});

// Values split across sections are not the selected run: the proof
// must bind decision, summary, account and run evidence to the
// selected-run section itself, and the unlinked seeded objective
// evidence to the separate objective-evidence history. A page whose
// selected-run section carries only its marker (or only its
// decision) while the passed values live in another section or in
// history must reject at the open step, never pass on whole-page
// substrings.
test('objective counterpart proof rejects passed values split across sections outside the selected run', { timeout: 10000 }, async () => {
  assert.equal(typeof boardShots.proveObjectiveCounterpart, 'function', 'proveObjectiveCounterpart exported by board-screenshots.mjs');
  const objectivePath = '/objective?leader=all&objective=mara%3A%3Amara%2FO2&run=run-check-passed';
  const rejectsWithPage = async (page) => {
    const server = createHttpServer((req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/objective') {
        res.writeHead(200, { 'x-tack-run': 'tack.run.v1', 'content-type': 'text/html' });
        res.end(page);
        return;
      }
      res.writeHead(404); res.end('not found');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const base = `http://127.0.0.1:${server.address().port}`;
      await assert.rejects(
        boardShots.proveObjectiveCounterpart({ base, objectivePath }),
        /objective counterpart passed-run open failed/,
      );
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  };

  // Selected-run section carries only its marker; every passed
  // value sits in a different section afterwards.
  await rejectsWithPage(
    '<section data-run="run-check-passed"><h2>Runs</h2></section>'
    + '<section><span data-decision="passed">Passed</span><p>Fixture run reached the mark</p>'
    + '<p>claude:screenshot-session-1</p><ul><li>Fixture jig record from the screenshot run</li>'
    + '<li>Fixture check evidence from the screenshot run</li></ul></section>',
  );

  // Selected-run section carries marker + decision; summary,
  // account and run evidence sit in the objective-evidence history.
  await rejectsWithPage(
    '<section data-run="run-check-passed"><span data-decision="passed">Passed</span></section>'
    + '<section data-route-slot="objective-evidence"><p>Fixture run reached the mark</p>'
    + '<p>claude:screenshot-session-1</p><ul><li>Fixture jig record from the screenshot run</li>'
    + '<li>Fixture check evidence from the screenshot run</li></ul></section>',
  );

  // Selected-run section is complete, but the unlinked seeded
  // objective evidence appears only there, never in the separate
  // objective-evidence history where it belongs.
  await rejectsWithPage(
    '<section data-run="run-check-passed"><span data-decision="passed">Passed</span>'
    + '<p>Fixture run reached the mark</p><p>claude:screenshot-session-1</p>'
    + '<ul><li>Fixture jig record from the screenshot run</li>'
    + '<li>Fixture check evidence from the screenshot run</li></ul></section>'
    + '<section data-route-slot="objective-evidence"><ul><li>An unrelated history note</li></ul></section>',
  );
});


// NOT-1789: on a /knowledge capture the script must prove the
// knowledge slice itself against its counterpart — each seeded
// run's pack shows only its own recorded citation, an unknown
// run is explicit, a local-file ingest succeeds once beside a
// definitive failed ingest and a replayed duplicate, a foreign
// scope is refused without leaking, and the passed pack recovers.
// Driven here against a scripted local board (real HTTP), so a
// proof that accepted fabricated citations would fail.
test('knowledge counterpart proof isolates per-run citations, ingests once, refuses foreign scope and recovers', { timeout: 10000 }, async () => {
  assert.equal(typeof boardShots.proveKnowledgeCounterpart, 'function', 'proveKnowledgeCounterpart exported by board-screenshots.mjs');
  const seen = { gets: [], ingests: 0 };
  const passedPack = '<section class="tack-card tack-knowledge-pack" data-route-slot="knowledge-pack" data-run="mara::run-check-passed"><h2>What a run cited</h2><code>fixture-timings.csv</code></section>';
  const failedPack = '<section class="tack-card tack-knowledge-pack" data-route-slot="knowledge-pack" data-run="mara::run-check-failed"><h2>What a run cited</h2><code>fixture-failed-note.txt</code></section>';
  const server = createHttpServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'POST' && url.pathname === '/knowledge/ingest') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        seen.ingests += 1;
        let parsed = null;
        try { parsed = JSON.parse(body); } catch { /* keep null */ }
        if (!parsed || !parsed.filename) {
          res.writeHead(422, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, definitive: true, error: 'choose a local file with a plain file name', code: 'validation_failed', field: 'filename' }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, source: { name: parsed.filename, size: parsed.size, leader: 'mara', objective_id: 'mara/O2' } }));
      });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/knowledge') {
      seen.gets.push(`${url.searchParams.get('leader') || ''}|${url.searchParams.get('run') || ''}`);
      res.writeHead(200, { 'x-tack-knowledge': 'tack.knowledge.v1', 'content-type': 'text/html' });
      if (url.searchParams.get('leader') === 'nobody') {
        res.end('<p>Unavailable — this leader\'s sources could not be read</p>');
        return;
      }
      if (url.searchParams.get('run') === 'run-counterpart-unknown') {
        res.end(`<p>Run run-counterpart-unknown was not found in this scope — showing the latest run.</p>${passedPack}`);
        return;
      }
      if (url.searchParams.get('run') === 'run-check-failed') {
        res.end(failedPack);
        return;
      }
      const uploaded = seen.ingests > 1
        ? '<article data-source-name="fixture-knowledge-upload.csv"></article>' : '';
      res.end(`${uploaded}${passedPack}`);
      return;
    }
    res.writeHead(404); res.end('not found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const summary = await boardShots.proveKnowledgeCounterpart({
      base,
      knowledgePath: '/knowledge?leader=mara&run=run-check-passed',
      objectiveId: 'mara/O2',
    });
    assert.equal(summary.leader, 'mara');
    assert.equal(summary.run, 'run-check-passed');
    assert.equal(summary.uploaded, 'fixture-knowledge-upload.csv');
    assert.ok(seen.gets.includes('mara|run-check-failed'), 'run switch case exercised');
    assert.ok(seen.gets.includes('mara|run-counterpart-unknown'), 'unknown run case exercised');
    assert.ok(seen.gets.some((g) => g.startsWith('nobody|')), 'foreign scope case exercised');
    assert.equal(seen.gets.filter((g) => g === 'mara|run-check-passed').length, 3, 'deep link opened, ingest readback, then recovered');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('knowledge counterpart proof rejects a pack carrying the other run citation', { timeout: 10000 }, async () => {
  assert.equal(typeof boardShots.proveKnowledgeCounterpart, 'function', 'proveKnowledgeCounterpart exported by board-screenshots.mjs');
  const server = createHttpServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/knowledge') {
      res.writeHead(200, { 'x-tack-knowledge': 'tack.knowledge.v1', 'content-type': 'text/html' });
      res.end('<section data-route-slot="knowledge-pack" data-run="mara::run-check-passed"><code>fixture-timings.csv</code><code>fixture-failed-note.txt</code></section>');
      return;
    }
    res.writeHead(404); res.end('not found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    await assert.rejects(
      boardShots.proveKnowledgeCounterpart({
        base,
        knowledgePath: '/knowledge?leader=mara&run=run-check-passed',
        objectiveId: 'mara/O2',
      }),
      /knowledge counterpart passed-run open failed/,
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

// NOT-1789 (repair): the Knowledge CI proof must exercise the
// packed/installed candidate — its installed quest-service and
// quest-board binaries — not the source tree. The screenshot
// driver resolves both binaries from an install prefix
// (--installed-prefix) and fails loudly when either is missing,
// and the workflow's knowledge step packs runtime/, installs the
// tarball offline, and passes that prefix.
test('installed candidate: binaries resolve from the install prefix, board args target the installed counterpart, missing binaries fail', { timeout: 10000 }, () => {
  assert.equal(typeof boardShots.resolveInstalledBinaries, 'function', 'resolveInstalledBinaries exported by board-screenshots.mjs');
  assert.equal(typeof boardShots.buildInstalledBoardArgs, 'function', 'buildInstalledBoardArgs exported by board-screenshots.mjs');
  const prefix = mkdtempSync(join(tmpdir(), 'quest-installed-prefix-'));
  try {
    const binDir = join(prefix, 'node_modules', '.bin');
    assert.throws(
      () => boardShots.resolveInstalledBinaries(prefix),
      /installed candidate binary missing/,
      'a prefix without installed binaries must fail, never fall back to the source tree',
    );
    mkdirSync(binDir, { recursive: true });
    writeFileSync(join(binDir, 'quest-service'), '#!/usr/bin/env node\n');
    writeFileSync(join(binDir, 'quest-board'), '#!/usr/bin/env node\n');
    const resolved = boardShots.resolveInstalledBinaries(prefix);
    assert.equal(resolved.questService, join(binDir, 'quest-service'));
    assert.equal(resolved.questBoard, join(binDir, 'quest-board'));
    // A bare .bin directory is also accepted as the prefix.
    assert.equal(boardShots.resolveInstalledBinaries(binDir).questBoard, join(binDir, 'quest-board'));

    const args = boardShots.buildInstalledBoardArgs({
      serviceUrl: 'http://127.0.0.1:1234', boardPort: 8765,
    });
    assert.equal(args[0], 'serve');
    assert.ok(args.includes('--tack'), 'installed board serves the Tack shell');
    assert.ok(args.includes('--quest-url') && args[args.indexOf('--quest-url') + 1] === 'http://127.0.0.1:1234');
    assert.ok(args.includes('--port') && args[args.indexOf('--port') + 1] === '8765');
    assert.deepEqual(
      args.filter((a, i) => args[i - 1] === '--leader'),
      ['mara', 'jin'],
      'both configured leaders are passed to the installed board',
    );
    assert.ok(args.some((a) => a.startsWith('mara=')), 'mara grant token passed server-side');
    assert.ok(args.some((a) => a.startsWith('jin=')), 'jin grant token passed server-side');
  } finally {
    rmSync(prefix, { recursive: true, force: true });
  }
});

test('knowledge CI step packs and installs the candidate before capturing against it', () => {
  const workflow = readFileSync(
    new URL('../.github/workflows/quest-runtime.yml', import.meta.url),
    'utf8',
  );
  const start = workflow.indexOf('- name: Capture Tack knowledge screenshots');
  const end = workflow.indexOf('- name: Upload knowledge screenshots');
  assert.ok(start >= 0 && end > start, 'knowledge capture step present in quest-runtime.yml');
  const step = workflow.slice(start, end);
  assert.match(step, /npm pack/, 'knowledge step packs the runtime candidate');
  assert.match(step, /npm install/, 'knowledge step installs the packed candidate');
  assert.match(step, /--installed-prefix/, 'knowledge capture runs against the installed prefix');
  assert.match(step, /quest-board/, 'knowledge step exercises the installed quest-board binary');
});

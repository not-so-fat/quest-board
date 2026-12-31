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
  navigateAndWaitForDocument,
  routeCheckExpression,
  screenshotNames,
  slugForRoute,
  urlsMatch,
} from '../runtime/scripts/board-screenshots.mjs';

const REAL_URL = 'http://127.0.0.1:8765/tack?leader=all';
const MOCK_URL = 'https://tack-mock.example/app/#/board';
const OLD_LOADER = 'loader-old';
const NEW_LOADER = 'loader-new';

const tick = () => new Promise((r) => setTimeout(r, 10));

// Fake CDP surface matching browser-perf.mjs / board-screenshots.mjs:
// cdp.onEvent(fn) -> unsubscribe, cdp.emit(msg); session() answers
// Page.getFrameTree / Page.navigate; evalInPage answers the real
// route-check expression against a simulated document.
function fakeBrowser({ navLoaderId = NEW_LOADER, navResult = null } = {}) {
  const listeners = new Set();
  const state = {
    // Old document: the stale real Board, fully populated.
    href: REAL_URL,
    selectorPresent: true,
    navigated: false,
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
    throw new Error(`unexpected ${method}`);
  }
  async function evalInPage(_session, expression) {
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

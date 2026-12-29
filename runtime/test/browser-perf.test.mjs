// Regression for the NOT-1661 repair finding: a cold-load timing must
// be tied to the NEW document created by its own navigation. On run
// two and later the previous document already satisfies the populated
// check, so polling that check alone (without waiting for the new
// navigation) can record a time before the new load is visible.
//
// These tests drive navigateAndWaitForPopulated with a fake CDP
// session that simulates exactly that race: the old document is
// already populated, the navigate response carries a fresh loaderId,
// and the new document only becomes populated after its
// Page.frameNavigated event.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  navigateAndWaitForPopulated,
  newDocumentPopulatedExpression,
} from '../scripts/browser-perf.mjs';

const POPULATED = `document.readyState === 'complete'
  && document.body != null
  && document.body.innerText.includes('PerfObjective-mara-001')`;
const NONCE = 'perf-run-2-nonce';

// Minimal fake CDP surface: an event emitter matching the Cdp client
// in browser-perf.mjs (onEvent -> unsubscribe), a session() that
// answers Page.navigate, and an evalInPage that interprets the real
// marker/populated expressions against a simulated window.
function fakeBrowser() {
  const listeners = new Set();
  const state = {
    // Old document: populated board from the previous run, marker set.
    markerPresent: false,
    populated: true,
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
    if (method !== 'Page.navigate') throw new Error(`unexpected ${method}`);
    state.navigated = true;
    return { frameId: 'frame-1', loaderId: 'loader-new' };
  }
  async function evalInPage(_session, expression) {
    if (expression.includes('__questPerfNonce === undefined')) {
      // The real combined expression: marker must be absent (new
      // document) AND the populated check must hold.
      return !state.markerPresent && state.populated;
    }
    if (expression.includes('__questPerfNonce = "')) {
      state.markerPresent = true;
      return true;
    }
    return state.populated;
  }
  function commitNewDocument({ populated = true } = {}) {
    state.markerPresent = false;
    state.populated = populated;
    cdp.emit({
      sessionId,
      method: 'Page.frameNavigated',
      params: { frame: { id: 'frame-1', loaderId: 'loader-new', url: 'http://127.0.0.1/' } },
    });
  }
  return { cdp, session, sessionId, evalInPage, state, commitNewDocument };
}

const tick = () => new Promise((r) => setTimeout(r, 10));

test('cold-load wait ignores the previous populated document until the new navigation commits', async () => {
  const browser = fakeBrowser();
  let settled = false;
  const waiting = navigateAndWaitForPopulated({
    session: browser.session,
    cdp: browser.cdp,
    sessionId: browser.sessionId,
    url: 'http://127.0.0.1:8765/',
    populatedExpr: POPULATED,
    nonce: NONCE,
    evalInPage: browser.evalInPage,
    timeoutMs: 5000,
    pollMs: 5,
  }).then((value) => { settled = true; return value; });

  // The navigate has been issued and the old document is still there,
  // fully populated. Polling the populated check alone would already
  // succeed here; the wait must not settle.
  await tick();
  await tick();
  assert.equal(browser.state.navigated, true);
  assert.equal(browser.state.populated, true);
  assert.equal(settled, false, 'settled on the previous document before the new navigation committed');

  // A frameNavigated for some other loader must not release it either.
  browser.cdp.emit({
    sessionId: browser.sessionId,
    method: 'Page.frameNavigated',
    params: { frame: { id: 'frame-1', loaderId: 'loader-old', url: 'http://127.0.0.1/' } },
  });
  await tick();
  assert.equal(settled, false, 'settled on a frameNavigated with the wrong loaderId');

  // The new document commits but is not populated yet: still waiting.
  browser.commitNewDocument({ populated: false });
  await tick();
  await tick();
  assert.equal(settled, false, 'settled before the new document became populated');

  browser.state.populated = true;
  const result = await waiting;
  assert.equal(settled, true);
  assert.equal(result.loaderId, 'loader-new');
});

test('new-document expression requires the per-navigation marker to be gone', () => {
  const expr = newDocumentPopulatedExpression(NONCE, POPULATED);
  assert.match(expr, /__questPerfNonce === undefined/);
  assert.ok(expr.includes(POPULATED), 'must still require the populated board');
});

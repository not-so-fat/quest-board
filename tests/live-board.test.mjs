// Live quest-board test (node --test): spawns the real Node
// `quest-service fake` and the real Node `quest-board serve
// --quest-url ... --leader ...` page server over loopback, seeds
// >=150 mixed objectives via PUT /__fake/state, times ten full
// GET / responses, then moves the fake's state to a board
// standing for a record and an answer and checks the next HTML
// and JSON agree with the new revision. Unavailable cases
// (scripted 503, malformed board) must answer an explicit 502
// and the next healthy load must recover. No Python runtime is
// involved on either side.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import path from "node:path";
// Namespace import, deliberately tolerant of a missing export:
// on a pre-fix tree the Tack renderer does not exist yet, and the
// red-first run must fail on the behaviour assertions below (the
// keyboard menu, the structured refusal), not on a module-link
// error that proves nothing about the criterion.
import * as boardServer from "../runtime/src/board-server.mjs";
const { createBoardServer, renderTackPage } = boardServer;
// Namespace import for the same reason: the tools test below seeds
// the fake board through the real snapshot signal projection
// (work.mjs projectBoardSignal) instead of hand-writing board
// signal entries the installed board never actually returns.
import * as workModule from "../runtime/src/work.mjs";
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LEADER = "mara";
const SECRET = "qs-fixture-mara-read";

const children = [];
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

function spawnNodeBin(relPath, args) {
  const child = spawn(process.execPath, [path.join(ROOT, "runtime", relPath), ...args], {
    cwd: ROOT,
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  child.stderr.on("data", (d) => process.stderr.write(`[node] ${d}`));
  return child;
}

async function waitFor(url, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return res;
    } catch (e) {
      lastError = e;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`timed out waiting for ${url}: ${lastError}`);
}

async function httpJson(method, url, body, token) {
  const res = await fetch(url, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { /* keep null */ }
  return { status: res.status, headers: res.headers, body: parsed, text };
}

async function getPage(url) {
  const started = performance.now();
  const res = await fetch(url);
  const text = await res.text();
  return { status: res.status, headers: res.headers, text, ms: performance.now() - started };
}

const TOKEN = {
  id: "tok-mara-read", secret: SECRET, leader: LEADER,
  label: "mara fixture reader", scopes: ["read:mara"],
  session: null, run: null, revoked: false, version: 1,
};

function objective(n, goalN, questN) {
  const statuses = ["active", "waiting", "hold", "review", "done", "canceled"];
  const waiting = ["none", "owner", "run", "other"];
  return {
    id: `${LEADER}/O${n}`, leader: LEADER,
    title: `SeedObjective-${String(n).padStart(3, "0")} fixture work item ${n}`,
    label: null, owner: `leader:${LEADER}`,
    session: "claude:session-mara-1", raised_in: "claude:session-mara-1",
    status: statuses[n % statuses.length], waiting_on: waiting[n % waiting.length],
    check_by: "2026-02-01", goal_id: `${LEADER}/G${goalN}`,
    quest: `${LEADER}/G${goalN}/Q${questN}`, no_goal_reason: null, parent: null,
    depends_on: [], keys: [], skip: false, action_class: "internal",
    done_tier: "file", done_check: n % 15 === 0 ? `Seed record check ${n}` : null,
    client: null, wake: false, handed_over: false, reported: false,
    ask: n % 10 === 0 ? `Seed ask ${n}?` : null,
    asked_at: n % 10 === 0 ? "2026-01-15T12:00:00-08:00" : null,
    proposal_ids: [], recommendations: null, dealer_issue: null,
    routine_id: null, routine_firing_id: null, version: 1,
  };
}

function seededState(count = 150) {
  const goals = [], quests = [], objectives = [];
  let n = 0;
  for (let g = 1; g <= 5; g++) {
    goals.push({
      id: `${LEADER}/G${g}`, leader: LEADER, title: `Fixture goal ${g}`,
      why: `Why fixture goal ${g}`, priority: g, review_date: null,
      state: "active", banner: null, color: null, version: 1,
    });
    for (const qn of [1, 2]) {
      quests.push({
        id: `${LEADER}/G${g}/Q${qn}`, leader: LEADER, goal_id: `${LEADER}/G${g}`,
        title: `Fixture quest ${g}.${qn}`, summary: null, state: "active",
        done_when: null, by: null, done: null, version: 1,
      });
    }
    for (let i = 0; i < count / 5; i++) {
      n += 1;
      objectives.push(objective(n, g, 1 + (n % 2)));
    }
  }
  return { tokens: [TOKEN], goals, quests, objectives };
}

function boardState(answer, record, group = "needs-you", extraObjectives = []) {
  // Records carry every field the fake's Board schema requires, plus
  // the snapshot fields (group, ask, latest_answer, evidence, detail).
  const obj = objective(1, 1, 1);
  obj.title = "Calibrate the fixture arm";
  obj.detail = "Bench calibration only";
  obj.done_check = null;
  obj.ask = null;
  obj.asked_at = null;
  return {
    tokens: [TOKEN],
    objectives: extraObjectives,
    boards: {
      [LEADER]: {
        schema: "quest-board-snapshot/1",
        generated_at: "2026-01-15T12:00:00Z",
        title: "Live fixture board",
        leader: LEADER,
        goals: [{
          id: `${LEADER}/G1`,
          title: "Ship the fixture robot",
          state: "active",
          why: "Prove the invented fixture workflow",
          done_when: "The fixture robot completes the course",
          objectives: [obj],
          quests: [{
            id: `${LEADER}/G1/Q1`,
            leader: LEADER,
            goal_id: `${LEADER}/G1`,
            title: "Assemble the fixture chassis",
            summary: answer,
            state: "active",
            done_when: null,
            by: null,
            done: null,
            version: 1,
            status: "active",
            group,
            waiting_on: "human",
            ask: "Which fixture colour should the demo use?",
            latest_answer: answer,
            next: "Apply the saved answer",
            updated: "2026-01-14",
            check_by: "2026-01-20",
            evidence: [record],
          }],
          done: [],
        }],
      },
    },
  };
}

let fakeUrl, pageUrl, tackUrl;

before(async () => {
  const fakePort = await freePort();
  const pagePort = await freePort();
  const tackPort = await freePort();
  fakeUrl = `http://127.0.0.1:${fakePort}`;
  pageUrl = `http://127.0.0.1:${pagePort}`;
  tackUrl = `http://127.0.0.1:${tackPort}`;
  spawnNodeBin("bin/quest-service.mjs", ["fake", "--host", "127.0.0.1", "--port", String(fakePort)]);
  // The fake loads its packaged two-leaders fixture by default in
  // this harness; state is replaced wholesale below.
  await waitFor(`${fakeUrl}/__fake/requests`);
  spawnNodeBin("bin/quest-board", [
    "serve",
    "--quest-url", fakeUrl,
    "--leader", LEADER,
    "--quest-token", SECRET,
    "--action-cmd", `bash ${path.join(ROOT, "tests", "fixtures", "action-cmd.sh")}`,
    "--host", "127.0.0.1", "--port", String(pagePort),
  ]);
  await waitFor(`${pageUrl}/healthz`);
  // Second board server on the same fake, this one publishing the
  // Tack shell (--tack, contract tack.shell.v1).
  spawnNodeBin("bin/quest-board", [
    "serve",
    "--quest-url", fakeUrl,
    "--leader", LEADER,
    "--quest-token", SECRET,
    "--action-cmd", `bash ${path.join(ROOT, "tests", "fixtures", "action-cmd.sh")}`,
    "--host", "127.0.0.1", "--port", String(tackPort),
    "--tack",
  ]);
  // Tolerant wait: on a pre-fix tree the child exits rejecting
  // --tack and this port never answers. Recording that instead
  // of throwing here lets the browser test run and fail on its
  // own menu/keyboard assertion (see the red-first run), rather
  // than the whole suite dying in setup on a startup error.
  try {
    await waitFor(`${tackUrl}/healthz`, 5000);
  } catch (err) {
    console.log(`tack server did not come up (pre-fix?): ${err.message}`);
  }
});

after(() => {
  for (const child of children) child.kill("SIGTERM");
});

test("live board: 150 objectives, ten timed loads under 1000 ms", { timeout: 60000 }, async () => {
  const seeded = await httpJson("PUT", `${fakeUrl}/__fake/state`, seededState(150));
  assert.equal(seeded.status, 200, seeded.text);
  const board = await httpJson("GET", `${fakeUrl}/v1/leaders/${LEADER}/board`, undefined, SECRET);
  assert.equal(board.status, 200, board.text);
  const total = board.body.goals.reduce((s, g) => s + (g.objectives?.length ?? 0), 0);
  assert.ok(total >= 150, `expected >=150 objectives upstream, got ${total}`);

  const times = [];
  for (let i = 0; i < 10; i++) {
    const r = await getPage(`${pageUrl}/`);
    times.push(r.ms);
    console.log(`live-board GET / #${i}: ${r.ms.toFixed(1)} ms status=${r.status} bytes=${r.text.length}`);
    assert.equal(r.status, 200);
    assert.ok(r.ms < 1000, `GET / #${i} took ${r.ms.toFixed(1)} ms`);
    assert.ok(r.text.includes("SeedObjective-001"));
    assert.ok(r.text.includes("SeedObjective-150"));
    assert.equal(r.headers.get("etag"), `"${board.body.revision}"`);
  }

  const snap = await getPage(`${pageUrl}/snapshot.json`);
  assert.equal(snap.status, 200);
  const data = JSON.parse(snap.text);
  assert.equal(data.revision, board.body.revision);
  assert.equal(snap.headers.get("etag"), `"${board.body.revision}"`);
  const pageTotal = data.goals.reduce((s, g) => s + (g.objectives?.length ?? 0), 0);
  assert.equal(pageTotal, total);

  const recorded = await httpJson("GET", `${fakeUrl}/__fake/requests`);
  const v1 = recorded.body.requests.filter((r) => r.path.startsWith("/v1/"));
  assert.ok(v1.length >= 10);
  for (const r of v1) {
    assert.equal(r.method, "GET");
    assert.equal(r.path, `/v1/leaders/${LEADER}/board`);
  }
});

test("live board: record and answer move revision, next load agrees", { timeout: 30000 }, async () => {
  // The fake stamps its own monotonic revision when state loads, so
  // assert agreement with the upstream revision, not literals. The
  // second state loads extra objective records to move it.
  const upstreamRevision = async () => {
    const board = await httpJson("GET", `${fakeUrl}/v1/leaders/${LEADER}/board`, undefined, SECRET);
    assert.equal(board.status, 200, board.text);
    return board.body.revision;
  };
  let put = await httpJson("PUT", `${fakeUrl}/__fake/state`, boardState("Answer version one", "Record version one"));
  assert.equal(put.status, 200, put.text);
  const revisionOne = await upstreamRevision();
  let r = await getPage(`${pageUrl}/`);
  assert.equal(r.status, 200);
  assert.ok(r.text.includes("Answer version one"));
  assert.ok(!r.text.includes("Record version one"), "evidence (run logs) never on the page");
  assert.equal(r.headers.get("etag"), `"${revisionOne}"`);

  const extra = [900, 901, 902].map((n) => objective(n, 2, 1));
  put = await httpJson("PUT", `${fakeUrl}/__fake/state`, boardState("Answer version two", "Record version two", "needs-you", extra));
  assert.equal(put.status, 200, put.text);
  const revisionTwo = await upstreamRevision();
  assert.notEqual(revisionTwo, revisionOne);
  r = await getPage(`${pageUrl}/`);
  assert.equal(r.status, 200);
  console.log(`live-board after revision move: revision ${revisionOne} -> ${revisionTwo}, etag=${r.headers.get("etag")} status=${r.status}`);
  assert.ok(r.text.includes("Answer version two"));
  assert.ok(!r.text.includes("Record version two"), "evidence (run logs) never on the page");
  assert.ok(!r.text.includes("Answer version one"));
  assert.ok(!r.text.includes("Record version one"));
  assert.equal(r.headers.get("etag"), `"${revisionTwo}"`);

  const snap = await getPage(`${pageUrl}/snapshot.json`);
  const data = JSON.parse(snap.text);
  assert.equal(data.revision, revisionTwo);
  assert.equal(snap.headers.get("etag"), `"${revisionTwo}"`);
  const quest = data.goals[0].quests[0];
  assert.equal(quest.latest_answer, "Answer version two");
  assert.deepEqual(quest.evidence, ["Record version two"]);
  assert.ok(r.text.includes(quest.latest_answer));
});

test("live board: scripted 503 gives explicit 502, next load recovers", { timeout: 30000 }, async () => {
  const put = await httpJson("PUT", `${fakeUrl}/__fake/state`, boardState("Answer version three", "Record version three"));
  assert.equal(put.status, 200, put.text);
  let r = await getPage(`${pageUrl}/`);
  assert.equal(r.status, 200);

  const scripted = await httpJson("POST", `${fakeUrl}/__fake/script`, {
    method: "GET", path: `/v1/leaders/${LEADER}/board`,
    respond: { status: 503, body: { code: "store_unavailable", message: "down", field: null } },
  });
  assert.equal(scripted.status, 200, scripted.text);
  r = await getPage(`${pageUrl}/`);
  console.log(`live-board scripted-503 case: status=${r.status} body=${r.text.slice(0, 80)}`);
  assert.ok([502, 503].includes(r.status), `expected 502/503, got ${r.status}`);
  assert.ok(r.text.includes("unavailable"));
  assert.ok(!r.text.includes("Answer version three"));

  r = await getPage(`${pageUrl}/`);
  assert.equal(r.status, 200);
  assert.ok(r.text.includes("Answer version three"));
});

test("live board: malformed board gives 502, then recovers; action envelope intact", { timeout: 30000 }, async () => {
  let put = await httpJson("PUT", `${fakeUrl}/__fake/state`, boardState("Answer version four", "Record version four", "bogus"));
  assert.equal(put.status, 200, put.text);
  let r = await getPage(`${pageUrl}/`);
  console.log(`live-board malformed case: status=${r.status} body=${r.text.slice(0, 80)}`);
  assert.ok([502, 503].includes(r.status));
  assert.ok(r.text.includes("unavailable"));

  put = await httpJson("PUT", `${fakeUrl}/__fake/state`, boardState("Answer version five", "Record version five"));
  assert.equal(put.status, 200, put.text);
  r = await getPage(`${pageUrl}/`);
  assert.equal(r.status, 200);
  assert.ok(r.text.includes("Answer version five"));

  const action = await httpJson("POST", `${pageUrl}/actions/hold`, { goal_id: "mara/G1", quest_id: "mara/G1/Q1" });
  assert.equal(action.status, 200, action.text);
  assert.equal(action.body.ok, true);
  assert.equal(action.body.echo.payload.quest_id, "mara/G1/Q1");
});

// NOT-1781: the shared Tack design system (tack.shell.v1) on the
// live Node board. The --tack server serves the shell at / and
// /tack, the journal stays intact at /journal (and at / when
// --tack is absent), and /tack is unavailable without the flag.
function tackState() {
  const askObj = objective(7, 1, 1);
  askObj.title = "Pick the fixture colour";
  askObj.status = "waiting";
  askObj.waiting_on = "owner";
  askObj.ask = "Which fixture colour should the demo use?";
  askObj.asked_at = "2026-01-15T12:00:00-08:00";
  askObj.done_check = null;
  const state = boardState("Answer version tack", "Record version tack");
  const board = state.boards[LEADER];
  board.goals[0].objectives = [askObj];
  board.diagnostics = [{ code: "objective_events_unreadable", objective_id: "mara/O9" }];
  return state;
}

test("live board: --tack shell contract, journal intact, unavailable route hidden", { timeout: 30000 }, async () => {
  const put = await httpJson("PUT", `${fakeUrl}/__fake/state`, tackState());
  assert.equal(put.status, 200, put.text);

  // The rail summary count and the rendered answer forms must
  // agree: needsCount excludes done quests, so a done quest
  // holding an ask renders no rail form for it. (Checked on the
  // pure renderer: a done quest with a still-open ask objective
  // is a model-level shape the served snapshot validator would
  // reject upstream anyway.)
  {
    const doneAsk = objective(8, 1, 1);
    doneAsk.title = "Colour picked in a done quest";
    doneAsk.status = "waiting";
    doneAsk.waiting_on = "owner";
    doneAsk.ask = "Already decided, inside a done quest?";
    doneAsk.asked_at = "2026-01-15T12:00:00-08:00";
    doneAsk.done_check = null;
    doneAsk.quest = `${LEADER}/G1/QDONE`;
    const html = renderTackPage({
      title: "Count agreement board", leader: LEADER, revision: 3,
      goals: [{
        id: `${LEADER}/G1`, title: "Fixture goal", state: "active",
        objectives: [doneAsk],
        quests: [{
          id: `${LEADER}/G1/QDONE`, leader: LEADER, goal_id: `${LEADER}/G1`,
          title: "Finished fixture quest", summary: "", state: "done",
        }],
      }],
    });
    assert.ok(html.includes('Needs you <span class="tack-count-badge">0</span>'), "summary count badge excludes the done quest");
    assert.ok(!html.includes("tack-answer-form"), "no answer form rendered for the done-quest ask");
    console.log("tack rail: summary count agrees with rendered forms for a done-quest ask");
  }

  for (const url of [`${tackUrl}/`, `${tackUrl}/tack`]) {
    const r = await getPage(url);
    console.log(`tack shell ${url}: status=${r.status} contract=${r.headers.get("x-tack-contract")}`);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("x-tack-contract"), "tack.shell.v1");
    assert.ok(r.text.includes('<meta name="tack-contract" content="tack.shell.v1">'));
    assert.ok(r.text.includes('class="tack-shell"'));
    assert.ok(r.text.includes('class="tack-header"'), "lemon header present");
    assert.ok(r.text.includes('id="tack-leader"'), "leader selector present");
    assert.ok(r.text.includes(`<option selected>${LEADER}</option>`));
    assert.ok(r.text.includes('id="tack-menu"'), "menu trigger present");
    assert.ok(r.text.includes('aria-expanded="false"'));
    assert.ok(r.text.includes('aria-controls="tack-nav"'));
    assert.ok(r.text.includes('id="tack-nav"'));
    assert.ok(r.text.includes('href="/tack"'), "available Board link");
    assert.ok(r.text.includes('href="/journal"'), "available Journal link");
    assert.ok(!r.text.includes('href="/sessions"'), "unavailable route links stay hidden");
    assert.ok(!r.text.includes('href="/review"'), "unavailable route links stay hidden");
    assert.ok(r.text.includes('data-route-slot="needs-you-strip"'), "needs-you strip present");
    assert.ok(!r.text.includes('data-route-slot="needs-you"'), "duplicate collapsed rail needs-you panel removed");
    // Secondary choices closed until invoked; partial data explicit.
    assert.ok(!/<details[^>]*\sopen[\s>]/.test(r.text), "rail details start closed");
    assert.ok(r.text.includes('Needs you <span class="tack-count-badge">1</span>'), "strip count badge");
    assert.ok(r.text.includes("Partial data: 1 record could not be read"));
    assert.ok(r.text.includes("Pick the fixture colour"));
    assert.ok(!r.text.includes("Record version tack"), "evidence never on the Tack page either");
    // No full Objectives table under the goals (mock slice).
    assert.ok(!r.text.includes('<caption>Objectives</caption>'), "no Objectives table on the board");
    assert.ok(r.text.includes('data-state="needs-you"'), "badge for the ask");
    assert.ok(r.text.includes('class="tack-answer-form"'), "answer form lives in the strip chip panel");
  }

  // Journal still opens: at /journal on the --tack server, and at
  // / on the server started without --tack (where /tack is hidden).
  const journal = await getPage(`${tackUrl}/journal`);
  assert.equal(journal.status, 200);
  assert.ok(journal.text.includes('class="board journal"'));
  assert.ok(!journal.text.includes("tack-shell"));
  const plain = await getPage(`${pageUrl}/`);
  assert.equal(plain.status, 200);
  assert.ok(plain.text.includes('class="board journal"'));
  const plainTack = await getPage(`${pageUrl}/tack`);
  assert.equal(plainTack.status, 404, "without --tack the Tack route is unavailable");

  // Scoped Manrope type, focus states, phone stacking, and the
  // keyboard menu contract (Escape returns focus to the trigger;
  // resize to desktop clears the phone-open state).
  const css = await getPage(`${tackUrl}/assets/tack.css`);
  assert.equal(css.status, 200);
  assert.ok(css.text.includes(".tack-shell{"), "type scoped under .tack-shell");
  assert.ok(css.text.includes("font-family:Manrope"), "Manrope type");
  assert.ok(css.text.includes("@font-face{font-family:Manrope") && css.text.includes("manrope-variable.ttf"), "Manrope @font-face serves the shipped font file");
  const manrope = await getPage(`${tackUrl}/assets/manrope-variable.ttf`);
  assert.equal(manrope.status, 200, "Manrope font file is served (no fallback typeface)");
  assert.ok((manrope.headers.get("content-type") || "").includes("font/ttf"), "Manrope served as font/ttf");
  assert.ok(css.text.includes(":focus-visible"), "focus state");
  assert.ok(css.text.includes("@media (max-width:760px)"), "phone layout");
  assert.ok(css.text.includes("content:attr(data-label)"), "stacked table labels");
  assert.ok(css.text.includes(".tack-shell.nav-open .tack-nav"), "open nav state");
  assert.ok(css.text.includes("overflow-x:clip"), "no horizontal scroll");
  const js = await getPage(`${tackUrl}/assets/tack.js`);
  assert.equal(js.status, 200);
  assert.ok(js.text.includes("aria-expanded"), "menu toggles aria-expanded");
  assert.ok(js.text.includes("Escape"), "Escape closes the menu");
  assert.ok(js.text.includes("menuBtn.focus"), "focus returns to the trigger");
  assert.ok(js.text.includes("(min-width: 761px)"), "resize clears phone-open state");
  assert.ok(js.text.includes("button.disabled = true"), "successful answer submits once");
  console.log("tack shell: journal intact at /journal, /tack hidden without --tack, keyboard/resize menu contract in tack.js");
});

// NOT-1781 exit predicate, observed in a real browser (CDP):
// resize and reopen the menu by keyboard, focus returns to the
// trigger, neither width scrolls horizontally, and the journal
// still opens. Also observed: an ambiguous answer failure (the
// request dies with no response) never offers a blind retry that
// could replay a committed write, while a definitive refusal
// retries with the same idempotency key. Skips only when no
// Chrome/Chromium binary exists; CI owns browser proof then.
function findBrowserBinary() {
  const candidates = [
    process.env.QUEST_BOARD_TEST_BROWSER,
    process.env.CHROME_BIN,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/chromium", "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable",
  ].filter(Boolean);
  for (const c of candidates) if (existsSync(c)) return c;
  return null;
}

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.handlers = new Map();
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.message} (${JSON.stringify(msg.method || "")})`));
        else resolve(msg.result);
      } else if (msg.method && this.handlers.has(msg.method)) {
        for (const fn of this.handlers.get(msg.method)) fn(msg.params);
      }
    });
  }
  on(method, fn) {
    if (!this.handlers.has(method)) this.handlers.set(method, []);
    this.handlers.get(method).push(fn);
  }
  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
}

// Launch a headless browser and wait for its DevTools page target.
// CI repair for node-tests @f498f00: the runner's preinstalled Chrome
// inherited a malformed DBUS_SESSION_BUS_ADDRESS from the environment
// and looped "Failed to connect to the bus: Could not parse server
// address" without ever exposing a page target, failing the first
// browser test at the 20s poll. Hardening: strip the dbus/display
// variables a headless launch must never inherit, add the standard
// CI flags, and retry once with a fresh profile/port when an attempt
// hangs or exits early (a cold first launch is exactly when this
// happens). CHROME_BIN (the pinned puppeteer Chrome installed by CI
// before this suite runs) is honoured by findBrowserBinary above.
async function launchBrowser(browser, profilePrefix) {
  let lastStderr = "";
  for (let attempt = 1; attempt <= 2; attempt++) {
    const debugPort = await freePort();
    const profile = mkdtempSync(path.join(tmpdir(), profilePrefix));
    const env = { ...process.env };
    delete env.DBUS_SESSION_BUS_ADDRESS;
    delete env.DISPLAY;
    delete env.WAYLAND_DISPLAY;
    const chrome = spawn(browser, [
      "--headless=new", "--disable-gpu", "--no-sandbox",
      "--no-first-run", "--no-default-browser-check",
      "--disable-dev-shm-usage", "--disable-extensions",
      "--disable-sync", "--disable-background-networking", "--mute-audio",
      `--remote-debugging-port=${debugPort}`, "--remote-debugging-address=127.0.0.1",
      `--user-data-dir=${profile}`, "about:blank",
    ], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"], env });
    children.push(chrome);
    let stderrTail = "";
    chrome.stderr.on("data", (d) => { stderrTail = (stderrTail + d).slice(-4000); });
    let exited = false;
    chrome.once("exit", () => { exited = true; });
    let target = null;
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline && !target) {
      try {
        const res = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
        if (res.ok) target = (await res.json()).find((x) => x.type === "page");
      } catch { /* not up yet */ }
      if (!target) {
        if (exited) break;
        await new Promise((r) => setTimeout(r, 250));
      }
    }
    if (target) return { chrome, target };
    lastStderr = stderrTail;
    console.log(`browser launch attempt ${attempt} exposed no page target (exited=${exited}); stderr tail: ${lastStderr.slice(-500)}`);
    try { chrome.kill("SIGTERM"); } catch { /* already gone */ }
    await new Promise((r) => setTimeout(r, 500));
    try { chrome.kill("SIGKILL"); } catch { /* already gone */ }
  }
  throw new Error(`browser did not expose a page target after 2 attempts; stderr: ${lastStderr}`);
}

test("live board: --tack menu keyboard/focus/resize/overflow and answer no-replay (real browser)", { timeout: 120000 }, async (t) => {
  const browser = findBrowserBinary();
  if (!browser) {
    t.skip("no Chrome/Chromium binary available; CI owns browser proof");
    return;
  }
  const put = await httpJson("PUT", `${fakeUrl}/__fake/state`, tackState());
  assert.equal(put.status, 200, put.text);

  const { chrome, target } = await launchBrowser(browser, "tack-browser-");

  let cdp;
  try {
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { once: true });
      ws.addEventListener("error", reject, { once: true });
    });
    cdp = new Cdp(ws);
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");

    const evaluate = async (expression) => {
      const out = await cdp.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
      if (out.exceptionDetails) {
        throw new Error(`evaluate failed: ${out.exceptionDetails.exception?.description || out.exceptionDetails.text}`);
      }
      return out.result.value;
    };
    const waitFor = async (expression, label, timeoutMs = 10000) => {
      const end = Date.now() + timeoutMs;
      let last;
      while (Date.now() < end) {
        last = await evaluate(expression);
        if (last) return last;
        await new Promise((r) => setTimeout(r, 150));
      }
      throw new Error(`timed out waiting for ${label}; last=${JSON.stringify(last)}`);
    };
    const key = async (k, code, vk) => {
      await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: k, code, windowsVirtualKeyCode: vk });
      await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: k, code, windowsVirtualKeyCode: vk });
    };
    const setViewport = async (width, height) => {
      await cdp.send("Emulation.setDeviceMetricsOverride", {
        width, height, deviceScaleFactor: 1, mobile: width < 500,
      });
      await new Promise((r) => setTimeout(r, 400));
    };
    const shellState = () => evaluate(`(() => {
      const shell = document.querySelector('.tack-shell');
      const menu = document.getElementById('tack-menu');
      const nav = document.getElementById('tack-nav');
      return {
        href: location.href,
        navOpen: !!shell && shell.classList.contains('nav-open'),
        expanded: menu && menu.getAttribute('aria-expanded'),
        activeId: document.activeElement && document.activeElement.id,
        activeTag: document.activeElement && document.activeElement.tagName,
        menuDisplay: menu && getComputedStyle(menu).display,
        navDisplay: nav && getComputedStyle(nav).display,
        innerWidth: innerWidth,
        docScrollWidth: document.documentElement.scrollWidth,
        bodyScrollWidth: document.body.scrollWidth,
      };
    })()`);
    const assertNoHScroll = (s, label) => {
      assert.ok(
        s.docScrollWidth <= s.innerWidth && s.bodyScrollWidth <= s.innerWidth,
        `${label}: no horizontal scrolling (innerWidth=${s.innerWidth} doc=${s.docScrollWidth} body=${s.bodyScrollWidth})`,
      );
    };

    // --- Mobile 390x844: keyboard open, Escape focus return, reopen.
    // The first assertion is the criterion itself: a menu trigger
    // exists in the tab order at phone width. On a tree without
    // the Tack shell this wait times out (no #tack-menu to focus),
    // which is the keyboard defect, recorded as such.
    await setViewport(390, 844);
    await cdp.send("Page.navigate", { url: `${tackUrl}/` });
    // Preflight with diagnostics: if the shell is absent the
    // failure names the observed page (URL, title, body snippet)
    // instead of a bare timeout, so a red run distinguishes
    // "no shell served" from "menu present but keyboard/screen
    // behaviour broken" — the assertions below (Space open,
    // Escape focus return, resize, overflow) are only reached
    // once this preflight passes, and a mutation of the keyboard
    // handling in tack.js fails at those steps, not here.
    try {
      await waitFor(`!!document.getElementById('tack-menu')`, "tack menu trigger present and keyboard-focusable at mobile width");
    } catch (err) {
      let diag = null;
      try {
        diag = await evaluate(`(() => ({
          href: location.href, title: document.title,
          readyState: document.readyState,
          body: (document.body && document.body.innerText || "").slice(0, 200),
        }))()`);
      } catch { /* page itself errored; diag stays null */ }
      assert.fail(`tack shell absent at mobile width (preflight): ${err.message}; page=${JSON.stringify(diag)}`);
    }
    await waitFor(`!!document.querySelector('.tack-shell')`, "tack shell at mobile width");
    let s = await shellState();
    console.log(`tack browser mobile initial: ${JSON.stringify(s)}`);
    assert.notEqual(s.menuDisplay, "none", "menu trigger visible on phone width");
    assert.equal(s.expanded, "false");
    assertNoHScroll(s, "mobile initial");

    await evaluate(`document.getElementById('tack-menu').focus()`);
    s = await shellState();
    assert.equal(s.activeId, "tack-menu", "menu trigger is keyboard/focus reachable before Space is pressed");
    await key(" ", "Space", 32);
    s = await waitFor(`document.querySelector('.tack-shell').classList.contains('nav-open') && document.getElementById('tack-menu').getAttribute('aria-expanded') === 'true'`, "menu opened by Space key");
    s = await shellState();
    console.log(`tack browser mobile after Space: (keyboard) ${JSON.stringify(s)}`);
    assert.equal(s.activeId, "tack-menu", "keyboard open starts from focus on the menu trigger");
    assertNoHScroll(s, "mobile menu open");

    await evaluate(`document.querySelector('#tack-nav a').focus()`);
    await key("Escape", "Escape", 27);
    await waitFor(`!document.querySelector('.tack-shell').classList.contains('nav-open') && document.activeElement.id === 'tack-menu'`, "Escape closes and returns focus to trigger");
    s = await shellState();
    console.log(`tack browser mobile after Escape: ${JSON.stringify(s)}`);
    assert.equal(s.expanded, "false");

    // Reopen by keyboard, then resize to desktop:
    // the phone-open state clears and the nav shows in its column.
    await key(" ", "Space", 32);
    await waitFor(`document.querySelector('.tack-shell').classList.contains('nav-open')`, "menu reopened by Space key");
    await setViewport(1440, 900);
    s = await shellState();
    console.log(`tack browser after resize to desktop: ${JSON.stringify(s)}`);
    assert.equal(s.navOpen, false, "resize to desktop clears the phone-open state");
    assert.equal(s.expanded, "false");
    assert.notEqual(s.navDisplay, "none", "nav visible in desktop column");
    assertNoHScroll(s, "desktop after resize");

    // Back to mobile: resize alone does not reopen; keyboard does.
    await setViewport(390, 844);
    s = await shellState();
    assert.equal(s.navOpen, false, "resize back to phone does not reopen the menu");
    await evaluate(`document.getElementById('tack-menu').focus()`);
    await key(" ", "Space", 32);
    await waitFor(`document.querySelector('.tack-shell').classList.contains('nav-open')`, "menu reopened after resize round-trip");
    s = await shellState();
    assertNoHScroll(s, "mobile reopened after resize round-trip");
    console.log(`tack browser mobile reopened: ${JSON.stringify(s)}`);

    // --- Existing journal still opens from the same server.
    await cdp.send("Page.navigate", { url: `${tackUrl}/journal` });
    await waitFor(`!!document.querySelector('.board.journal')`, "journal page at /journal");
    console.log("tack browser: journal opens at /journal in the real browser");

    // --- Answer handling: ambiguous failure must not replay.
    await setViewport(1440, 900);
    await cdp.send("Page.navigate", { url: `${tackUrl}/` });
    await waitFor(`!!document.querySelector('.tack-answer-form') && document.readyState === 'complete'`, "answer form on tack page");
    const answerPosts = [];
    let answerMode = "continue";
    await cdp.send("Fetch.enable", {
      patterns: [{ urlPattern: "*actions/answer*", requestStage: "Request" }],
    });
    cdp.on("Fetch.requestPaused", async ({ requestId, request }) => {
      console.log(`tack browser intercepted ${request.method} ${request.url} mode=${answerMode}`);
      answerPosts.push(request.postData || "");
      try {
        if (answerMode === "fail") {
          await cdp.send("Fetch.failRequest", { requestId, errorReason: "Failed" });
        } else if (answerMode === "ambiguous") {
          // The real server's shape for a failure with no JSON
          // verdict from the action command (asserted in the
          // structured-refusal test): parsable, but explicitly
          // definitive:false — tack.js must treat it as unconfirmed.
          const body = Buffer.from(JSON.stringify({ ok: false, definitive: false, error: "action command exited 3" })).toString("base64");
          await cdp.send("Fetch.fulfillRequest", {
            requestId, responseCode: 502,
            responseHeaders: [{ name: "Content-Type", value: "application/json" }],
            body,
          });
        } else if (answerMode === "refuse") {
          // Exactly the shape the real board server now sends for
          // a definitive refusal (asserted against the real server
          // in the structured-refusal test below): a parsable JSON
          // {ok:false, definitive:true} body, not a bare {ok:false}
          // invented for this browser test.
          const body = Buffer.from(JSON.stringify({ ok: false, definitive: true, error: "refused by fixture" })).toString("base64");
          await cdp.send("Fetch.fulfillRequest", {
            requestId, responseCode: 502,
            responseHeaders: [{ name: "Content-Type", value: "application/json" }],
            body,
          });
        } else if (answerMode === "missingverdict") {
          // A parsable {ok:false} JSON error with NO definitive
          // verdict at all (e.g. a proxy 502): an absent verdict
          // does not establish that no write occurred, so tack.js
          // must treat it as unconfirmed, never as a safe retry.
          const body = Buffer.from(JSON.stringify({ ok: false, error: "bad gateway" })).toString("base64");
          await cdp.send("Fetch.fulfillRequest", {
            requestId, responseCode: 502,
            responseHeaders: [{ name: "Content-Type", value: "application/json" }],
            body,
          });
        } else if (answerMode === "okfalse200") {
          // Same absent verdict on an HTTP 200 {ok:false} body (an
          // action command that answered 200 without confirming):
          // still not proof the write did not happen.
          const body = Buffer.from(JSON.stringify({ ok: false, error: "not confirmed" })).toString("base64");
          await cdp.send("Fetch.fulfillRequest", {
            requestId, responseCode: 200,
            responseHeaders: [{ name: "Content-Type", value: "application/json" }],
            body,
          });
        } else {
          await cdp.send("Fetch.continueRequest", { requestId });
        }
      } catch (err) {
        console.log(`tack browser fetch interception error (${answerMode}): ${err.message}`);
      }
    });
    const fillAndSubmit = async (answer) => {
      await evaluate(`(() => {
        const details = document.querySelector('.tack-details');
        if (details && !details.open) document.querySelector('.tack-details summary').click();
        const form = document.querySelector('.tack-answer-form');
        const input = form.querySelector('input[name="answer"]');
        input.value = ${JSON.stringify(answer)};
        input.dispatchEvent(new Event('input', { bubbles: true }));
        form.querySelector('button[type="submit"], button')?.click();
      })()`);
    };
    const answerState = () => evaluate(`(() => {
      const form = document.querySelector('.tack-answer-form');
      const button = form && form.querySelector('button');
      const status = form && form.querySelector('.tack-answer-status');
      return {
        status: status && status.textContent,
        buttonText: button && button.textContent,
        buttonDisabled: button && button.disabled,
        buttonType: button && button.type,
      };
    })()`);

    // Ambiguous: the POST dies with no response (it may have
    // committed server-side). The form must not offer a retry that
    // replays the same answer; recovery is a read-only reload.
    answerMode = "fail";
    await fillAndSubmit("Ambiguous fixture answer");
    await waitFor(`document.querySelector('.tack-answer-status').textContent.includes("Couldn't confirm")`, "unconfirmed status after ambiguous failure");
    let a = await answerState();
    console.log(`tack browser ambiguous answer: ${JSON.stringify(a)} posts=${answerPosts.length}`);
    assert.equal(answerPosts.length, 1, "exactly one answer POST was attempted");
    assert.notEqual(a.buttonText, "Retry answer", "no blind retry offered after an ambiguous failure");
    assert.equal(a.buttonType, "button", "submit control is replaced by a check-status action");
    // Even a forced submit event now must not send a second POST.
    answerMode = "continue";
    await evaluate(`document.querySelector('.tack-answer-form').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }))`);
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(answerPosts.length, 1, "ambiguous failure never replays the answer");
    console.log("tack browser: ambiguous answer held at one POST; recovery is reload/readback, not replay");

    // Structured ambiguity: the real server's {ok:false,
    // definitive:false} JSON (action died with no verdict) must
    // land in the same no-replay path, not the retry path.
    await cdp.send("Page.navigate", { url: `${tackUrl}/` });
    await waitFor(`!!document.querySelector('.tack-answer-form') && document.readyState === 'complete'`, "answer form after reload (ambiguous-json)");
    await cdp.send("Fetch.enable", {
      patterns: [{ urlPattern: "*actions/answer*", requestStage: "Request" }],
    });
    answerPosts.length = 0;
    answerMode = "ambiguous";
    await fillAndSubmit("Structured ambiguous fixture answer");
    await waitFor(`document.querySelector('.tack-answer-status').textContent.includes("Couldn't confirm")`, "unconfirmed after structured ambiguous failure");
    a = await answerState();
    console.log(`tack browser structured-ambiguous answer: ${JSON.stringify(a)} posts=${answerPosts.length}`);
    assert.equal(answerPosts.length, 1, "exactly one answer POST was attempted");
    assert.notEqual(a.buttonText, "Retry answer", "definitive:false never offers a blind retry");
    assert.equal(a.buttonType, "button", "structured ambiguity also lands on the check-status action");

    // Missing verdict: a parsable {ok:false} error body with NO
    // definitive field at all (502 proxy shape, and the HTTP 200
    // {ok:false} shape) must also land in the no-replay path.
    // Only an explicit definitive:true may offer a retry; an
    // absent verdict does not prove the write did not happen.
    const runMissingVerdictMode = async (mode, answer, label) => {
      await cdp.send("Page.navigate", { url: `${tackUrl}/` });
      await waitFor(`!!document.querySelector('.tack-answer-form') && document.readyState === 'complete'`, `answer form after reload (${label})`);
      await cdp.send("Fetch.enable", {
        patterns: [{ urlPattern: "*actions/answer*", requestStage: "Request" }],
      });
      answerPosts.length = 0;
      answerMode = mode;
      await fillAndSubmit(answer);
      await waitFor(`document.querySelector('.tack-answer-status').textContent.includes("Couldn't confirm")`, `unconfirmed after ${label}`);
      const st = await answerState();
      console.log(`tack browser ${label} answer: ${JSON.stringify(st)} posts=${answerPosts.length}`);
      assert.equal(answerPosts.length, 1, "exactly one answer POST was attempted");
      assert.notEqual(st.buttonText, "Retry answer", `${label}: absent definitive verdict never offers a blind retry`);
      assert.equal(st.buttonType, "button", `${label}: lands on the check-status action`);
    };
    await runMissingVerdictMode("missingverdict", "Missing verdict fixture answer", "missing-verdict 502");
    await runMissingVerdictMode("okfalse200", "Ok-false 200 fixture answer", "ok:false 200");

    // Definitive refusal: the server answered ok:false, so retry is
    // explicit — and it reuses the same idempotency key, which the
    // server forwards to the action command in the envelope (the
    // downstream service owns dedupe on that key; this test proves
    // the forwarding, in the browser below and against the real
    // server in the structured-refusal test after this one).
    // Editing the answer is a new intent.
    await cdp.send("Page.navigate", { url: `${tackUrl}/` });
    await waitFor(`!!document.querySelector('.tack-answer-form') && document.readyState === 'complete'`, "answer form after reload");
    // Navigation can reset Fetch interception; re-enable it.
    await cdp.send("Fetch.enable", {
      patterns: [{ urlPattern: "*actions/answer*", requestStage: "Request" }],
    });
    answerPosts.length = 0;
    answerMode = "refuse";
    await fillAndSubmit("Refused fixture answer");
    try {
      await waitFor(`document.querySelector('.tack-answer-status').textContent.includes("Failed")`, "failed status after definitive refusal");
    } catch (err) {
      console.log(`tack browser refusal debug: state=${JSON.stringify(await answerState())} posts=${answerPosts.length}`);
      throw err;
    }
    a = await answerState();
    console.log(`tack browser refused answer: ${JSON.stringify(a)}`);
    assert.equal(a.buttonDisabled, false, "definitive refusal re-enables an explicit retry");
    const firstKey = JSON.parse(answerPosts[0]).idempotency_key;
    assert.ok(firstKey, "answer POST carries an idempotency_key");
    answerMode = "continue";
    await fillAndSubmit("Refused fixture answer");
    await waitFor(`document.querySelector('.tack-answer-status').textContent === 'Sent'`, "retry sent");
    a = await answerState();
    console.log(`tack browser retried answer: ${JSON.stringify(a)} posts=${answerPosts.length}`);
    assert.equal(answerPosts.length, 2);
    assert.equal(JSON.parse(answerPosts[1]).idempotency_key, firstKey, "retry with unchanged text reuses the same idempotency key");
    assert.equal(a.buttonDisabled, true, "a sent answer stays disabled and cannot replay");
    await cdp.send("Fetch.disable");
  } finally {
    try { if (cdp) cdp.ws.close(); } catch { /* already gone */ }
    chrome.kill("SIGTERM");
  }
});

test("live board: action failures are structured JSON (definitive refusal retries, ambiguous does not) and Idempotency-Key is forwarded", { timeout: 30000 }, async () => {
  assert.equal(typeof createBoardServer, "function", "createBoardServer exported by board-server.mjs");
  const servers = [];
  const startWithAction = async (fixture) => {
    const port = await freePort();
    const srv = createBoardServer({
      snapshotCmd: `bash ${path.join(ROOT, "tests", "fixtures", "snapshot-cmd.sh")}`,
      actionCmd: `bash ${path.join(ROOT, "tests", "fixtures", fixture)}`,
      host: "127.0.0.1", port,
    });
    servers.push(srv);
    await new Promise((resolve) => srv.listen(port, "127.0.0.1", resolve));
    return `http://127.0.0.1:${port}`;
  };
  const postAction = async (url, body, headers = {}) => {
    const res = await fetch(`${url}/actions/answer`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { /* keep null: unparsable */ }
    return { status: res.status, body: parsed, text };
  };
  try {
    // Definitive refusal: exit 1 with the documented refusal JSON
    // on stdout. The real server must answer parsable JSON
    // {ok:false, definitive:true, refusal:{...}} — the shape the
    // browser test's refuse mode reproduces — so tack.js can offer
    // an explicit retry instead of falling into "unconfirmed".
    const refuseUrl = await startWithAction("action-cmd-refuse.sh");
    const refused = await postAction(refuseUrl, { answer: "fixture answer" }, { "Idempotency-Key": "hdr-key-1" });
    console.log(`tack refusal (real server): status=${refused.status} body=${refused.text.slice(0, 160)}`);
    assert.equal(refused.status, 502);
    assert.ok(refused.body && typeof refused.body === "object", "refusal is parsable JSON, not text/plain");
    assert.equal(refused.body.ok, false);
    assert.equal(refused.body.definitive, true, "a documented refusal is definitive: explicit retry is safe");
    assert.equal(refused.body.refusal?.code, "refused_by_fixture", "downstream refusal verdict is preserved");
    // The Idempotency-Key header is not dropped: it reaches the
    // action command inside the envelope payload.
    assert.equal(
      refused.body.refusal?.echo?.payload?.idempotency_key, "hdr-key-1",
      "Idempotency-Key header forwarded into envelope payload.idempotency_key",
    );

    // Ambiguous failure: exit 3, no JSON verdict. The server must
    // say so explicitly (definitive:false) so tack.js keeps the
    // no-replay "Check status" path instead of offering a retry
    // that could replay a committed write.
    const brokenUrl = await startWithAction("action-cmd-broken.sh");
    const broken = await postAction(brokenUrl, { answer: "fixture answer" });
    console.log(`tack broken action (real server): status=${broken.status} body=${broken.text.slice(0, 160)}`);
    assert.equal(broken.status, 502);
    assert.ok(broken.body && typeof broken.body === "object", "ambiguous failure is parsable JSON with an explicit verdict");
    assert.equal(broken.body.ok, false);
    assert.equal(broken.body.definitive, false, "no JSON verdict: outcome stays unconfirmed, never a blind retry");

    // Non-refusal JSON diagnostics must NOT be marked definitive:
    // (a) exit 3 with diagnostic-shaped JSON after a possible
    // commit, and (b) exit 1 with a JSON object that is not the
    // documented {code,message,field} refusal verdict. Either
    // would let a client replay a committed write if the server
    // called it definitive.
    for (const [fixture, label] of [
      ["action-cmd-diagnostic.sh", "exit 3 with JSON diagnostic"],
      ["action-cmd-badverdict.sh", "exit 1 with non-refusal JSON"],
    ]) {
      const diagUrl = await startWithAction(fixture);
      const diag = await postAction(diagUrl, { answer: "fixture answer" });
      console.log(`tack ${label} (real server): status=${diag.status} body=${diag.text.slice(0, 160)}`);
      assert.equal(diag.status, 502, `${label}: structured 502`);
      assert.ok(diag.body && typeof diag.body === "object", `${label}: parsable JSON`);
      assert.equal(diag.body.ok, false, label);
      assert.equal(diag.body.definitive, false, `${label}: outcome stays unconfirmed, never a blind retry`);
    }

    // Header forwarding on the healthy --tack server too, and a
    // payload key is never overwritten by the header default.
    const viaHeader = await fetch(`${tackUrl}/actions/answer`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": "hdr-key-2" },
      body: JSON.stringify({ answer: "fixture answer" }),
    });
    const viaHeaderBody = await viaHeader.json();
    assert.equal(viaHeader.status, 200, JSON.stringify(viaHeaderBody));
    assert.equal(viaHeaderBody.echo.payload.idempotency_key, "hdr-key-2", "header key forwarded when payload has none");
    const viaPayload = await httpJson("POST", `${tackUrl}/actions/answer`, { answer: "fixture answer", idempotency_key: "payload-key-1" });
    assert.equal(viaPayload.body.echo.payload.idempotency_key, "payload-key-1", "payload key preserved on the healthy path");
    console.log("tack structured refusal: definitive JSON for refusals, definitive:false for unconfirmed failures, Idempotency-Key forwarded (header fallback, payload preserved)");
  } finally {
    for (const srv of servers) await new Promise((resolve) => srv.close(resolve));
  }
});

test("live board: --tack shell surfaces upstream failure as 502 and recovers", { timeout: 30000 }, async () => {
  const put = await httpJson("PUT", `${fakeUrl}/__fake/state`, tackState());
  assert.equal(put.status, 200, put.text);
  let r = await getPage(`${tackUrl}/`);
  assert.equal(r.status, 200);
  const scripted = await httpJson("POST", `${fakeUrl}/__fake/script`, {
    method: "GET", path: `/v1/leaders/${LEADER}/board`,
    respond: { status: 503, body: { code: "store_unavailable", message: "down", field: null } },
  });
  assert.equal(scripted.status, 200, scripted.text);
  r = await getPage(`${tackUrl}/`);
  console.log(`tack shell scripted-503 case: status=${r.status} body=${r.text.slice(0, 80)}`);
  assert.ok([502, 503].includes(r.status));
  assert.ok(r.text.includes("unavailable"));
  assert.ok(!r.text.includes("Pick the fixture colour"), "no stale/fabricated shell on failure");
  r = await getPage(`${tackUrl}/`);
  assert.equal(r.status, 200, "retry after failure recovers");
  assert.ok(r.text.includes("Pick the fixture colour"));
});

// NOT-1782: tack.scope.v1 — read all authorized leaders on one
// installed board. Two leaders share the same goal/quest/
// objective numbers (G1/Q1/O1 under each leader prefix — the
// fake's board schema requires that prefix; a pure-renderer test
// below also proves bare shared IDs stay distinct). They must
// stay distinct under leader+object keys. One expired (revoked)
// grant shows an explicit unavailable section with no data from
// (or of) any other scope; restoring it and refreshing recovers.
const JIN = "jin";
const JIN_SECRET = "qs-fixture-jin-read";
const JIN_TOKEN = {
  id: "tok-jin-read", secret: JIN_SECRET, leader: JIN,
  label: "jin fixture reader", scopes: ["read:jin"],
  session: null, run: null, revoked: false, version: 1,
};

function sharedBoard(leader, goalTitle, questTitle, objTitle, ask) {
  // Full record shapes (the fake validates its board response
  // against the objective/quest schemas, including the
  // leader-prefixed ID patterns), sharing the G1/Q1/O1 numbers
  // across leaders on purpose.
  const obj = {
    ...objective(1, 1, 1),
    id: `${leader}/O1`, leader, title: objTitle, label: null,
    owner: `leader:${leader}`,
    session: "claude:session-shared-1", raised_in: "claude:session-shared-1",
    status: ask ? "waiting" : "active",
    waiting_on: ask ? "owner" : "none",
    ask: ask || null,
    asked_at: ask ? "2026-01-15T12:00:00-08:00" : null,
    goal_id: `${leader}/G1`, quest: `${leader}/G1/Q1`, done_check: null,
  };
  return {
    schema: "quest-board-snapshot/1",
    generated_at: "2026-01-15T12:00:00Z",
    title: `${leader} shared-id board`,
    leader,
    goals: [{
      id: `${leader}/G1`,
      title: goalTitle,
      state: "active",
      why: "Shared-id fixture",
      done_when: "Shared-id fixture done",
      objectives: [obj],
      quests: [{
        id: `${leader}/G1/Q1`, leader, goal_id: `${leader}/G1`, title: questTitle,
        summary: `${leader} quest summary`, state: "active",
        done_when: null, by: null, done: null, version: 1,
        status: "active", group: ask ? "needs-you" : "in-flight",
        waiting_on: ask ? "human" : "none",
        ask: ask || null, latest_answer: null,
        next: "Next fixture step", updated: "2026-01-14",
        check_by: "2026-01-20", evidence: [],
      }],
      done: [],
    }],
  };
}

function twoLeaderState({ jinRevoked = false } = {}) {
  return {
    tokens: [TOKEN, { ...JIN_TOKEN, revoked: jinRevoked }],
    boards: {
      [LEADER]: sharedBoard(LEADER, "Mara shared goal", "Mara shared quest", "Mara shared objective", "Mara owner ask?"),
      [JIN]: sharedBoard(JIN, "Jin shared goal", "Jin shared quest", "Jin shared objective", null),
    },
  };
}

test("live board: tack.scope.v1 all leaders stay distinct, expired grant unavailable, restore recovers", { timeout: 60000 }, async () => {
  // Red-first note: no assertion on (possibly missing) new
  // exports comes first. The HTTP behaviour below — both leaders
  // on one board under leader+object keys, an expired grant's
  // unavailable section with no other scope's data, and recovery
  // after restore — is the failure a pre-fix tree must show.
  assert.equal(typeof createBoardServer, "function", "createBoardServer exported by board-server.mjs");
  const port = await freePort();
  const srv = createBoardServer({
    questUrl: fakeUrl,
    // `leader` duplicates the first grants entry (deduped by
    // normalizeGrants); naming it keeps this construction valid
    // on a pre-fix tree too, so the red-first failure below is
    // the missing all-leaders behaviour, not a constructor error.
    leader: LEADER,
    leaders: [
      { leader: LEADER, token: SECRET },
      { leader: JIN, token: JIN_SECRET },
    ],
    tack: true,
    actionCmd: `bash ${path.join(ROOT, "tests", "fixtures", "action-cmd.sh")}`,
    host: "127.0.0.1", port,
  });
  try {
    await new Promise((resolve) => srv.listen(port, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${port}`;

    let put = await httpJson("PUT", `${fakeUrl}/__fake/state`, twoLeaderState());
    assert.equal(put.status, 200, put.text);

    // Board -> All leaders: both scopes on one page, shared bare
    //IDs stay distinct under leader+object keys.
    let r = await getPage(`${base}/tack?leader=all`);
    console.log(`scope all: status=${r.status} scopeHeader=${r.headers.get("x-tack-scope")}`);
    // Behaviour first (the red-first failure on a pre-fix tree):
    // both leaders' shared-ID goals/quests/objectives readable
    // on this one board, under distinct leader+object keys.
    assert.ok(r.text.includes("Mara shared objective") && r.text.includes("Jin shared objective"), "both leaders readable on one board");
    assert.ok(r.text.includes("Mara shared goal") && r.text.includes("Jin shared goal"));
    assert.ok(r.text.includes("Mara shared quest") && r.text.includes("Jin shared quest"));
    assert.ok(r.text.includes('data-goal-key="mara::mara/G1"'), "mara G1 keyed by leader+goal");
    assert.ok(r.text.includes('data-goal-key="jin::jin/G1"'), "jin G1 keyed by leader+goal, distinct from mara");
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("x-tack-scope"), "tack.scope.v1");
    assert.ok(r.text.includes('<meta name="tack-contract" content="tack.shell.v1">'));
    assert.ok(r.text.includes('<meta name="tack-scope" content="tack.scope.v1">'), "scope contract meta");
    assert.ok(r.text.includes('data-tack-scope="tack.scope.v1"'), "scope contract on shell");
    assert.ok(r.text.includes("data-scope=\"all\""), "active scope is all");
    assert.ok(r.text.includes('<option value="all" selected>All leaders</option>'), "All leaders selected");
    assert.ok(r.text.includes(`<option value="${LEADER}">${LEADER}</option>`));
    assert.ok(r.text.includes(`<option value="${JIN}">${JIN}</option>`));
    assert.ok(r.text.includes('data-leader="mara"'), "mara section present");
    assert.ok(r.text.includes('data-leader="jin"'), "jin section present");
    assert.ok(r.text.includes('data-goal-key="mara::mara/G1"'), "mara G1 keyed by leader+goal");
    assert.ok(r.text.includes('data-goal-key="jin::jin/G1"'), "jin G1 keyed by leader+goal, distinct from mara");
    assert.ok(r.text.includes("Mara shared goal") && r.text.includes("Jin shared goal"));
    assert.ok(r.text.includes("Mara shared quest") && r.text.includes("Jin shared quest"));
    assert.ok(r.text.includes("Mara shared objective") && r.text.includes("Jin shared objective"));
    assert.ok(r.text.includes('data-quest-key="mara::mara/G1/Q1"'));
    assert.ok(r.text.includes('data-quest-key="jin::jin/G1/Q1"'));
    assert.ok(r.text.includes('data-leader="mara"') && r.text.includes("tack-answer-form"), "scoped answer form present");
    assert.ok(/tack-answer-form"[^>]*data-leader="mara"/.test(r.text), "answer form keyed by leader");
    assert.ok(!/<details[^>]*\sopen[\s>]/.test(r.text), "secondary choices stay closed until invoked");
    // Shared scoped model in the page data: per-leader models plus
    // a composite-keyed goal index.
    const dataMatch = r.text.match(/<script id="data" type="application\/json">([\s\S]*?)<\/script>/);
    assert.ok(dataMatch, "scoped model script present");
    const scoped = JSON.parse(dataMatch[1]);
    assert.equal(scoped.contract, "tack.scope.v1");
    assert.equal(scoped.scope, "all");
    assert.deepEqual(scoped.leaders.map((l) => l.leader), [LEADER, JIN]);
    assert.ok(scoped.leaders.every((l) => l.available === true));
    assert.deepEqual(
      scoped.goals.map((g) => g.key).sort(),
      ["jin::jin/G1", "mara::mara/G1"],
      "two leaders sharing goal G1 stay distinct in the scoped model",
    );
    console.log(`scope all observed: leaders=${scoped.leaders.map((l) => l.leader).join(",")} goalKeys=${scoped.goals.map((g) => g.key).join(",")}`);

    // Default (no filter) on a multi-grant board is also All.
    r = await getPage(`${base}/tack`);
    assert.equal(r.status, 200);
    assert.ok(r.text.includes('data-scope="all"'), "default scope is all leaders");
    assert.ok(r.text.includes("Jin shared objective"));

    // Select one leader: only that scope renders; journal keeps
    // the same scope filter across navigation.
    r = await getPage(`${base}/tack?leader=mara`);
    assert.equal(r.status, 200);
    assert.ok(r.text.includes('data-scope="mara"'));
    assert.ok(r.text.includes("Mara shared objective"));
    assert.ok(!r.text.includes("Jin shared objective"), "single-leader view never leaks another scope");
    assert.ok(r.text.includes('href="/journal?leader=mara"'), "journal link preserves the leader filter");
    assert.ok(r.text.includes('<option value="all">All leaders</option>'), "All leaders picker offers return to All");
    assert.ok(!r.text.includes("tack-leader-links"), "no leader chip row under the title");
    const journal = await getPage(`${base}/journal?leader=mara`);
    assert.equal(journal.status, 200);
    assert.ok(journal.text.includes("Mara shared objective"), "journal serves the scoped leader");
    assert.ok(!journal.text.includes("Jin shared objective"));
    // Scoped Journal has a path back to the same scoped board,
    // with the leader filter preserved.
    assert.ok(journal.text.includes("tack-journal-back"), "scoped journal renders a back-to-board link");
    assert.ok(/href="\/tack\?[^"]*leader=mara/.test(journal.text), "journal back link returns to the scoped board");
    assert.ok(journal.text.includes("Board"), "journal back link labelled Board");

    // Filters survive navigation: every other query filter rides
    // the leader links, the Board link and the Journal link —
    // returning to All never drops the project context. (The
    // #quest selection is a fragment the server never sees;
    // tack.js re-applies the live hash to these links, asserted
    // via the client contract below, and renderScopedTackPage
    // itself honours a caller-supplied hash.)
    r = await getPage(`${base}/tack?leader=mara&view=grid&sort=state`);
    assert.equal(r.status, 200);
    assert.ok(r.text.includes("view=grid") && r.text.includes("sort=state"), "extra filters present on filtered board");
    assert.ok(/href="\/tack\?[^"]*leader=mara[^"]*view=grid[^"]*sort=state/.test(r.text), "Board link preserves leader + filters");
    assert.ok(/href="\/journal\?[^"]*leader=mara[^"]*view=grid[^"]*sort=state/.test(r.text), "Journal link preserves leader + filters");
    assert.ok(r.text.includes('<option value="all">All leaders</option>') && r.text.includes(`<option value="${JIN}">${JIN}</option>`), "leader picker offers every scope; tack.js carries view+sort filters on selection");
    const filteredJournal = await getPage(`${base}/journal?leader=mara&view=grid&sort=state`);
    assert.equal(filteredJournal.status, 200);
    assert.ok(/tack-journal-back"[^>]*href="\/tack\?[^"]*leader=mara[^"]*view=grid[^"]*sort=state/.test(filteredJournal.text)
      || /href="\/tack\?[^"]*leader=mara[^"]*view=grid[^"]*sort=state"[^>]*>← Board/.test(filteredJournal.text),
    "journal back link preserves leader + filters");
    console.log("scope filters: leader/Board/Journal/back links preserve view+sort; journal has Board back-link");

    // Round trip from All leaders: selecting Jin's project on
    // the All board carries #quest=jin::<id>; tack.js transfers
    // that leader-scoped selection to the Journal link as
    // ?quest=... (fragments never reach the server), and the
    // Journal route must serve Jin — never the primary leader
    // (mara) — while its Board back-link returns to All keyed
    // by jin so board.js restores the same project selection.
    const jinKey = "jin::jin/G1/Q1";
    const journalFromAll = await getPage(`${base}/journal?leader=all&view=grid&sort=state&quest=${encodeURIComponent(jinKey)}`);
    assert.equal(journalFromAll.status, 200);
    assert.ok(journalFromAll.text.includes("Jin shared objective"), "journal from All serves the selected leader (jin), not the primary leader");
    assert.ok(journalFromAll.text.includes("Jin shared quest"), "journal from All shows the selected leader's quest");
    assert.ok(!journalFromAll.text.includes("Mara shared objective"), "selected-leader journal never falls back to primary leader data");
    assert.ok(/data-tack-leader="jin"/.test(journalFromAll.text), "journal back-link leader is the selected leader");
    assert.ok(/href="\/tack\?[^"]*leader=all[^"]*view=grid[^"]*sort=state/.test(journalFromAll.text), "journal back-link returns to All leaders with filters preserved");
    console.log("scope round-trip: All + quest=jin::jin/G1/Q1 -> journal serves jin; back-link returns to All");
    // An unconfigured leader in the selection fails closed:
    // explicit 502, never the primary leader's board as a
    // substitute (shared bare IDs must not make it plausible).
    const bogusJournal = await getPage(`${base}/journal?leader=all&quest=${encodeURIComponent("nobody::nobody/G1/Q1")}`);
    assert.equal(bogusJournal.status, 502, "unconfigured selected leader is an explicit 502, not a primary-leader fallback");
    assert.ok(!bogusJournal.text.includes("Mara shared objective") && !bogusJournal.text.includes("Jin shared objective"), "refused journal shows no other scope's data");

    // Expired grant: jin's token is revoked upstream. All view
    // shows an unavailable jin section, mara data intact, and no
    // jin data anywhere (never another scope's data in its place).
    put = await httpJson("PUT", `${fakeUrl}/__fake/state`, twoLeaderState({ jinRevoked: true }));
    assert.equal(put.status, 200, put.text);
    r = await getPage(`${base}/tack?leader=all`);
    console.log(`scope expired-jin: status=${r.status} unavailable=${/data-unavailable="true"/.test(r.text)}`);
    assert.equal(r.status, 200, "one expired grant degrades to a section, not a whole-board failure");
    assert.ok(r.text.includes("Partial data: 1 of 2 leaders unavailable"), "partial data explicit at top");
    assert.ok(/data-leader="jin"[^>]*data-unavailable="true"/.test(r.text), "jin section marked unavailable");
    assert.ok(r.text.includes("Unavailable"), "unavailable stated explicitly");
    assert.ok(r.text.includes('href="/tack?leader=all"'), "retry/refresh link preserves scope");
    assert.ok(r.text.includes("Mara shared objective"), "healthy leader still readable");
    assert.ok(!r.text.includes("Jin shared objective"), "expired scope shows no jin data");
    assert.ok(!r.text.includes("Jin shared goal"), "expired scope shows no jin goal data");

    // Selecting the expired leader alone: unavailable section,
    // and never the other leader's data as a substitute.
    r = await getPage(`${base}/tack?leader=jin`);
    assert.equal(r.status, 200);
    assert.ok(/data-leader="jin"[^>]*data-unavailable="true"/.test(r.text));
    assert.ok(!r.text.includes("Mara shared objective"), "unavailable scope never falls back to another leader's data");
    // The unread leader's goals are unknown, not empty: the
    // unavailable notice stands alone, never beside a fabricated
    // "No goals yet" for a scope that could not be read.
    console.log(`scope unavailable-jin-only observed: unavailable=${/data-unavailable="true"/.test(r.text)} noGoalsYet=${r.text.includes("No goals yet")}`);
    assert.ok(!r.text.includes("No goals yet"), "unavailable leader is never also reported as having no goals");

    // An unconfigured leader name is likewise an unavailable
    // section, fetched with no other grant's token.
    r = await getPage(`${base}/tack?leader=nobody`);
    assert.equal(r.status, 200);
    assert.ok(/data-leader="nobody"[^>]*data-unavailable="true"/.test(r.text), "unconfigured leader is unavailable, not leaked");
    assert.ok(!r.text.includes("No goals yet"), "unconfigured/unavailable leader is never also reported as having no goals");
    assert.ok(!r.text.includes("Mara shared objective") && !r.text.includes("Jin shared objective"));

    // Restore the grant and refresh: jin reads again.
    put = await httpJson("PUT", `${fakeUrl}/__fake/state`, twoLeaderState());
    assert.equal(put.status, 200, put.text);
    r = await getPage(`${base}/tack?leader=all`);
    assert.equal(r.status, 200);
    assert.ok(!r.text.includes('data-unavailable="true"'), "restored grant no longer unavailable");
    assert.ok(r.text.includes("Jin shared objective"), "restored leader reads after refresh");
    console.log("scope restored: jin section available again after grant restore + refresh");

    // Client contract: leader filter navigation preserves other
    // params/hash, selections keyed by leader+object, answers
    // carry their leader scope.
    const js = await getPage(`${base}/assets/tack.js`);
    assert.equal(js.status, 200);
    assert.ok(js.text.includes("tack-leader"), "leader selector drives navigation");
    assert.ok(js.text.includes("data-quest-key") || js.text.includes("quest-key"), "selection keyed by leader+quest");
    assert.ok(/leader\s*:\s*form\.dataset\.leader/.test(js.text), "answer payload carries scoped leader");
    // #quest selection rides scope links in the browser: the
    // server cannot see the fragment, so tack.js re-applies the
    // live hash to every .tack-scope-link, and the journal
    // script keeps its Board back-link's #quest=<leader>::<id>
    // in step (and understands an incoming #quest=...).
    assert.ok(js.text.includes("tack-scope-link"), "tack.js hydrates scope links");
    assert.ok(js.text.includes("syncScopeLinks"), "tack.js re-applies live filters/hash to scope links");
    assert.ok(js.text.includes("location.hash"), "tack.js preserves the #quest selection across navigation");
    // The fragment never reaches the server, so for the Journal
    // link tack.js must also transfer the selected leader into
    // the query (?quest=<leader>::<id>); otherwise a Journal
    // opened from All leaders can only ever serve the primary.
    assert.ok(js.text.includes("'/journal'"), "tack.js special-cases the Journal link");
    assert.ok(js.text.includes("searchParams.set('quest'"), "tack.js transfers the #quest selection to the Journal link as a quest query param");
    const boardJs = await getPage(`${base}/assets/board.js`);
    assert.equal(boardJs.status, 200);
    assert.ok(boardJs.text.includes("tack-journal-back"), "journal script keeps the Board back-link");
    assert.ok(boardJs.text.includes("syncJournalBackLink"), "journal script syncs back-link quest selection");
    assert.ok(boardJs.text.includes("quest"), "journal script understands #quest=<leader>::<id> selections");
    // Defence for direct/fragment-only Journal URLs (e.g.
    // /journal?leader=all#quest=jin::...): if the scoped
    // selection's leader is not this journal's leader, the
    // journal script re-routes to that leader's journal instead
    // of silently rewriting the back-link to the wrong project.
    assert.ok(boardJs.text.includes("keptLeader"), "journal script parses the leader out of a scoped #quest selection");
    assert.ok(boardJs.text.includes("location.replace"), "journal script re-routes a mismatched scoped selection to its own leader");
    console.log("scope client: tack.js preserves filters on leader change and keys selections by leader+object");

    // Pure scoped-model proof for literally identical bare IDs:
    // the fake's board schema requires leader-prefixed IDs on
    // the wire, so the HTTP flow above shares the G1/Q1/O1
    // numbers under each prefix. The scoped model itself must
    // key by leader+object even when the bare IDs are
    // byte-identical across leaders. (Folded into this test so
    // the red-first failure is the HTTP behaviour above, not a
    // missing export.)
    assert.equal(boardServer.TACK_SCOPE_CONTRACT, "tack.scope.v1");
    const snap = (leader) => ({
      title: `${leader} bare board`, leader, revision: 1,
      goals: [{
        id: "G1", title: `${leader} bare goal`, state: "active",
        objectives: [{ id: "O1", title: `${leader} bare objective`, status: "active", waiting_on: "none", goal_id: "G1", quest: "Q1" }],
        quests: [{ id: "Q1", leader, goal_id: "G1", title: `${leader} bare quest`, state: "active" }],
      }],
    });
    const pureScoped = boardServer.scopedModel([
      { leader: "mara", snapshot: snap("mara"), error: null },
      { leader: "jin", snapshot: snap("jin"), error: null },
    ], "all");
    assert.deepEqual(pureScoped.goals.map((g) => g.key).sort(), ["jin::G1", "mara::G1"]);
    const pureHtml = boardServer.renderScopedTackPage(pureScoped, {
      grants: [{ leader: "mara" }, { leader: "jin" }],
      params: new URLSearchParams("leader=all&view=grid"),
      hash: "#quest=mara%3A%3AQ1",
    });
    assert.ok(pureHtml.includes('data-goal-key="mara::G1"') && pureHtml.includes('data-goal-key="jin::G1"'));
    assert.ok(pureHtml.includes('data-quest-key="mara::Q1"') && pureHtml.includes('data-quest-key="jin::Q1"'));
    assert.ok(pureHtml.includes("mara bare objective") && pureHtml.includes("jin bare objective"));
    assert.ok(/href="\/tack\?[^"]*leader=all[^"]*view=grid[^"]*#quest=mara%3A%3AQ1/.test(pureHtml), "renderer preserves filters + #quest hash on scope links");
    assert.ok(/href="\/journal\?[^"]*leader=all[^"]*view=grid[^"]*#quest=mara%3A%3AQ1/.test(pureHtml), "renderer preserves filters + #quest hash on Journal link");
    assert.ok(/href="\/journal\?[^"#]*quest=mara%3A%3AQ1[^"]*#quest=mara%3A%3AQ1/.test(pureHtml), "renderer with a known #quest hash also carries quest= on the Journal link so the server can route the selected leader");
    const degraded = boardServer.scopedModel([
      { leader: "mara", snapshot: snap("mara"), error: null },
      { leader: "jin", snapshot: null, error: "grant expired" },
    ], "all");
    const degradedHtml = boardServer.renderScopedTackPage(degraded, { grants: [{ leader: "mara" }, { leader: "jin" }] });
    assert.ok(/data-leader="jin"[^>]*data-unavailable="true"/.test(degradedHtml));
    assert.ok(degradedHtml.includes("mara bare objective"));
    assert.ok(!degradedHtml.includes("jin bare objective"), "unavailable leader renders no data, its own or another scope's");
    console.log("scope pure model: bare G1/Q1 stay distinct per leader; unavailable entry renders no objective data");
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
});

test("live board: CLI configured grants (--leader repeated + --leader-token) read all leaders", { timeout: 60000 }, async () => {
  const put = await httpJson("PUT", `${fakeUrl}/__fake/state`, twoLeaderState());
  assert.equal(put.status, 200, put.text);
  const port = await freePort();
  const child = spawnNodeBin("bin/quest-board", [
    "serve",
    "--quest-url", fakeUrl,
    "--leader", LEADER,
    "--leader", JIN,
    "--leader-token", `${LEADER}=${SECRET}`,
    "--leader-token", `${JIN}=${JIN_SECRET}`,
    "--action-cmd", `bash ${path.join(ROOT, "tests", "fixtures", "action-cmd.sh")}`,
    "--host", "127.0.0.1", "--port", String(port),
    "--tack",
  ]);
  const base = `http://127.0.0.1:${port}`;
  try {
    await waitFor(`${base}/healthz`, 10000);
  } catch (err) {
    assert.fail(`CLI scoped board did not come up: ${err.message}`);
  }
  const r = await getPage(`${base}/tack?leader=all`);
  console.log(`CLI scope all: status=${r.status} mara=${r.text.includes("Mara shared objective")} jin=${r.text.includes("Jin shared objective")}`);
  assert.equal(r.status, 200);
  assert.ok(r.text.includes('data-goal-key="mara::mara/G1"') && r.text.includes('data-goal-key="jin::jin/G1"'));
  assert.ok(r.text.includes("Mara shared objective") && r.text.includes("Jin shared objective"));
  child.kill("SIGTERM");
});


// NOT-1783: tack.board.v1 — goals and running work first on Board.
// Board order is Needs-you strip -> goal cards (quest progress and
// state pips) -> Misc below the goals, with Running, Stuck and
// upcoming Routines in the rail. Filtering two leaders to one makes
// counts, rail, links and empty states follow the selection; a
// running objective whose run signal goes away (waiting_on run, no
// live signal) moves once, Running -> Stuck, after refresh. Quest
// links open the quest in the Journal with its parent goal focused,
// and new work starts with an explicit goal choice (Misc retained).
function boardFirstObjective(leader, n, overrides = {}) {
  return {
    ...objective(n, 1, 1),
    id: `${leader}/O${n}`, leader,
    owner: `leader:${leader}`,
    session: "claude:session-shared-1", raised_in: "claude:session-shared-1",
    goal_id: `${leader}/G1`, quest: `${leader}/G1/Q1`,
    ask: null, asked_at: null, done_check: null,
    ...overrides,
  };
}

function boardFirstQuest(leader, qn, title) {
  return {
    id: `${leader}/G1/Q${qn}`, leader, goal_id: `${leader}/G1`, title,
    summary: `${title} summary`, state: "active",
    done_when: `${title} is done and verified`, by: null, done: null, version: 1,
    status: "active", group: "in-flight",
    waiting_on: "none", ask: null, latest_answer: null,
    next: "Next fixture step", updated: "2026-01-14",
    check_by: "2026-01-20", evidence: [],
  };
}

function boardFirstState({ maraRunningSignal = "running", jinRoutine = false } = {}) {
  const maraRunning = boardFirstObjective(LEADER, 1, {
    title: "Running fixture objective", status: "active",
    waiting_on: "run", signal_state: maraRunningSignal,
  });
  const maraAsk = boardFirstObjective(LEADER, 2, {
    title: "Ask fixture objective", status: "waiting",
    waiting_on: "owner", signal_state: "unknown",
    ask: "Mara board ask?", asked_at: "2026-01-15T12:00:00-08:00",
  });
  const maraDone = boardFirstObjective(LEADER, 3, {
    title: "Done fixture objective", status: "done",
    waiting_on: "none", signal_state: "unknown", done_check: "fixture record",
  });
  const maraStuck = boardFirstObjective(LEADER, 4, {
    title: "Stuck fixture objective", status: "active",
    waiting_on: "run", signal_state: "unknown", quest: `${LEADER}/G1/Q2`,
  });
  const maraMisc = boardFirstObjective(LEADER, 9, {
    title: "Misc fixture objective", status: "active",
    waiting_on: "none", signal_state: "unknown",
    goal_id: null, quest: "misc",
  });
  const jinPlanned = boardFirstObjective(JIN, 1, {
    title: "Jin planned objective", status: "active",
    waiting_on: "none", signal_state: "unknown",
  });
  const boardFor = (leader, goalTitle, quests, objectives) => ({
    schema: "quest-board-snapshot/1",
    generated_at: "2026-01-15T12:00:00Z",
    title: `${leader} board-first board`,
    leader,
    goals: [{
      id: `${leader}/G1`, title: goalTitle, state: "active",
      why: "Board-first fixture", done_when: "Board-first fixture done",
      objectives, quests, done: [],
    }],
  });
  const maraBoard = boardFor(LEADER, "Mara board goal", [
    boardFirstQuest(LEADER, 1, "Mara running quest"),
    boardFirstQuest(LEADER, 2, "Mara stuck quest"),
  ], [maraRunning, maraAsk, maraDone, maraStuck]);
  maraBoard.goals.push({
    id: "none", title: "No goal", unlinked: true,
    quests: [], objectives: [maraMisc], done: [],
  });
  const jinBoard = boardFor(JIN, "Jin board goal", [
    boardFirstQuest(JIN, 1, "Jin planned quest"),
  ], [jinPlanned]);
  return {
    tokens: [TOKEN, JIN_TOKEN],
    boards: { [LEADER]: maraBoard, [JIN]: jinBoard },
    routines: [{
      id: "morning-check", leader: LEADER, title: "Morning fixture check",
      label: null, schedule: "daily 06:00", timezone: "America/Los_Angeles",
      instructions: "Run the morning fixture check.",
      enabled: true, hosted_scheduler: false,
      goal_id: `${LEADER}/G1`, quest: `${LEADER}/G1/Q1`, no_goal_reason: null,
      action_class: "internal", done_tier: "verified",
      done_check: "the check run is verified by a stored result",
      owner: `leader:${LEADER}`, created_at: "2026-01-15T05:00:00-08:00",
      last_fired_at: null, last_objective_id: null, version: 1,
      extra: { enabled_at: "2026-01-15T05:00:00-08:00" },
    }, ...(jinRoutine ? [{
      id: "jin-check", leader: JIN, title: "Jin fixture check",
      label: null, schedule: "daily 07:00", timezone: "America/Los_Angeles",
      instructions: "Run the jin fixture check.",
      enabled: true, hosted_scheduler: false,
      goal_id: `${JIN}/G1`, quest: `${JIN}/G1/Q1`, no_goal_reason: null,
      action_class: "internal", done_tier: "verified",
      done_check: "the check run is verified by a stored result",
      owner: `leader:${JIN}`, created_at: "2026-01-15T05:00:00-08:00",
      last_fired_at: null, last_objective_id: null, version: 1,
      extra: { enabled_at: "2026-01-15T05:00:00-08:00" },
    }] : [])],
  };
}

test("live board: tack.board.v1 goals and running work first; filter counts/rail/empty state follow; running turns stuck once", { timeout: 90000 }, async () => {
  assert.equal(typeof createBoardServer, "function", "createBoardServer exported by board-server.mjs");
  const port = await freePort();
  const srv = createBoardServer({
    questUrl: fakeUrl,
    leader: LEADER,
    leaders: [
      { leader: LEADER, token: SECRET },
      { leader: JIN, token: JIN_SECRET },
    ],
    tack: true,
    actionCmd: `bash ${path.join(ROOT, "tests", "fixtures", "action-cmd.sh")}`,
    host: "127.0.0.1", port,
  });
  const sectionOf = (html, slot) => {
    const m = html.match(new RegExp(`<section[^>]*data-route-slot="${slot}"[^>]*>([\\s\\S]*?)</section>`));
    assert.ok(m, `rail/section ${slot} present`);
    return m[1];
  };
  const countOf = (haystack, needle) => haystack.split(needle).length - 1;
  try {
    await new Promise((resolve) => srv.listen(port, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${port}`;

    let put = await httpJson("PUT", `${fakeUrl}/__fake/state`, boardFirstState());
    assert.equal(put.status, 200, put.text);

    // --- All leaders: strip -> goals -> Misc; rail Running/Stuck/Routines.
    let r = await getPage(`${base}/tack?leader=all`);
    console.log(`board-first all: status=${r.status} boardHeader=${r.headers.get("x-tack-board")} runningSeen=${r.text.includes("Running fixture objective")}`);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("x-tack-board"), "tack.board.v1", "board contract header");
    assert.ok(r.text.includes('<meta name="tack-board" content="tack.board.v1">'), "board contract meta");
    assert.ok(r.text.includes('data-tack-board="tack.board.v1"'), "board contract on shell");
    if (boardServer.TACK_BOARD_CONTRACT !== undefined) {
      assert.equal(boardServer.TACK_BOARD_CONTRACT, "tack.board.v1");
    }
    // Order: Needs-you strip before goal cards, Misc below the goals.
    const stripAt = r.text.indexOf("tack-needs-strip");
    const goalsAt = r.text.indexOf("tack-goals");
    const miscLen = r.text.indexOf('data-route-slot="misc"');
    assert.ok(stripAt > -1 && goalsAt > -1 && miscLen > -1, "strip, goals and Misc sections present");
    assert.ok(stripAt < goalsAt, "Needs-you strip sits above the goal cards");
    assert.ok(goalsAt < miscLen, "Misc sits below the goal cards");
    const strip = sectionOf(r.text, "needs-you-strip");
    assert.ok(strip.includes('Needs you <span class="tack-count-badge">1</span>'), "strip count badge follows the all-leaders selection");
    assert.ok(strip.includes("Ask fixture objective") && strip.includes("Mara board ask?"), "strip chip names the ask");
    assert.ok(strip.includes("tack-leader-badge") && strip.includes(">mara<"), "strip chip carries a leader badge");
    assert.ok(strip.includes("tack-need-chip"), "strip renders chips, not bullet links");
    assert.ok(/goal=mara%2FG1/.test(strip) && /quest=mara%3A%3Amara%2FG1%2FQ1/.test(strip), "strip link opens the quest with its parent goal");
    // Goal cards carry quest progress and state pips.
    const maraCard = r.text.match(/<section class="tack-card tack-goal-card" data-leader="mara" data-goal="mara\/G1"[\s\S]*?<\/section>/);
    assert.ok(maraCard, "mara goal card present");
    assert.ok(maraCard[0].includes("1 of 3 done"), "Q1 progress counts done of total objectives");
    assert.ok(maraCard[0].includes("1 of 4 objectives done"), "goal header counts objectives done across its quests");
    assert.ok(maraCard[0].includes("1 waiting on you") && maraCard[0].includes("1 running") && maraCard[0].includes("1 stuck"), "goal header state pills");
    assert.ok(maraCard[0].includes('data-leader-chip="mara"'), "goal card carries a leader chip");
    assert.ok(!maraCard[0].includes("Revision"), "goal card carries no revision badge");
    assert.ok(maraCard[0].includes("Done when Mara running quest is done and verified"), "quest row shows its done-when line");
    assert.ok(maraCard[0].includes("tack-quest-state"), "quest row carries a right-aligned state badge");
    assert.ok(maraCard[0].includes("tack-pip"), "quest state pips present");
    assert.ok(maraCard[0].includes('data-state="running"'), "running pip for the live objective");
    assert.ok(maraCard[0].includes('data-state="needs-you"'), "needs-you pip for the ask");
    assert.ok(/href="\/goal\?[^"]*quest=mara%3A%3Amara%2FG1%2FQ1[^"]*goal=mara%3A%3Amara%2FG1/.test(maraCard[0])
      || /href="\/goal\?[^"]*goal=mara%3A%3Amara%2FG1[^"]*quest=mara%3A%3Amara%2FG1%2FQ1/.test(maraCard[0]),
    "goal-card quest link opens the goal page at that quest (tack.goal.v1)");
    const misc = sectionOf(r.text, "misc");
    assert.ok(misc.includes("Misc fixture objective"), "Misc below goals lists the goal-less objective");
    // Rail: Running, Stuck, upcoming Routines.
    const runningRail = sectionOf(r.text, "running");
    assert.ok(runningRail.includes('Running now <span class="tack-count-badge">1</span>'), "running-now count badge in rail follows selection");
    assert.equal(countOf(runningRail, "Running fixture objective"), 1, "running objective listed once in Running");
    const stuckRail = sectionOf(r.text, "stuck");
    assert.ok(stuckRail.includes('Stuck <span class="tack-count-badge">1</span>'), "stuck count badge in rail");
    assert.equal(countOf(stuckRail, "Stuck fixture objective"), 1, "stuck objective listed once in Stuck");
    assert.ok(!stuckRail.includes("Running fixture objective"), "live objective is not stuck yet");
    const routinesRail = sectionOf(r.text, "routines");
    assert.ok(routinesRail.includes("Morning fixture check"), "upcoming routine in rail");
    assert.ok(routinesRail.includes("daily 06:00"), "routine schedule shown");
    assert.ok(!r.text.includes("<caption>Objectives</caption>"), "no Objectives table under the goals");
    assert.ok(!r.text.includes('data-route-slot="needs-you"'), "no duplicate rail needs-you panel");
    const headerEnd = r.text.indexOf("</header>");
    assert.ok(r.text.indexOf("tack-new-task-btn") > -1 && r.text.indexOf("tack-new-task-btn") < headerEnd, "New task is a header button next to the title");
    assert.ok(r.text.includes("2 goals · 1 running"), "header summary under the title follows the all-leaders selection");
    // New work is goal-first and keeps an explicit Misc choice.
    assert.ok(r.text.includes("tack-new-task-form"), "new-task form present");
    assert.ok(!/<details[^>]*\sopen[\s>]/.test(r.text), "secondary choices (new task, needs-you) stay closed until invoked");
    assert.ok(r.text.includes('value="mara::mara/G1"'), "goal choice offers the scoped goal");
    assert.ok(r.text.includes('value="misc"'), "explicit Misc choice retained");
    assert.ok(/<option[^>]*value="misc"[^>]*>Misc/.test(r.text), "Misc option is labelled Misc");
    // Goal-first on All leaders: the Goal choice renders before any
    // Leader selector (the scoped goal value already identifies
    // its leader, so a leading/disagreeing selector is wrong).
    const formAt = r.text.indexOf("tack-new-task-form");
    const formHtml = r.text.slice(formAt, r.text.indexOf("</form>", formAt));
    assert.ok(formAt > -1 && formHtml.includes('name="goal"'), "new-task form has a goal choice");
    const leaderAfterGoal = formHtml.indexOf('name="leader"') === -1
      || formHtml.indexOf('name="goal"') < formHtml.indexOf('name="leader"');
    assert.ok(leaderAfterGoal, "new-task form starts with the goal choice, not the leader selector");
    console.log("board-first new-task observed: Goal renders before Leader; scoped goal carries its leader");
    // The action proxy carries the goal-first choice to the owner API
    // surface (the fixture action command echoes its envelope).
    const createdGoal = await httpJson("POST", `${base}/actions/create`, {
      leader: LEADER, goal_id: `${LEADER}/G1`, quest: "", place: "goal",
      title: "New fixture task", idempotency_key: "board-first-new-1",
    });
    assert.equal(createdGoal.status, 200, createdGoal.text);
    assert.equal(createdGoal.body.echo.payload.goal_id, `${LEADER}/G1`);
    assert.equal(createdGoal.body.echo.payload.place, "goal");
    const createdMisc = await httpJson("POST", `${base}/actions/create`, {
      leader: LEADER, goal_id: "", quest: "misc", place: "misc",
      title: "New misc fixture task", idempotency_key: "board-first-new-2",
    });
    assert.equal(createdMisc.status, 200, createdMisc.text);
    assert.equal(createdMisc.body.echo.payload.place, "misc", "explicit Misc is retained in the write");
    assert.equal(createdMisc.body.echo.payload.quest, "misc");
    // Client contract: goal-first validation, goal-focused opens,
    // and the Journal understands the goal focus param.
    const js = await getPage(`${base}/assets/tack.js`);
    assert.equal(js.status, 200);
    assert.ok(js.text.includes("tack-new-task-form"), "tack.js handles the new-task form");
    assert.ok(js.text.includes("/actions/create"), "new task posts through the action proxy");
    assert.ok(js.text.includes("Choose a goal"), "new task requires a goal choice first");
    assert.ok(js.text.includes("tack-goal-focused"), "opening a quest focuses its parent goal card");
    const boardJs = await getPage(`${base}/assets/board.js`);
    assert.ok(boardJs.text.includes("get('goal')") || boardJs.text.includes('get("goal")'), "journal reads the goal focus param");
    // Repair: the Journal back-link must preserve the leader in
    // ?goal= (scoped leader::goal), or two leaders sharing a bare
    // goal ID focus the first leader's goal card on return.
    assert.ok(boardJs.text.includes("leader+'::'+q.goal"), "journal back-link scopes ?goal= by leader");
    console.log("board-first journal observed: back-link writes scoped ?goal=<leader>::<goal>");
    const css = await getPage(`${base}/assets/tack.css`);
    assert.ok(css.text.includes(".tack-needs-strip{"), "needs strip styled");
    assert.ok(css.text.includes(".tack-pip"), "state pips styled");
    assert.ok(css.text.includes(".tack-progress"), "quest progress styled");
    assert.ok(css.text.includes(".tack-goal-focused"), "focused goal styled");
    assert.ok(css.text.includes(".tack-count-badge"), "count badges styled");
    assert.ok(css.text.includes(".tack-state-pill"), "goal state pills styled");
    assert.ok(css.text.includes(".tack-leader-chip"), "leader chips styled");
    assert.ok(css.text.includes(".tack-quest-row"), "quest rows styled");
    assert.ok(css.text.includes("@font-face{font-family:Manrope"), "shipped Manrope @font-face styled in");
    console.log("board-first all observed: strip(1) -> goals(progress+pips) -> Misc; rail Running(1) Stuck(1) Routines(1); goal-first create + explicit Misc echo");

    // --- Filter two leaders to one (jin): counts, rail, links and
    // empty states follow the selection; no mara data leaks.
    r = await getPage(`${base}/tack?leader=jin`);
    assert.equal(r.status, 200);
    assert.ok(r.text.includes("Jin planned objective"), "jin objective present when filtered to jin");
    assert.ok(!r.text.includes("Mara board goal") && !r.text.includes("Running fixture objective"), "filtered board never leaks mara data");
    const jinStrip = sectionOf(r.text, "needs-you-strip");
    assert.ok(jinStrip.includes('Needs you <span class="tack-count-badge">0</span>'), "jin strip count badge follows selection");
    assert.ok(jinStrip.includes("Nothing needs you"), "jin strip empty state follows selection");
    assert.ok(sectionOf(r.text, "running").includes('Running now <span class="tack-count-badge">0</span>'), "jin running count badge follows selection");
    assert.ok(sectionOf(r.text, "running").includes("Nothing running"), "jin running empty state");
    assert.ok(sectionOf(r.text, "stuck").includes('Stuck <span class="tack-count-badge">0</span>'), "jin stuck count badge follows selection");
    assert.ok(sectionOf(r.text, "stuck").includes("Nothing is stuck"), "jin stuck empty state");
    assert.ok(sectionOf(r.text, "routines").includes("No upcoming routines"), "jin routines empty state follows selection");
    assert.ok(sectionOf(r.text, "misc").includes("No miscellaneous tasks"), "jin Misc empty state follows selection");
    assert.ok(!sectionOf(r.text, "routines").includes("Morning fixture check"), "mara routine never appears in jin scope");
    assert.ok(r.text.includes('<option value="all">All leaders</option>'), "return to All via the leader picker");
    assert.ok(r.text.includes("1 goal · 0 running"), "header summary follows the jin selection");
    console.log("board-first jin-only observed: strip(0) empty, Running(0)/Stuck(0)/Routines empty, no mara leak");

    // --- Filter to mara: counts follow back up.
    r = await getPage(`${base}/tack?leader=mara`);
    assert.equal(r.status, 200);
    assert.ok(sectionOf(r.text, "needs-you-strip").includes('Needs you <span class="tack-count-badge">1</span>'), "mara strip count badge follows selection");
    assert.ok(sectionOf(r.text, "running").includes('Running now <span class="tack-count-badge">1</span>'), "mara running count badge follows selection");
    assert.ok(!r.text.includes("Jin planned objective"), "mara scope never leaks jin data");
    console.log("board-first mara-only observed: strip(1), Running(1), no jin leak");

    // --- A running objective turning stuck moves once after refresh:
    // same objective, run signal gone (waiting_on run, signal
    // unknown). It leaves Running and appears exactly once in Stuck.
    put = await httpJson("PUT", `${fakeUrl}/__fake/state`, boardFirstState({ maraRunningSignal: "unknown" }));
    assert.equal(put.status, 200, put.text);
    r = await getPage(`${base}/tack?leader=all`);
    assert.equal(r.status, 200);
    const runningAfter = sectionOf(r.text, "running");
    const stuckAfter = sectionOf(r.text, "stuck");
    console.log(`board-first after stuck turn: runningNow=${runningAfter.includes("Running now")} stuckBadge=${stuckAfter.includes('tack-count-badge">2')}`);
    assert.ok(runningAfter.includes('Running now <span class="tack-count-badge">0</span>'), "turned-stuck objective leaves Running now");
    assert.ok(!runningAfter.includes("Running fixture objective"), "not listed in Running any more");
    assert.ok(stuckAfter.includes('Stuck <span class="tack-count-badge">2</span>'), "both stuck objectives counted in Stuck");
    assert.equal(countOf(stuckAfter, "Running fixture objective"), 1, "moved objective appears exactly once in Stuck");
    assert.equal(countOf(stuckAfter, "Stuck fixture objective"), 1, "original stuck objective still listed once");
    console.log("board-first stuck move observed: Running(1)->(0), Stuck(1)->(2), moved objective listed once");

    // --- Unavailable routines degrade explicitly (partial data),
    // never as fabricated upcoming work, and recover on refresh.
    const scripted = await httpJson("POST", `${fakeUrl}/__fake/script`, {
      method: "GET", path: `/v1/leaders/${LEADER}/routines`,
      respond: { status: 503, body: { code: "store_unavailable", message: "down", field: null } },
    });
    assert.equal(scripted.status, 200, scripted.text);
    r = await getPage(`${base}/tack?leader=mara`);
    assert.equal(r.status, 200, "board still renders when routines read fails");
    const routinesDown = sectionOf(r.text, "routines");
    console.log(`board-first routines-down: section=${routinesDown.slice(0, 160)}`);
    assert.ok(routinesDown.includes("Routines unavailable"), "routines failure is explicit, not an empty-state fabrication");
    assert.ok(!routinesDown.includes("Morning fixture check"), "no stale routine shown while unavailable");
    r = await getPage(`${base}/tack?leader=mara`);
    assert.equal(r.status, 200);
    assert.ok(sectionOf(r.text, "routines").includes("Morning fixture check"), "routines recover on refresh");
    console.log("board-first routines-unavailable observed: explicit unavailable with board intact, recovery on next refresh");

    // --- Partial routines: one leader failing must not hide the
    // other leader's successfully read routines. (The fake's
    // script matching is by route template, so the failing
    // leader is mara — fetched first in an All-leaders load —
    // and the healthy reader is jin, with its own routine.)
    put = await httpJson("PUT", `${fakeUrl}/__fake/state`, boardFirstState({ maraRunningSignal: "unknown", jinRoutine: true }));
    assert.equal(put.status, 200, put.text);
    const maraDown = await httpJson("POST", `${fakeUrl}/__fake/script`, {
      method: "GET", path: `/v1/leaders/${LEADER}/routines`,
      respond: { status: 503, body: { code: "store_unavailable", message: "down", field: null } },
    });
    assert.equal(maraDown.status, 200, maraDown.text);
    r = await getPage(`${base}/tack?leader=all`);
    assert.equal(r.status, 200, "board still renders when one leader's routines fail");
    const partialRoutines = sectionOf(r.text, "routines");
    console.log(`board-first routines-partial: section=${partialRoutines.slice(0, 220)}`);
    assert.ok(partialRoutines.includes("Jin fixture check"), "healthy leader's routines stay visible when another leader fails");
    assert.ok(partialRoutines.includes('Routines <span class="tack-count-badge">1</span>'), "routines heading count badge matches the visible successful routines");
    assert.ok(partialRoutines.includes("Routines unavailable"), "the failing leader's routines are explicit partial data, with retry");
    assert.ok(!partialRoutines.includes("Morning fixture check"), "failing leader's routines are not fabricated");
    assert.ok(!partialRoutines.includes("No upcoming routines"), "partial failure is not dressed as a successful empty read");
    console.log("board-first routines-partial observed: jin routine visible + mara unavailable explicit, count Routines (1)");

  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
});

// Repair: a 200 routines response without an array or an items
// array is a malformed read — unavailable with retry on the real
// Board page, never a fabricated "No upcoming routines" success;
// and a routine belonging to another leader returned by the
// mara-scoped endpoint must never render (or count) on the
// mara-only Board. The fake's script validator refuses to queue
// such bodies (it validates against the wire schema), so this
// drives the real board server over loopback against a stub quest
// service that also serves valid board documents. The HTTP
// assertions below run first and deliberately do not depend on
// any helper export: against the pre-fix server they fail on the
// rendered page (malformed read shown as a successful empty
// "No upcoming routines", or the leaked jin routine visible with
// Routines (2)), which is the behaviour this repair changes.
test("live board: malformed routines response is unavailable, valid shapes still read", { timeout: 30000 }, async () => {
  const stubBoard = (leader) => ({
    schema: "quest-board-snapshot/1",
    generated_at: "2026-01-15T12:00:00Z",
    revision: 7,
    title: `${leader} stub board`,
    leader,
    goals: [{
      id: `${leader}/G1`, title: `${leader} stub goal`, state: "active",
      why: "Stub fixture", done_when: "Stub fixture done",
      objectives: [], quests: [], done: [],
    }],
  });
  // Mutable per-leader routines bodies, swapped between phases.
  let maraRoutinesBody = { unexpected: true };
  const port = await freePort();
  const stub = createHttpServer((req, res) => {
    const parts = String(req.url || "").split(/[/?]/).filter(Boolean);
    const leader = parts[2] || "";
    const kind = parts[3] || "";
    res.setHeader("Content-Type", "application/json");
    if (kind === "board" && (leader === "mara" || leader === "jin")) {
      res.end(JSON.stringify(stubBoard(leader)));
    } else if (kind === "routines" && leader === "mara") {
      res.end(JSON.stringify(maraRoutinesBody));
    } else if (kind === "routines" && leader === "jin") {
      res.end(JSON.stringify([{ id: "jin-r", leader: "jin", title: "Jin stub routine", schedule: "daily 07:00" }]));
    } else if (kind === "routines" && leader === "xena") {
      res.end(JSON.stringify({ leader: "xena", revision: 1, items: [{ id: "xena-r", title: "Xena stub routine", schedule: "daily 08:00" }] }));
    } else { res.statusCode = 404; res.end(JSON.stringify({})); }
  });
  const boardPort = await freePort();
  const srv = typeof createBoardServer === "function"
    ? createBoardServer({
      questUrl: `http://127.0.0.1:${port}`,
      leader: "mara",
      leaders: [
        { leader: "mara", token: "stub-token" },
        { leader: "jin", token: "stub-token-jin" },
      ],
      tack: true,
      host: "127.0.0.1", port: boardPort,
    })
    : null;
  try {
    await new Promise((resolve) => stub.listen(port, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${port}`;
    assert.ok(srv, "createBoardServer exported by board-server.mjs");
    await new Promise((resolve) => srv.listen(boardPort, "127.0.0.1", resolve));
    const boardBase = `http://127.0.0.1:${boardPort}`;
    const routinesSection = (html) => {
      const m = html.match(/<section[^>]*data-route-slot="routines"[^>]*>([\s\S]*?)<\/section>/);
      assert.ok(m, `rail section routines present on Board page`);
      return m[1];
    };

    // --- Phase 1 (behavioural): malformed 200 routines body on the
    // real Board page. Pre-fix this rendered Routines (0) with
    // "No upcoming routines" and no error — a fabricated success.
    let r = await getPage(`${boardBase}/tack?leader=mara`);
    console.log(`routines-malformed page: status=${r.status} hasUnavailable=${r.text.includes("Routines unavailable")} hasEmptyState=${r.text.includes("No upcoming routines")}`);
    assert.equal(r.status, 200, "board still renders when routines response is malformed");
    const malformedSection = routinesSection(r.text);
    console.log(`routines-malformed observed section: ${malformedSection.slice(0, 200)}`);
    assert.ok(
      malformedSection.includes("Routines unavailable"),
      "malformed routines response is explicit unavailable on the Board, not a successful empty read (section was: "
        + malformedSection.slice(0, 200) + ")",
    );
    assert.match(malformedSection, /malformed/, "unavailable note names the malformed response");
    assert.ok(!malformedSection.includes("No upcoming routines"), "malformed read is not dressed as a successful empty read");
    assert.ok(malformedSection.includes('Routines <span class="tack-count-badge">0</span>'), "malformed read contributes no routines");

    // --- Phase 2 (behavioural): the mara-scoped endpoint returns a
    // jin routine alongside a mara one. The jin routine must be
    // rejected entirely — no title, no leader, no count.
    maraRoutinesBody = [
      { id: "jin-secret-check", leader: "jin", title: "Jin leaked routine", schedule: "daily 09:00" },
      { id: "mara-check", leader: "mara", title: "Mara own routine", schedule: "daily 06:00" },
    ];
    r = await getPage(`${boardBase}/tack?leader=mara`);
    assert.equal(r.status, 200);
    const scopedSection = routinesSection(r.text);
    console.log(`routines-cross-leader observed section: ${scopedSection.slice(0, 240)}`);
    assert.ok(scopedSection.includes("Mara own routine"), "mara's own routine still renders");
    assert.ok(!scopedSection.includes("Jin leaked routine"), "jin routine returned by mara-scoped endpoint never renders on mara-only Board");
    assert.ok(!scopedSection.includes("jin-secret-check"), "rejected routine id never renders");
    assert.ok(scopedSection.includes('Routines <span class="tack-count-badge">1</span>'), "rejected cross-leader routine does not inflate the routines count");
    assert.ok(!scopedSection.includes("Routines unavailable"), "clean scoped read is not marked unavailable");

    // --- Phase 3: direct helper checks for the valid wire shapes,
    // after the behavioural HTTP proof above.
    const malformed = await boardServer.fetchQuestRoutines(base, { leader: "mara", token: "stub-token" }, 5);
    console.log(`routines-malformed helper observed: items=${JSON.stringify(malformed.items.map((i) => i.id))} error=${malformed.error}`);
    assert.equal(malformed.error, null, "now-valid mara routines body reads cleanly");
    assert.deepEqual(malformed.items.map((i) => i.id), ["mara-check"], "cross-leader jin routine rejected by the scoped read");
    const arrayShape = await boardServer.fetchQuestRoutines(base, { leader: "jin", token: "stub-token" }, 5);
    assert.equal(arrayShape.error, null, "bare-array routines response still reads");
    assert.equal(arrayShape.items.length, 1, "bare-array routine kept");
    assert.equal(arrayShape.items[0].title, "Jin stub routine");
    const itemsShape = await boardServer.fetchQuestRoutines(base, { leader: "xena", token: "stub-token" }, 5);
    assert.equal(itemsShape.error, null, "{items:[...]} routines response still reads");
    assert.equal(itemsShape.items.length, 1, "{items} routine kept");
    assert.equal(itemsShape.items[0].title, "Xena stub routine");
    console.log("routines-shapes observed: malformed -> unavailable on page; cross-leader rejected (Routines (1)); array and {items} -> clean reads");

    // --- Phase 4 (behavioural): the Routines page reader applies
    // the same scope rule as the Board rail — a jin record inside
    // the mara-scoped {items:[...]} response never renders there
    // either, while mara's own routine still does.
    maraRoutinesBody = { items: [
      { id: "jin-secret-check", leader: "jin", title: "Jin leaked routine", schedule: "daily 09:00", enabled: true },
      { id: "mara-check", leader: "mara", title: "Mara own routine", schedule: "daily 06:00", enabled: true },
    ] };
    r = await getPage(`${boardBase}/routines?leader=mara`);
    assert.equal(r.status, 200);
    console.log(`routines-cross-leader-page observed: maraOwn=${r.text.includes("Mara own routine")} jinLeaked=${r.text.includes("Jin leaked routine")}`);
    assert.ok(r.text.includes("Mara own routine"), "mara's own routine still renders on the Routines page");
    assert.ok(!r.text.includes("Jin leaked routine"), "jin routine returned by mara-scoped endpoint never renders on the mara Routines page");
    assert.ok(!r.text.includes("jin-secret-check"), "rejected routine id never renders on the Routines page");

    // --- Phase 5 (envelope scope): the installed routines API
    // returns {leader, items, revision}. If the mara-scoped
    // endpoint answers with a jin envelope whose items omit any
    // per-record leader/owner, the whole response is another
    // leader's scope: neither reader may assign those items to
    // mara (Board count/rail or Routines page). Both degrade to
    // explicit unavailable, then recover on a valid envelope.
    maraRoutinesBody = { leader: "jin", revision: 1, items: [
      { id: "jin-r", title: "Jin envelope routine", schedule: "daily 07:00", enabled: true },
    ] };
    r = await getPage(`${boardBase}/tack?leader=mara`);
    assert.equal(r.status, 200);
    const envelopeSection = routinesSection(r.text);
    console.log(`routines-envelope observed section: ${envelopeSection.slice(0, 240)}`);
    assert.ok(envelopeSection.includes("Routines unavailable"), "jin envelope on mara-scoped read is explicit unavailable on the Board");
    assert.ok(!envelopeSection.includes("Jin envelope routine"), "jin envelope routine never renders as mara's on the Board");
    assert.ok(!envelopeSection.includes("jin-r"), "jin envelope routine id never renders on the Board");
    assert.ok(envelopeSection.includes('Routines <span class="tack-count-badge">0</span>'), "jin envelope routines do not inflate mara's count");
    const envelopeHelper = await boardServer.fetchQuestRoutines(base, { leader: "mara", token: "stub-token" }, 5);
    console.log(`routines-envelope helper observed: items=${JSON.stringify(envelopeHelper.items.map((i) => i.id))} error=${envelopeHelper.error}`);
    assert.ok(envelopeHelper.error, "fetchQuestRoutines surfaces the envelope leader mismatch as an error");
    assert.match(envelopeHelper.error, /leader/, "envelope mismatch error names the leader scope problem");
    assert.deepEqual(envelopeHelper.items, [], "envelope mismatch accepts no items");
    r = await getPage(`${boardBase}/routines?leader=mara`);
    assert.equal(r.status, 200);
    console.log(`routines-envelope-page observed: jinEnvelope=${r.text.includes("Jin envelope routine")} unavailable=${r.text.includes("Unavailable")}`);
    assert.ok(!r.text.includes("Jin envelope routine"), "jin envelope routine never renders on the mara Routines page");
    assert.ok(!r.text.includes("jin-r"), "jin envelope routine id never renders on the Routines page");
    assert.ok(r.text.includes("Unavailable"), "Routines page shows the envelope mismatch as unavailable, not another scope's data");
    // Recovery: a matching envelope reads cleanly again.
    maraRoutinesBody = { leader: "mara", revision: 2, items: [
      { id: "mara-check", title: "Mara own routine", schedule: "daily 06:00", enabled: true },
    ] };
    r = await getPage(`${boardBase}/tack?leader=mara`);
    assert.ok(routinesSection(r.text).includes("Mara own routine"), "matching envelope recovers on the Board after refresh");
    r = await getPage(`${boardBase}/routines?leader=mara`);
    assert.ok(r.text.includes("Mara own routine"), "matching envelope recovers on the Routines page after refresh");
  } finally {
    if (srv) await new Promise((resolve) => srv.close(resolve));
    await new Promise((resolve) => stub.close(resolve));
  }
});



// Repair: new task on a live Board must create through the
// installed owner API without an --action-cmd. The action command
// is optional when the quest service is configured: a board
// started with questUrl and NO actionCmd shows the goal-first
// form and a goal/Misc create lands upstream (read back via the
// owner's objectives list), a refused goal is definitive with
// nothing persisted, an unauthorized leader is refused, and a
// duplicate submission under one idempotency key creates once.
test("live board: new task creates through the owner API without an action command", { timeout: 60000 }, async () => {
  assert.equal(typeof createBoardServer, "function", "createBoardServer exported by board-server.mjs");
  const MARA_RW = { ...TOKEN, scopes: ["read:mara", "write:mara"] };
  const state = { ...boardFirstState(), tokens: [MARA_RW, JIN_TOKEN] };
  const put = await httpJson("PUT", `${fakeUrl}/__fake/state`, state);
  assert.equal(put.status, 200, put.text);
  const port = await freePort();
  const srv = createBoardServer({
    questUrl: fakeUrl,
    leader: LEADER,
    leaders: [
      { leader: LEADER, token: SECRET },
      { leader: JIN, token: JIN_SECRET },
    ],
    tack: true,
    // Deliberately no actionCmd: optional on a live board.
    host: "127.0.0.1", port,
  });
  const base2 = `http://127.0.0.1:${port}`;
  const postCreate = async (body, headers = {}) => {
    const res = await fetch(`${base2}/actions/create`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { /* keep null */ }
    return { status: res.status, body: parsed, text };
  };
  const listUpstream = async () => {
    const r = await httpJson("GET", `${fakeUrl}/v1/leaders/${LEADER}/objectives`, undefined, SECRET);
    assert.equal(r.status, 200, r.text);
    return r.body.items || [];
  };
  try {
    await new Promise((resolve) => srv.listen(port, "127.0.0.1", resolve));
    const page = await getPage(`${base2}/tack?leader=mara`);
    assert.equal(page.status, 200);
    assert.ok(page.text.includes("tack-new-task-form"), "live board without actionCmd shows the new-task form");
    // Goal-first create through the owner API.
    const created = await postCreate({
      leader: LEADER, goal_id: `${LEADER}/G1`, quest: "", place: "goal",
      title: "Live created goal task", idempotency_key: "live-create-goal-1",
    }, { "Idempotency-Key": "live-create-goal-1" });
    console.log(`live-create goal observed: status=${created.status} ok=${created.body?.ok} objective=${created.body?.objective?.id} title=${created.body?.objective?.title}`);
    assert.equal(created.status, 201, created.text);
    assert.equal(created.body.ok, true, created.text);
    assert.equal(created.body.objective.title, "Live created goal task");
    assert.equal(created.body.objective.goal_id, `${LEADER}/G1`, "created objective carries the chosen goal");
    assert.equal(created.body.objective.quest, "misc", "goal-first create without a quest lands under the goal (quest misc)");
    // Duplicate submission under the same key replays, creates once.
    const dupe = await postCreate({
      leader: LEADER, goal_id: `${LEADER}/G1`, quest: "", place: "goal",
      title: "Live created goal task", idempotency_key: "live-create-goal-1",
    }, { "Idempotency-Key": "live-create-goal-1" });
    assert.equal(dupe.body.ok, true, dupe.text);
    assert.equal(dupe.body.objective.id, created.body.objective.id, "duplicate create replays the same objective");
    let upstream = await listUpstream();
    assert.equal(upstream.filter((o) => o.title === "Live created goal task").length, 1, "exactly one created goal task upstream after duplicate submission");
    // Explicit Misc create retains Misc placement.
    const misc = await postCreate({
      leader: LEADER, goal_id: "", quest: "misc", place: "misc",
      title: "Live created misc task", idempotency_key: "live-create-misc-1",
    }, { "Idempotency-Key": "live-create-misc-1" });
    console.log(`live-create misc observed: status=${misc.status} ok=${misc.body?.ok} quest=${misc.body?.objective?.quest} goal=${misc.body?.objective?.goal_id}`);
    assert.equal(misc.status, 201, misc.text);
    assert.equal(misc.body.ok, true, misc.text);
    assert.equal(misc.body.objective.quest, "misc", "explicit Misc placement retained upstream");
    assert.ok(!misc.body.objective.goal_id, "Misc create carries no goal");
    upstream = await listUpstream();
    assert.equal(upstream.filter((o) => o.title === "Live created misc task").length, 1, "misc task read back upstream");
    // Refused upstream: definitive refusal, nothing persisted,
    // then a valid create still works (recovery without replaying
    // writes). The fake's create handler is intentionally
    // permissive, so script the owner's 422 refusal on this route
    // (consumed once) — the board must map it definitive with the
    // service's code/field, exactly like a serve-mode refusal.
    const scripted = await httpJson("POST", `${fakeUrl}/__fake/script`, {
      method: "POST", path: `/v1/leaders/${LEADER}/objectives`,
      respond: { status: 422, body: { code: "invalid_quest", message: "quest does not name a quest of this leader", field: "quest" } },
    });
    assert.equal(scripted.status, 200, scripted.text);
    const refused = await postCreate({
      leader: LEADER, goal_id: `${LEADER}/G1`, quest: `${LEADER}/G1/Q404`, place: "goal",
      title: "Doomed live task", idempotency_key: "live-create-doomed-1",
    }, { "Idempotency-Key": "live-create-doomed-1" });
    console.log(`live-create refused observed: status=${refused.status} definitive=${refused.body?.definitive} code=${refused.body?.code} error=${refused.body?.error}`);
    assert.equal(refused.body.ok, false, refused.text);
    assert.equal(refused.body.definitive, true, "upstream refusal is definitive: explicit retry is safe");
    assert.equal(refused.body.code, "invalid_quest", "upstream refusal code is preserved");
    upstream = await listUpstream();
    assert.ok(!upstream.some((o) => o.title === "Doomed live task"), "refused create persisted nothing");
    const foreign = await postCreate({
      leader: "nobody", goal_id: "", quest: "misc", place: "misc",
      title: "Foreign live task", idempotency_key: "live-create-foreign-1",
    }, { "Idempotency-Key": "live-create-foreign-1" });
    assert.equal(foreign.body.ok, false, foreign.text);
    assert.equal(foreign.body.definitive, true, "unauthorized leader is definitively refused");
    upstream = await listUpstream();
    assert.ok(!upstream.some((o) => o.title === "Foreign live task"), "foreign create stored nothing in mara scope");
    // Board placement after refresh (not only persistence): the
    // fake serves a stored board snapshot, so refresh it with the
    // snapshot the record builder produces for the created records
    // (goal task nested under its goal_id, misc task unlinked) and
    // reload the Board. The goal-first task must render under its
    // chosen goal's card, never in Misc; explicit Misc stays Misc.
    const refreshedState = structuredClone(state);
    refreshedState.boards[LEADER].goals[0].objectives.push(created.body.objective);
    refreshedState.boards[LEADER].goals.find((g) => g.id === "none").objectives.push(misc.body.objective);
    refreshedState.objectives = [created.body.objective, misc.body.objective];
    const reput = await httpJson("PUT", `${fakeUrl}/__fake/state`, refreshedState);
    assert.equal(reput.status, 200, reput.text);
    const refreshed = await getPage(`${base2}/tack?leader=${LEADER}`);
    assert.equal(refreshed.status, 200, refreshed.text.slice(0, 200));
    const goalStart = refreshed.text.indexOf(`data-goal="${LEADER}/G1"`);
    const miscStart = refreshed.text.indexOf('class="tack-card tack-misc"');
    assert.ok(goalStart > -1 && miscStart > goalStart, "goal card precedes the Misc section on the refreshed Board");
    const goalSection = refreshed.text.slice(goalStart, miscStart);
    const miscSection = refreshed.text.slice(miscStart, refreshed.text.indexOf("</section>", miscStart));
    console.log(`live-create placement observed: goalTaskInGoal=${goalSection.includes("Live created goal task")} goalTaskInMisc=${miscSection.includes("Live created goal task")} miscTaskInMisc=${miscSection.includes("Live created misc task")}`);
    assert.ok(goalSection.includes("Live created goal task"), "task created for a goal renders under that goal after refresh");
    assert.ok(!miscSection.includes("Live created goal task"), "task created for a goal does not render in Misc after refresh");
    assert.ok(miscSection.includes("Live created misc task"), "explicit Misc task retains Misc placement after refresh");
    console.log("live-create observed: goal+Misc created upstream without actionCmd, duplicate replays once, refusal definitive with no persistence");
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
});


// NOT-1787: tack.routine.v1 — preview and manage installed routines
// through the live Node board. Preview writes nothing (no routines
// write reaches the quest service). One routine of each trigger
// kind (schedule, event, by hand) saves through the board's
// server-side scoped grant and reads back after reload with its
// next firing; pause/resume toggle the scheduled one; a duplicate
// manual fire under one idempotency key yields exactly one firing;
// a failed save answers definitive and (in the browser segment)
// retains the draft for editing instead of losing it.
test("live board: tack.routine.v1 preview writes nothing, one of each trigger saves, pause and single manual firing", { timeout: 120000 }, async (t) => {
  assert.equal(typeof createBoardServer, "function", "createBoardServer exported by board-server.mjs");
  const MARA_RW = { ...TOKEN, scopes: ["read:mara", "write:mara", "routine:mara"] };
  const JIN_RW = { ...JIN_TOKEN, scopes: ["read:jin", "write:jin", "routine:jin"] };
  let put = await httpJson("PUT", `${fakeUrl}/__fake/state`, { tokens: [MARA_RW, JIN_RW] });
  assert.equal(put.status, 200, put.text);

  const port = await freePort();
  const srv = createBoardServer({
    questUrl: fakeUrl,
    leader: LEADER,
    leaders: [
      { leader: LEADER, token: SECRET },
      { leader: JIN, token: JIN_SECRET },
    ],
    tack: true,
    actionCmd: `bash ${path.join(ROOT, "tests", "fixtures", "action-cmd.sh")}`,
    host: "127.0.0.1", port,
  });
  const postBoard = async (path2, body, headers = {}) => {
    const res = await fetch(`${base}${path2}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { /* keep null */ }
    return { status: res.status, headers: res.headers, body: parsed, text };
  };
  const listUpstream = async (leader, secret) => {
    const r = await httpJson("GET", `${fakeUrl}/v1/leaders/${leader}/routines`, undefined, secret);
    assert.equal(r.status, 200, r.text);
    return r.body.items;
  };
  const base = `http://127.0.0.1:${port}`;
  try {
    await new Promise((resolve) => srv.listen(port, "127.0.0.1", resolve));

    // --- Page shape: contract, columns, groups, filters, closed
    // secondary choices, Dealer first among opt-in procedures.
    let r = await getPage(`${base}/routines?leader=mara`);
    console.log(`routines page: status=${r.status} routineHeader=${r.headers.get("x-tack-routine")}`);
    // Behaviour first: the Routines surface itself (the red-first
    // failure on a pre-fix tree is the 404 here).
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("x-tack-routine"), "tack.routine.v1");
    assert.equal(r.headers.get("x-tack-contract"), "tack.shell.v1");
    assert.ok(r.text.includes('<meta name="tack-routine" content="tack.routine.v1">'), "routine contract meta");
    assert.ok(r.text.includes('data-route="routines"'), "routines route landmark");
    for (const col of ["Routine", "Trigger", "Last result", "Files under", "On"]) {
      assert.ok(r.text.includes(`<th scope="col">${col}</th>`), `column ${col} present`);
      assert.ok(r.text.includes(`data-label="${col}"`), `stacked label ${col}`);
    }
    // One grouped section per trigger kind, in flow order.
    const gSched = r.text.indexOf('data-trigger-group="schedule"');
    const gEvent = r.text.indexOf('data-trigger-group="event"');
    const gManual = r.text.indexOf('data-trigger-group="manual"');
    assert.ok(gSched >= 0 && gEvent > gSched && gManual > gEvent, "groups ordered schedule, event, by hand");
    // Trigger filters preserve the leader scope.
    assert.ok(/href="\/routines\?leader=mara(&amp;|&)trigger=all"/.test(r.text), "All filter preserves leader");
    assert.ok(/href="\/routines\?leader=mara(&amp;|&)trigger=schedule"/.test(r.text), "Scheduled filter preserves leader");
    assert.ok(/href="\/routines\?leader=mara(&amp;|&)trigger=event"/.test(r.text), "Events filter preserves leader");
    assert.ok(/href="\/routines\?leader=mara(&amp;|&)trigger=manual"/.test(r.text), "By hand filter preserves leader");
    // Secondary choices (composer, procedures) closed until invoked.
    assert.ok(!/<details[^>]*\sopen[\s>]/.test(r.text), "no details starts open");
    assert.ok(r.text.includes('id="tack-routine-composer"'), "composer present but closed");
    assert.ok(r.text.includes('id="tack-routine-procedures"'), "procedures present but closed");
    // Dealer first among procedures, opt-in only.
    const dealerAt = r.text.indexOf('data-procedure="dealer"');
    const otherAt = Math.min(
      ...["data-procedure=\"morning-check\"", "data-procedure=\"daily-check\""]
        .map((s) => { const i = r.text.indexOf(s); return i < 0 ? Infinity : i; }),
    );
    assert.ok(dealerAt >= 0, "Dealer procedure listed");
    assert.ok(dealerAt < otherAt, "Dealer is first among procedures");
    assert.ok(r.text.slice(dealerAt, dealerAt + 600).includes("Optional"), "Dealer marked opt-in/optional");
    // Board nav gains Routines and returns with scope preserved.
    assert.ok(/href="\/routines\?[^"]*leader=mara/.test(r.text), "Routines nav link preserves scope");
    assert.ok(/href="\/tack\?[^"]*leader=mara/.test(r.text), "Board return link preserves scope");
    // Without --tack the surface stays unavailable (plain server).
    const plainRoutines = await getPage(`${pageUrl}/routines`);
    assert.equal(plainRoutines.status, 404, "without --tack /routines is unavailable");

    // --- Preview writes nothing (all three kinds + a refusal).
    const drafts = {
      schedule: {
        leader: LEADER, title: "Morning check", id: "morning-check",
        trigger_kind: "schedule", frequency: "daily", time: "06:00",
        weekday: "mon", cron: "0 6 * * 1,4", timezone: "America/Los_Angeles",
        event_description: "",
        instructions: "Run the morning check. Report what changed.",
        files_under: "misc", enabled: true,
      },
      event: {
        leader: LEADER, title: "Dealer queue watch", id: "dealer-queue-watch",
        trigger_kind: "event", frequency: "daily", time: "06:00",
        weekday: "mon", cron: "0 6 * * 1,4", timezone: "America/Los_Angeles",
        event_description: "a Dealer pass lands",
        instructions: "Work the Dealer queue in order. Record the result on its objective.",
        files_under: "misc", enabled: true,
      },
      manual: {
        leader: LEADER, title: "Tidy-up run", id: "tidy-up-run",
        trigger_kind: "manual", frequency: "daily", time: "06:00",
        weekday: "mon", cron: "0 6 * * 1,4", timezone: "America/Los_Angeles",
        event_description: "",
        instructions: "Tidy the fixture workspace. Summarise what moved.",
        files_under: "misc", enabled: true,
      },
    };
    const beforeIds = (await listUpstream(LEADER, SECRET)).map((x) => x.id);
    assert.deepEqual(beforeIds, [], "no routines seeded upstream");
    for (const [kind, draft] of Object.entries(drafts)) {
      const preview = await postBoard("/routines/preview", draft);
      console.log(`preview ${kind}: status=${preview.status} first=${preview.body?.preview?.firstFiring?.label}`);
      assert.equal(preview.status, 200, preview.text);
      assert.equal(preview.body.ok, true);
      assert.equal(preview.body.preview.triggerKind, kind);
      assert.ok(preview.body.preview.steps.length >= 2, `${kind}: steps split from the described work`);
      assert.ok(preview.body.preview.firstFiring.label, `${kind}: first firing labelled`);
    }
    const schedPreview = (await postBoard("/routines/preview", drafts.schedule)).body.preview;
    assert.equal(schedPreview.firstFiring.kind, "scheduled");
    const dueMs = Date.parse(schedPreview.firstFiring.at);
    assert.ok(dueMs > Date.now() - 60000 && dueMs <= Date.now() + 8 * 86400000, `scheduled first firing is the next occurrence (${schedPreview.firstFiring.at})`);
    const wall = new Intl.DateTimeFormat("en-GB", { timeZone: "America/Los_Angeles", hour: "2-digit", minute: "2-digit", hour12: false })
      .format(new Date(dueMs));
    assert.equal(wall, "06:00", "first firing lands at the described local time");
    // Off state: a scheduled routine saved off is skipped as paused
    // by the local tick (routines.mjs), so its preview must not
    // promise a dated automatic firing — it says none occurs until
    // resumed and carries no firing instant.
    const offPreviewRes = await postBoard("/routines/preview", { ...drafts.schedule, enabled: false });
    console.log(`preview schedule-off: status=${offPreviewRes.status} first=${offPreviewRes.body?.preview?.firstFiring?.label} at=${offPreviewRes.body?.preview?.firstFiring?.at}`);
    assert.equal(offPreviewRes.status, 200, offPreviewRes.text);
    assert.equal(offPreviewRes.body.ok, true);
    const offPreview = offPreviewRes.body.preview;
    assert.equal(offPreview.enabled, false, "off draft previews as disabled");
    assert.equal(offPreview.on, false, "off draft previews as off");
    assert.equal(offPreview.firstFiring.kind, "paused", "off scheduled preview is paused, not scheduled");
    assert.equal(offPreview.firstFiring.at, null, "off scheduled preview promises no firing instant");
    assert.match(offPreview.firstFiring.label, /No automatic firing until resumed/, "off preview says no automatic firing occurs until resumed");
    assert.doesNotMatch(offPreview.firstFiring.label, /First firing (Mon|Tue|Wed|Thu|Fri|Sat|Sun)/, "off preview names no dated first firing");
    const badPreview = await postBoard("/routines/preview", { ...drafts.schedule, time: "24:00", instructions: " " });
    assert.equal(badPreview.status, 422, badPreview.text);
    assert.equal(badPreview.body.ok, false);
    assert.equal(badPreview.body.definitive, true, "preview refusal is definitive and editable");
    assert.ok(badPreview.body.errors.some((e) => e.field === "schedule"), "bad time refuses on the schedule field");
    assert.ok(badPreview.body.errors.some((e) => e.field === "instructions"), "blank work refuses on instructions");
    assert.deepEqual((await listUpstream(LEADER, SECRET)).map((x) => x.id), beforeIds, "preview persisted nothing upstream");
    const recorded = await httpJson("GET", `${fakeUrl}/__fake/requests`);
    const routinePosts = recorded.body.requests.filter((x) => x.method === "POST" && x.path.includes("/routines"));
    assert.deepEqual(routinePosts, [], "no routines write reached the quest service during preview");

    // --- Save one of each trigger through the board (server-side
    // scoped grant; the token never reaches the page).
    const saved = {};
    for (const [kind, draft] of Object.entries(drafts)) {
      const created = await postBoard("/routines", draft, { "Idempotency-Key": `routines-save-${kind}-1` });
      console.log(`save ${kind}: status=${created.status} id=${created.body?.routine?.id} trigger=${created.body?.routine?.extra?.tack_trigger}`);
      assert.equal(created.status, 201, created.text);
      assert.equal(created.body.ok, true);
      assert.equal(created.body.routine.id, draft.id);
      assert.equal(created.body.routine.leader, LEADER);
      saved[kind] = created.body.routine;
    }
    assert.equal(saved.schedule.schedule, "daily 06:00");
    assert.equal(saved.schedule.enabled, true);
    assert.equal(saved.event.extra.tack_trigger, "event");
    assert.equal(saved.event.extra.event_description, "a Dealer pass lands");
    assert.equal(saved.event.enabled, false, "event routines are not locally scheduled on");
    assert.equal(saved.manual.extra.tack_trigger, "manual");
    assert.equal(saved.manual.enabled, false, "by-hand routines are not locally scheduled on");
    assert.ok(!JSON.stringify(saved).includes(SECRET), "no grant token in board responses");

    // Duplicate submission of the same save replays, never doubles.
    const dupSave = await postBoard("/routines", drafts.schedule, { "Idempotency-Key": "routines-save-schedule-1" });
    assert.equal(dupSave.body.ok, true, dupSave.text);
    assert.equal((await listUpstream(LEADER, SECRET)).length, 3, "duplicate save under one key created exactly one routine");

    // --- Reload: grouped rows read back with next firing verified.
    r = await getPage(`${base}/routines?leader=mara`);
    assert.equal(r.status, 200);
    assert.ok(r.text.includes("Morning check") && r.text.includes("Dealer queue watch") && r.text.includes("Tidy-up run"), "all three triggers read back after reload");
    assert.ok(r.text.includes("daily 06:00") || /every day/i.test(r.text), "scheduled trigger describes its cadence");
    assert.ok(/Next:/.test(r.text), "scheduled row shows its next firing after reload");
    assert.ok(r.text.includes("a Dealer pass lands"), "event row shows its event");
    assert.ok(r.text.includes("Never fired"), "last result explicit before any firing");
    const schedAt = r.text.indexOf("Morning check");
    const eventAt = r.text.indexOf("Dealer queue watch");
    const manualAt = r.text.indexOf("Tidy-up run");
    assert.ok(schedAt < eventAt && eventAt < manualAt, "reloaded rows stay grouped schedule, event, by hand");
    assert.ok(/data-routine-id="morning-check"[^>]*data-version="\d+"/.test(r.text), "row actions carry the routine version for audited writes");

    // Trigger filter keeps only its group (and its context).
    r = await getPage(`${base}/routines?leader=mara&trigger=event`);
    assert.equal(r.status, 200);
    assert.ok(r.text.includes("Dealer queue watch"), "event filter keeps event rows");
    assert.ok(!r.text.includes('data-routine-id="morning-check"'), "event filter hides scheduled rows");
    assert.ok(/href="\/routines\?leader=mara(&amp;|&)trigger=event"/.test(r.text), "active filter link preserves context");

    // --- Pause + resume the scheduled routine (audited, versioned).
    const pause = await postBoard("/routines/morning-check/pause", { leader: LEADER, version: saved.schedule.version });
    console.log(`pause: status=${pause.status} enabled=${pause.body?.routine?.enabled}`);
    assert.equal(pause.status, 200, pause.text);
    assert.equal(pause.body.routine.enabled, false);
    r = await getPage(`${base}/routines?leader=mara`);
    assert.ok(r.text.includes("Paused"), "paused state reads back on reload");
    const resume = await postBoard("/routines/morning-check/resume", { leader: LEADER, version: pause.body.routine.version });
    assert.equal(resume.status, 200, resume.text);
    assert.equal(resume.body.routine.enabled, true);
    r = await getPage(`${base}/routines?leader=mara`);
    assert.ok(/Next:/.test(r.text), "resumed routine shows its next firing again");

    // --- Manual fire: duplicate submission yields one firing.
    const fire1 = await postBoard("/routines/tidy-up-run/fire", { leader: LEADER }, { "Idempotency-Key": "routines-fire-manual-1" });
    console.log(`fire #1: status=${fire1.status} objective=${fire1.body?.objective?.id}`);
    assert.equal(fire1.status, 201, fire1.text);
    assert.equal(fire1.body.ok, true);
    const fire2 = await postBoard("/routines/tidy-up-run/fire", { leader: LEADER }, { "Idempotency-Key": "routines-fire-manual-1" });
    assert.equal(fire2.body.ok, true, fire2.text);
    assert.equal(fire2.body.objective.id, fire1.body.objective.id, "duplicate fire replays the same firing");
    const objectives = await httpJson("GET", `${fakeUrl}/v1/leaders/${LEADER}/objectives`, undefined, SECRET);
    assert.equal(objectives.status, 200, objectives.text);
    const fired = (objectives.body.items || []).filter((o) => o.routine_id === "tidy-up-run");
    assert.equal(fired.length, 1, "exactly one firing objective exists after duplicate submission");
    r = await getPage(`${base}/routines?leader=mara`);
    assert.ok(r.text.includes("tidy-up-run-manual"), "last result names the firing objective after reload");

    // --- Failed save: definitive refusal upstream, nothing stored.
    const failed = await postBoard("/routines", {
      ...drafts.schedule, id: "doomed-check", goal_id: `${LEADER}/G404`, quest: "misc",
    }, { "Idempotency-Key": "routines-save-doomed-1" });
    console.log(`failed save: status=${failed.status} definitive=${failed.body?.definitive} code=${failed.body?.code}`);
    assert.equal(failed.body.ok, false);
    assert.equal(failed.body.definitive, true, "upstream refusal is definitive: safe explicit retry, draft retained");
    assert.ok(!(await listUpstream(LEADER, SECRET)).some((x) => x.id === "doomed-check"), "refused save persisted nothing");
    // An unconfigured leader is refused without any upstream call
    // or another scope's token.
    const foreign = await postBoard("/routines", { ...drafts.manual, leader: "nobody", id: "foreign-check" }, { "Idempotency-Key": "routines-save-foreign-1" });
    assert.equal(foreign.body.ok, false);
    assert.equal(foreign.body.definitive, true);
    assert.ok(!(await listUpstream(LEADER, SECRET)).some((x) => x.id === "foreign-check"), "foreign leader save stored nothing in mara scope");

    // --- Partial data: jin's grant is revoked upstream (expired).
    // State reload wipes routines, so recreate mara's scheduled
    // one through the board first; the All view then shows mara
    // readable beside an explicit unavailable jin section with
    // no mara data in it, and restoring the grant recovers.
    put = await httpJson("PUT", `${fakeUrl}/__fake/state`, { tokens: [MARA_RW, { ...JIN_RW, revoked: true }] });
    assert.equal(put.status, 200, put.text);
    const recreated = await postBoard("/routines", drafts.schedule, { "Idempotency-Key": "routines-save-schedule-partial-1" });
    assert.equal(recreated.status, 201, recreated.text);
    r = await getPage(`${base}/routines?leader=all`);
    console.log(`routines partial: status=${r.status} unavailable=${/data-unavailable="true"/.test(r.text)}`);
    assert.equal(r.status, 200, "one leader down degrades to a section, not a whole-page failure");
    assert.ok(r.text.includes("Partial data:"), "partial data stated explicitly");
    assert.ok(/data-leader="jin"[^>]*data-unavailable="true"/.test(r.text), "jin section marked unavailable");
    assert.ok(r.text.includes("Morning check"), "healthy leader's routines still readable");
    put = await httpJson("PUT", `${fakeUrl}/__fake/state`, { tokens: [MARA_RW, JIN_RW] });
    assert.equal(put.status, 200, put.text);
    r = await getPage(`${base}/routines?leader=all`);
    assert.equal(r.status, 200);
    assert.ok(!/data-unavailable="true"/.test(r.text), "restored grant recovers on refresh");
    // Recreate for the browser segment's starting point.
    const restored = await postBoard("/routines", drafts.schedule, { "Idempotency-Key": "routines-save-schedule-restored-1" });
    assert.equal(restored.status, 201, restored.text);
    // Unconfigured leader: unavailable, never another scope's rows.
    r = await getPage(`${base}/routines?leader=nobody`);
    assert.equal(r.status, 200);
    assert.ok(/data-leader="nobody"[^>]*data-unavailable="true"/.test(r.text), "unconfigured leader is unavailable");
    assert.ok(!r.text.includes('data-routine-id="morning-check"'), "unavailable scope leaks no other leader's routines");

    // Client contract: preview/save/fire wiring, draft retention on
    // definitive refusal, no blind replay after an ambiguous one.
    const js = await getPage(`${base}/assets/tack.js`);
    assert.equal(js.status, 200);
    assert.ok(js.text.includes("/routines/preview"), "composer previews server-side");
    assert.ok(js.text.includes("tack-routine-save"), "composer save control wired");
    assert.ok(js.text.includes("definitive"), "definitive verdict drives retry handling");
    assert.ok(js.text.includes("tack-routine-action"), "row actions wired");
    console.log("routines client: preview/save/action wiring present; draft kept on definitive refusal");

    // --- Browser segment: preview writes nothing in the real UI,
    // a refused save retains the typed draft, and the corrected
    // save lands. Skips only when no browser binary exists.
    const browser = findBrowserBinary();
    if (!browser) {
      t.skip("no Chrome/Chromium binary available; CI owns browser proof");
    } else {
      const { chrome, target } = await launchBrowser(browser, "tack-routines-browser-");
      let cdp;
      try {
        const ws = new WebSocket(target.webSocketDebuggerUrl);
        await new Promise((resolve, reject) => {
          ws.addEventListener("open", resolve, { once: true });
          ws.addEventListener("error", reject, { once: true });
        });
        cdp = new Cdp(ws);
        await cdp.send("Page.enable");
        await cdp.send("Runtime.enable");
        await cdp.send("Emulation.setDeviceMetricsOverride", {
          width: 1440, height: 900, deviceScaleFactor: 1, mobile: false,
        });
        const evaluate = async (expression) => {
          const out = await cdp.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
          if (out.exceptionDetails) throw new Error(out.exceptionDetails.exception?.description || "evaluate failed");
          return out.result.value;
        };
        const waitFor2 = async (expression, label, timeoutMs = 10000) => {
          const end = Date.now() + timeoutMs;
          let last;
          while (Date.now() < end) {
            last = await evaluate(expression);
            if (last) return last;
            await new Promise((res2) => setTimeout(res2, 150));
          }
          throw new Error(`timed out waiting for ${label}; last=${JSON.stringify(last)}`);
        };
        await cdp.send("Page.navigate", { url: `${base}/routines?leader=mara` });
        await waitFor2(`!!document.getElementById('tack-routine-composer')`, "routines composer present");
        // The composer markup is server-rendered; wait for the
        // client script too, or the Preview click below can race
        // ahead of the listener registration.
        await waitFor2(`document.readyState === 'complete' && !!document.getElementById('tack-routine-preview-btn')`, "routines client script loaded");
        const countBefore = (await listUpstream(LEADER, SECRET)).length;
        // Open the composer (secondary choice invoked), describe a
        // routine, and preview it.
        await evaluate(`document.querySelector('#tack-routine-composer summary').click()`);
        await evaluate(`(() => {
          const f = document.getElementById('tack-routine-form');
          const set = (name, v) => { const el = f.querySelector('[name="' + name + '"]'); el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); };
          set('title', 'Browser check');
          set('instructions', 'Check the browser routine. Report the result.');
          set('time', '06:00');
          f.querySelector('[name="trigger_kind"][value="schedule"]').checked = true;
          f.querySelector('[name="trigger_kind"][value="schedule"]').dispatchEvent(new Event('change', { bubbles: true }));
          document.getElementById('tack-routine-preview-btn').click();
        })()`);
        await waitFor2(`document.getElementById('tack-routine-preview').textContent.includes('First firing')`, "preview panel shows first firing");
        console.log("routines browser: preview rendered from the real UI");
        assert.equal((await listUpstream(LEADER, SECRET)).length, countBefore, "browser preview wrote nothing upstream");
        // Off state in the real UI: unchecking "On when saved" and
        // re-previewing must show no automatic firing (and no dated
        // first firing), then re-checking restores the dated preview.
        await evaluate(`(() => {
          const el = document.querySelector('#tack-routine-form [name="enabled"]');
          el.checked = false;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          document.getElementById('tack-routine-preview-btn').click();
        })()`);
        await waitFor2(`document.getElementById('tack-routine-preview').textContent.includes('No automatic firing until resumed')`, "off preview panel shows no automatic firing");
        const offPanelText = await evaluate(`document.getElementById('tack-routine-preview').textContent`);
        console.log(`routines browser off preview: ${offPanelText.replace(/\s+/g, " ").trim()}`);
        assert.doesNotMatch(offPanelText, /First firing (Mon|Tue|Wed|Thu|Fri|Sat|Sun)/, "off browser preview names no dated first firing");
        assert.equal((await listUpstream(LEADER, SECRET)).length, countBefore, "off browser preview wrote nothing upstream");
        await evaluate(`(() => {
          const el = document.querySelector('#tack-routine-form [name="enabled"]');
          el.checked = true;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          document.getElementById('tack-routine-preview-btn').click();
        })()`);
        await waitFor2(`document.getElementById('tack-routine-preview').textContent.includes('First firing') && !document.getElementById('tack-routine-save').disabled`, "re-enabled preview shows first firing again");
        // Force a definitive refusal: the id slugs from the title
        // and collides with nothing yet — use a duplicate by first
        // saving via HTTP under the same id, then saving in the UI.
        await postBoard("/routines", { ...drafts.schedule, id: "browser-check", title: "Browser check" }, { "Idempotency-Key": "routines-save-browser-pre-1" });
        await evaluate(`document.getElementById('tack-routine-save').click()`);
        await waitFor2(`document.getElementById('tack-routine-status').textContent.includes('not saved')`, "definitive refusal shown in the UI");
        const retained = await evaluate(`(() => {
          const f = document.getElementById('tack-routine-form');
          return {
            title: f.querySelector('[name="title"]').value,
            instructions: f.querySelector('[name="instructions"]').value,
            open: document.getElementById('tack-routine-composer').open,
          };
        })()`);
        console.log(`routines browser after refused save: ${JSON.stringify(retained)}`);
        assert.equal(retained.title, "Browser check", "failed save retains the draft title");
        assert.ok(retained.instructions.includes("browser routine"), "failed save retains the draft instructions");
        assert.equal(retained.open, true, "composer stays open after a refused save");
        // Correct the draft (new title re-slugs the id) and save.
        await evaluate(`(() => {
          const el = document.querySelector('#tack-routine-form [name="title"]');
          el.value = 'Browser check saved';
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          document.getElementById('tack-routine-preview-btn').click();
        })()`);
        await waitFor2(`document.getElementById('tack-routine-preview').textContent.includes('First firing') && !document.getElementById('tack-routine-save').disabled`, "re-preview enables save");
        await evaluate(`document.getElementById('tack-routine-save').click()`);
        await waitFor2(`document.body.innerText.includes('Browser check saved')`, "saved routine reads back after reload");
        assert.ok((await listUpstream(LEADER, SECRET)).some((x) => x.id === "browser-check-saved"), "corrected draft saved upstream");
        console.log("routines browser: refused save retained draft; corrected save landed and read back");
        // Mobile width: no horizontal scrolling on the routines page.
        await cdp.send("Emulation.setDeviceMetricsOverride", {
          width: 390, height: 844, deviceScaleFactor: 1, mobile: true,
        });
        await new Promise((res2) => setTimeout(res2, 400));
        const overflow = await evaluate(`({
          innerWidth, doc: document.documentElement.scrollWidth, body: document.body.scrollWidth,
        })`);
        assert.ok(overflow.doc <= overflow.innerWidth && overflow.body <= overflow.innerWidth,
          `mobile routines page has no horizontal scroll (${JSON.stringify(overflow)})`);
        console.log(`routines browser mobile overflow check: ${JSON.stringify(overflow)}`);
      } finally {
        try { if (cdp) cdp.ws.close(); } catch { /* already gone */ }
        chrome.kill("SIGTERM");
      }
    }
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
});

// NOT-1784: tack.goal.v1 — open a goal with its focused quest and
// objective checks. The goal page reads one scoped grant server-side:
// crumbs + Owner/Why/Limits/Progress summary, ordered quests with
// Done-when lines, and Objective/Check/State/Runs rows (check-by date
// and run chips from the objective's live signals). Opening the second
// quest directly focuses only that quest section; a New objective in
// that quest posts through the scoped Quest write (/actions/create)
// and reads back after reload; a leader with no grant on this board
// gets an explicit unavailable page with no form and no data, and its
// create is refused definitively without persisting anything.
function goalFirstState() {
  const state = boardFirstState();
  const mara = state.boards[LEADER];
  const goal = mara.goals[0];
  goal.priority = 2;
  goal.done_when = "Mara board goal is done and verified";
  const q2Objective = goal.objectives.find((o) => o.id === `${LEADER}/O4`);
  assert.ok(q2Objective, "fixture second-quest objective present");
  q2Objective.check_by = "2026-02-11";
  mara.diagnostics = [{ code: "objective_events_unreadable", objective_id: `${LEADER}/O9` }];
  return state;
}

test("live board: tack.goal.v1 open second quest directly, add objective there, check-by and run chips, refuse without write scope", { timeout: 90000 }, async () => {
  assert.equal(typeof createBoardServer, "function", "createBoardServer exported by board-server.mjs");
  const MARA_RW = { ...TOKEN, scopes: ["read:mara", "write:mara"] };
  const state = { ...goalFirstState(), tokens: [MARA_RW, JIN_TOKEN] };
  const put = await httpJson("PUT", `${fakeUrl}/__fake/state`, state);
  assert.equal(put.status, 200, put.text);
  const port = await freePort();
  const srv = createBoardServer({
    questUrl: fakeUrl,
    leader: LEADER,
    leaders: [
      { leader: LEADER, token: SECRET },
      { leader: JIN, token: JIN_SECRET },
    ],
    tack: true,
    // Deliberately no actionCmd: New objective goes through the
    // installed owner API like the Board's goal-first create.
    host: "127.0.0.1", port,
  });
  const base = `http://127.0.0.1:${port}`;
  const countOf = (haystack, needle) => haystack.split(needle).length - 1;
  const questSection = (html, questId) => {
    const m = html.match(new RegExp(`<section[^>]*data-quest-key="${questId.replace(/\//g, "\\/")}"[^>]*>[\\s\\S]*?<\\/section>`));
    assert.ok(m, `quest section ${questId} present`);
    return m[0];
  };
  // NOT-1875: the goal page is not a top-level nav destination, so
  // no Tack nav item may carry aria-current="page" on any /goal mode
  // (goal, chooser, unavailable, not-found) — in particular Journal
  // must never read as the current page to assistive technology.
  const tackNav = (html) => {
    const m = html.match(/<nav class="tack-nav"[\s\S]*?<\/nav>/);
    assert.ok(m, "Tack nav present");
    return m[0];
  };
  const assertNoCurrentNavItem = (html, label) => {
    const nav = tackNav(html);
    assert.equal(countOf(nav, 'aria-current="page"'), 0, `${label} marks no nav item as current`);
    assert.ok(!nav.includes('aria-current="page">Journal'), `${label} does not mark Journal as the current nav item`);
    assert.ok(!html.includes('aria-current="page">Journal'), `${label} does not mark Journal as current anywhere`);
  };
  const postCreate = async (body, headers = {}) => {
    const res = await fetch(`${base}/actions/create`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { /* keep null */ }
    return { status: res.status, body: parsed, text };
  };
  const listUpstream = async () => {
    const r = await httpJson("GET", `${fakeUrl}/v1/leaders/${LEADER}/objectives`, undefined, SECRET);
    assert.equal(r.status, 200, r.text);
    return r.body.items || [];
  };
  try {
    await new Promise((resolve) => srv.listen(port, "127.0.0.1", resolve));
    const goalUrl = `${base}/goal?leader=all&goal=${encodeURIComponent(`${LEADER}::${LEADER}/G1`)}&quest=${encodeURIComponent(`${LEADER}::${LEADER}/G1/Q2`)}`;

    // --- Open the second quest directly: focused goal page, summary
    // cards, ordered quests, objective checks for Q2 only focused.
    let r = await getPage(goalUrl);
    console.log(`goal-first direct Q2: status=${r.status} goalHeader=${r.headers.get("x-tack-goal")}`);
    assert.equal(r.status, 200, r.text.slice(0, 300));
    assert.equal(r.headers.get("x-tack-goal"), "tack.goal.v1", "goal contract header");
    assert.ok(r.text.includes('<meta name="tack-goal" content="tack.goal.v1">'), "goal contract meta");
    assert.ok(r.text.includes('data-tack-goal="tack.goal.v1"'), "goal contract on shell");
    assert.equal(boardServer.TACK_GOAL_CONTRACT, "tack.goal.v1", "goal contract export");
    assert.ok(r.text.includes("Mara board goal"), "goal title renders");
    assert.ok(r.text.includes('data-leader-chip="mara"'), "goal page carries the leader chip without leaking jin rows");
    assert.ok(!r.text.includes("Jin planned objective"), "scoped goal read never leaks another leader's objectives");
    assertNoCurrentNavItem(r.text, "goal page");
    assert.ok(r.text.includes('href="/tools?leader='), "goal page nav carries the Tools link (merged tool connections surface)");
    // Summary cards: Owner / Measure / Why / Limits / Progress.
    for (const label of ["Owner", "Measure", "Why", "Limits", "Progress"]) {
      assert.ok(r.text.includes(`>${label}<`), `goal summary card ${label} present`);
    }
    assert.ok(r.text.includes("Mara board goal is done and verified"), "Measure card shows the goal done_when");
    assert.ok(r.text.includes("Board-first fixture"), "Why card shows the goal why");
    assert.ok(r.text.includes("Priority 2"), "Limits card shows the recorded limit (priority)");
    assert.ok(r.text.includes("1 of 4 objectives done"), "Progress card counts objectives done across the goal's quests");
    assert.ok(r.text.includes("Partial data"), "partial-data diagnostic is explicit on the goal page");
    // Measure with no stored done_when reads explicitly as missing.
    const noMeasureState = structuredClone(state);
    noMeasureState.boards[LEADER].goals[0].done_when = null;
    const noMeasurePut = await httpJson("PUT", `${fakeUrl}/__fake/state`, noMeasureState);
    assert.equal(noMeasurePut.status, 200, noMeasurePut.text);
    r = await getPage(goalUrl);
    assert.equal(r.status, 200);
    assert.ok(r.text.includes(">Measure<"), "Measure card present when no measure is recorded");
    assert.ok(r.text.includes("No measure recorded"), "missing goal measure is explicit, not omitted");
    assert.ok(!r.text.includes("Mara board goal is done and verified"), "missing measure does not fabricate a value");
    const restorePut = await httpJson("PUT", `${fakeUrl}/__fake/state`, state);
    assert.equal(restorePut.status, 200, restorePut.text);
    r = await getPage(goalUrl);
    assert.equal(r.status, 200);
    assert.ok(r.text.includes("Mara board goal is done and verified"), "Measure card restored with the stored done_when");
    // Ordered quests with Done-when; focus only on the requested quest.
    const q1At = r.text.indexOf("Mara running quest");
    const q2At = r.text.indexOf("Mara stuck quest");
    assert.ok(q1At > -1 && q2At > q1At, "quests render in goal order (first, then second)");
    assert.ok(r.text.includes("<strong>Done when</strong> Mara stuck quest is done and verified"), "second quest shows its Done-when line");
    assert.equal(countOf(r.text, "data-focus-quest="), 1, "exactly one quest is the direct-open focus");
    assert.ok(r.text.includes(`data-focus-quest="${LEADER}::${LEADER}/G1/Q2"`), "focus marker names the requested second quest");
    // Only a quest-only link may infer its parent goal.
    const selection = new URL(goalUrl);
    selection.searchParams.set("goal", `${LEADER}::${LEADER}/G999`);
    const stale = await getPage(selection.href);
    assert.ok(stale.text.includes('data-not-found="true"'), "a stale explicit goal must not open Q2's parent");
    assertNoCurrentNavItem(stale.text, "goal not-found page");
    assert.ok(!stale.text.includes("data-focus-quest="), "no quest is focused for a missing goal");
    selection.searchParams.delete("goal");
    const questOnly = await getPage(selection.href);
    assert.ok(questOnly.text.includes(`data-focus-quest="${LEADER}::${LEADER}/G1/Q2"`), "quest alone still opens its parent and focuses Q2");

    const q1 = questSection(r.text, `${LEADER}::${LEADER}/G1/Q1`);
    const q2 = questSection(r.text, `${LEADER}::${LEADER}/G1/Q2`);
    assert.ok(!q1.includes("data-focus-quest="), "first quest is not focused when the second is opened directly");
    assert.ok(q2.includes("tack-goal-quest-focus") || q2.includes("tack-selected"), "focused quest section is marked");
    // Objective / Check / State / Runs rows in the second quest.
    for (const head of ["Objective", "Check", "State", "Runs"]) {
      assert.ok(new RegExp(`<th scope="col">${head}</th>`).test(q2), `objective table column ${head} present`);
    }
    assert.ok(q2.includes("Stuck fixture objective"), "second-quest objective row renders");
    assert.ok(q2.includes("2026-02-11"), "check-by date renders in the Check cell");
    assert.ok(q2.includes("Check by"), "check-by is labelled");
    assert.ok(q2.includes("tack-run-chip"), "run chip renders for the waiting-on-run objective");
    assert.ok(q2.includes("Waiting"), "run chip names the waiting-on-run state");
    assert.ok(/<span class="tack-badge" data-state="stuck">Stuck<\/span>/.test(q2), "state badge renders Stuck");
    // New objective in context: closed per-quest form scoped to Q2.
    assert.ok(q2.includes("tack-new-objective-form"), "second quest exposes a New objective form");
    assert.ok(q2.includes(`data-quest="${LEADER}/G1/Q2"`), "form is scoped to the second quest");
    assert.ok(q2.includes(`data-goal="${LEADER}/G1"`), "form is scoped to the goal");
    assert.ok(!/<details[^>]*\sopen[\s>]/.test(r.text), "secondary choices (new objective) stay closed until invoked");
    // Return to the same project: back link preserves scope + goal.
    assert.ok(r.text.includes(`href="/tack?leader=all&amp;goal=${encodeURIComponent(`${LEADER}::${LEADER}/G1`)}`)
      || r.text.includes(`href="/tack?leader=all&goal=${encodeURIComponent(`${LEADER}::${LEADER}/G1`)}`),
    "back link returns to the Board with the same scope and goal");
    // Board quest rows open the goal page at that quest.
    const board = await getPage(`${base}/tack?leader=all`);
    assert.equal(board.status, 200);
    // NOT-1875: pages that legitimately are the current nav item
    // still mark exactly their own item — Board on the Board page,
    // never Journal.
    const boardNav = tackNav(board.text);
    assert.equal(countOf(boardNav, 'aria-current="page"'), 1, "Board page marks exactly one nav item as current");
    assert.ok(/aria-current="page">Board</.test(boardNav), "Board page marks Board as the current nav item");
    assert.ok(!boardNav.includes('aria-current="page">Journal'), "Board page does not mark Journal as current");
    // The Journal itself is the standalone journal shell (no Tack
    // nav to mark); it must not carry a false page-current Journal
    // marking either.
    const journal = await getPage(`${base}/journal?leader=${LEADER}`);
    assert.equal(journal.status, 200, "standalone Journal page renders");
    assert.ok(!journal.text.includes('aria-current="page">Journal'), "Journal page does not mark Journal with aria-current=\"page\"");
    const maraCard = board.text.match(/<section class="tack-card tack-goal-card" data-leader="mara" data-goal="mara\/G1"[\s\S]*?<\/section>/);
    assert.ok(maraCard, "mara goal card present on Board");
    assert.ok(/href="\/goal\?[^"]*quest=mara%3A%3Amara%2FG1%2FQ2/.test(maraCard[0]), "Board second-quest row opens the goal page focused on Q2");
    console.log("goal-first direct observed: Q2 focused only, summary cards, Check/State/Runs rows, closed in-context form, Board link opens Q2");

    // --- Add an objective in the second quest through the scoped
    // Quest write; a duplicate under one key creates once.
    const created = await postCreate({
      leader: LEADER, goal_id: `${LEADER}/G1`, quest: `${LEADER}/G1/Q2`, place: "quest",
      title: "Second quest new objective", idempotency_key: "goal-first-q2-new-1",
    }, { "Idempotency-Key": "goal-first-q2-new-1" });
    console.log(`goal-first create observed: status=${created.status} ok=${created.body?.ok} objective=${created.body?.objective?.id}`);
    assert.equal(created.status, 201, created.text);
    assert.equal(created.body.ok, true, created.text);
    assert.equal(created.body.objective.title, "Second quest new objective");
    assert.equal(created.body.objective.quest, `${LEADER}/G1/Q2`, "created objective lands in the second quest");
    assert.equal(created.body.objective.goal_id, `${LEADER}/G1`, "created objective carries the goal");
    const dupe = await postCreate({
      leader: LEADER, goal_id: `${LEADER}/G1`, quest: `${LEADER}/G1/Q2`, place: "quest",
      title: "Second quest new objective", idempotency_key: "goal-first-q2-new-1",
    }, { "Idempotency-Key": "goal-first-q2-new-1" });
    assert.equal(dupe.body.ok, true, dupe.text);
    assert.equal(dupe.body.objective.id, created.body.objective.id, "duplicate create replays the same objective");
    let upstream = await listUpstream();
    assert.equal(upstream.filter((o) => o.title === "Second quest new objective").length, 1, "exactly one new objective after duplicate submission");

    // --- Reload: the new objective reads back in Q2 after refresh
    // (the fake serves a stored board snapshot, refreshed here with
    // the created record exactly as a serve-mode readback would).
    const refreshedState = structuredClone(state);
    refreshedState.boards[LEADER].goals[0].objectives.push(created.body.objective);
    refreshedState.objectives = [created.body.objective];
    const reput = await httpJson("PUT", `${fakeUrl}/__fake/state`, refreshedState);
    assert.equal(reput.status, 200, reput.text);
    r = await getPage(goalUrl);
    assert.equal(r.status, 200);
    const q2After = questSection(r.text, `${LEADER}::${LEADER}/G1/Q2`);
    assert.ok(q2After.includes("Second quest new objective"), "new objective reads back in Q2 after reload");
    assert.ok(q2After.includes("2026-02-11"), "check-by still renders after reload");
    console.log("goal-first reload observed: new Q2 objective present after refresh, check-by intact");

    // Both grants exist, but a deep link cannot override a single-leader filter.
    for (const query of [
      "leader=jin&goal=mara::mara/G1",
      "scope=jin&quest=mara::mara/G1/Q2",
      "leader=jin&goal=jin::jin/G1&quest=mara::mara/G1/Q2",
      "leader=jin&quest=mara::mara/G1/Q2",
      "scope=mara&goal=jin::jin/G1",
      // Goal and quest selections naming different leaders conflict
      // even without a leader filter (or under leader=all): neither
      // leader's goal may be picked silently.
      "goal=mara::mara/G1&quest=jin::jin/G1/Q2",
      "leader=all&goal=jin::jin/G1&quest=mara::mara/G1/Q2",
    ]) {
      const conflict = await getPage(`${base}/goal?${query}`);
      assert.equal(conflict.status, 200);
      assert.ok(conflict.text.includes("Unavailable"), query);
      assert.doesNotMatch(conflict.text, /Mara board goal|Jin board goal|Mara stuck quest|Second quest new objective|Jin planned objective|tack-new-objective-form/);
    }

    // --- Refusal without write scope: an unconfigured leader has no
    // grant here — its goal page is an explicit unavailable page with
    // no form and no other scope's data, and creates are refused
    // definitively with nothing persisted.
    r = await getPage(`${base}/goal?goal=${encodeURIComponent("nobody::nobody/G1")}`);
    assert.equal(r.status, 200, "unavailable goal page still renders explicitly");
    assert.ok(r.text.includes("Unavailable"), "unconfigured leader's goal is explicitly unavailable");
    assertNoCurrentNavItem(r.text, "goal unavailable page");
    assert.ok(!r.text.includes("tack-new-objective-form"), "no New objective form without write scope");
    assert.ok(!r.text.includes("Mara board goal") && !r.text.includes("Second quest new objective"), "unavailable goal shows no other scope's data");
    const refused = await postCreate({
      leader: "nobody", goal_id: "nobody/G1", quest: "nobody/G1/Q2", place: "quest",
      title: "Foreign goal objective", idempotency_key: "goal-first-foreign-1",
    }, { "Idempotency-Key": "goal-first-foreign-1" });
    console.log(`goal-first refused observed: status=${refused.status} definitive=${refused.body?.definitive} code=${refused.body?.code}`);
    assert.equal(refused.body.ok, false, refused.text);
    assert.equal(refused.body.definitive, true, "create without write scope is definitively refused");
    assert.equal(refused.body.code, "forbidden", "refusal names the missing write scope");
    upstream = await listUpstream();
    assert.ok(!upstream.some((o) => o.title === "Foreign goal objective"), "refused create persisted nothing");

    // --- Unknown quest in a known goal: explicit notice, no focus.
    r = await getPage(`${base}/goal?leader=mara&goal=${encodeURIComponent(`${LEADER}::${LEADER}/G1`)}&quest=${encodeURIComponent(`${LEADER}::${LEADER}/G1/Q404`)}`);
    assert.equal(r.status, 200);
    assert.ok(r.text.includes("not part of this goal"), "unknown requested quest is explicit, not silently focused");
    assert.equal(countOf(r.text, "data-focus-quest="), 0, "no quest focused for an unknown requested quest");

    // --- Chooser: no goal requested lists goals (and unavailable
    // leaders explicitly) across the scope.
    r = await getPage(`${base}/goal?leader=all`);
    assert.equal(r.status, 200);
    assert.ok(r.text.includes("Mara board goal") && r.text.includes("Jin board goal"), "chooser lists every in-scope goal");
    assertNoCurrentNavItem(r.text, "goal chooser page");
    assert.ok(/href="\/goal\?[^"]*goal=jin%3A%3Ajin%2FG1/.test(r.text), "chooser links open each leader's goal scoped");
    console.log("goal-first chooser observed: all leaders' goals listed with scoped links");

    // --- Client contract: in-context form posts through the action
    // proxy and direct-open scrolls only to the requested quest.
    const js = await getPage(`${base}/assets/tack.js`);
    assert.equal(js.status, 200);
    assert.ok(js.text.includes("tack-new-objective-form"), "tack.js handles the in-context New objective form");
    assert.ok(js.text.includes("/actions/create"), "new objective posts through the scoped Quest write");
    assert.ok(js.text.includes("data-focus-quest") && js.text.includes("scrollIntoView"), "direct open scrolls only to the requested quest");
    const css = await getPage(`${base}/assets/tack.css`);
    assert.ok(css.text.includes(".tack-run-chip"), "run chips styled");
    assert.ok(css.text.includes(".tack-goal-summary"), "goal summary styled");
    assert.ok(css.text.includes(".tack-goal-quest-focus"), "focused quest styled");
    console.log("goal-first observed: second quest direct-open + objective added + reload readback + check-by/run chips + scoped refusal");
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
});

// NOT-1784 repair: goal detail rows come from the full scoped
// snapshot, not the journal model. The journal model skips every
// quest of a done goal and shows at most five done objectives per
// quest, so a completed goal could read "No objectives yet" beside
// a nonzero progress count, and an active quest with more than five
// completed objectives lost checks. The goal page must show every
// non-canceled objective of the snapshot goal instead.
test("live board: tack.goal.v1 goal rows are complete for a done goal and a quest with more than five done objectives", { timeout: 90000 }, async () => {
  const doneObjectives = Array.from({ length: 7 }, (_, i) => boardFirstObjective(LEADER, 20 + i, {
    title: `Completed goal check ${i + 1}`, status: "done",
    waiting_on: "none", signal_state: "unknown",
    goal_id: `${LEADER}/G9`, quest: `${LEADER}/G9/Q1`,
    check_by: "2026-03-01", done_check: `record ${i + 1}`,
  }));
  const manyDone = Array.from({ length: 6 }, (_, i) => boardFirstObjective(LEADER, 40 + i, {
    title: `Active goal completed check ${i + 1}`, status: "done",
    waiting_on: "none", signal_state: "unknown",
    goal_id: `${LEADER}/G1`, quest: `${LEADER}/G1/Q2`,
    check_by: "2026-03-02", done_check: `record ${i + 1}`,
  }));
  const activeOpen = boardFirstObjective(LEADER, 50, {
    title: "Active goal open check", status: "active",
    waiting_on: "none", signal_state: "unknown",
    goal_id: `${LEADER}/G1`, quest: `${LEADER}/G1/Q2`,
    check_by: "2026-03-03",
  });
  const doneQuest = {
    ...boardFirstQuest(LEADER, 1, "Completed goal quest"),
    id: `${LEADER}/G9/Q1`, goal_id: `${LEADER}/G9`,
    state: "done", status: "done", group: "done",
  };
  const state = {
    tokens: [TOKEN],
    boards: {
      [LEADER]: {
        schema: "quest-board-snapshot/1",
        generated_at: "2026-01-15T12:00:00Z",
        title: "Goal-complete fixture board",
        leader: LEADER,
        goals: [
          {
            id: `${LEADER}/G9`, title: "Completed fixture goal", state: "done",
            why: "Completed goal fixture", done_when: "Completed goal fixture done",
            objectives: doneObjectives, quests: [doneQuest], done: [],
          },
          {
            id: `${LEADER}/G1`, title: "Active fixture goal", state: "active",
            why: "Active goal fixture", done_when: "Active goal fixture done",
            objectives: [...manyDone, activeOpen],
            quests: [
              boardFirstQuest(LEADER, 1, "Active goal first quest"),
              boardFirstQuest(LEADER, 2, "Active goal second quest"),
            ],
            done: [],
          },
        ],
      },
    },
  };
  const put = await httpJson("PUT", `${fakeUrl}/__fake/state`, state);
  assert.equal(put.status, 200, put.text);
  const port = await freePort();
  const srv = createBoardServer({
    questUrl: fakeUrl, leader: LEADER, questToken: SECRET, tack: true,
    host: "127.0.0.1", port,
  });
  const base = `http://127.0.0.1:${port}`;
  const questSection = (html, questId) => {
    const m = html.match(new RegExp(`<section[^>]*data-quest-key="${questId.replace(/\//g, "\\/")}"[^>]*>[\\s\\S]*?<\\/section>`));
    assert.ok(m, `quest section ${questId} present`);
    return m[0];
  };
  try {
    await new Promise((resolve) => srv.listen(port, "127.0.0.1", resolve));
    const link = `${base}/goal?leader=${LEADER}&quest=`;
    const unique = await getPage(link + "Q2");
    assert.ok(unique.text.includes('data-focus-quest="mara::mara/G1/Q2"'));
    const ambiguous = await getPage(link + "Q1");
    assert.ok(!ambiguous.text.includes("data-focus-quest="), "shared Q1 must not focus the first goal");
    assert.ok(ambiguous.text.includes("Q1 matches multiple goals"));
    assert.ok(!ambiguous.text.includes('action="/actions/create"'));
    for (const goal of ["G1", "G9"]) {
      const key = `${LEADER}::${LEADER}/${goal}/Q1`;
      assert.ok(ambiguous.text.includes(`quest=${encodeURIComponent(key)}`));
      const full = await getPage(link + encodeURIComponent(key));
      assert.ok(full.text.includes(`data-focus-quest="${key}"`));
    }
    // A completed goal opened directly: progress and rows agree —
    // every completed objective shows, check-by included.
    let r = await getPage(`${base}/goal?leader=${LEADER}&goal=${encodeURIComponent(`${LEADER}::${LEADER}/G9`)}&quest=${encodeURIComponent(`${LEADER}::${LEADER}/G9/Q1`)}`);
    assert.equal(r.status, 200, r.text.slice(0, 300));
    assert.equal(r.headers.get("x-tack-goal"), "tack.goal.v1", "goal contract header");
    assert.ok(r.text.includes("7 of 7 objectives done"), "completed goal progress counts all its objectives");
    const doneSection = questSection(r.text, `${LEADER}::${LEADER}/G9/Q1`);
    assert.ok(!doneSection.includes("No objectives yet"), "completed goal does not claim no objectives beside a nonzero count");
    for (let i = 1; i <= 7; i += 1) {
      assert.ok(doneSection.includes(`Completed goal check ${i}`), `completed objective ${i} row renders on the done goal`);
    }
    assert.ok(doneSection.includes("2026-03-01"), "completed objective check-by renders");
    assert.ok(/<span class="tack-badge" data-state="done">Done<\/span>/.test(doneSection), "completed objective state badge renders Done");
    console.log("goal-complete done-goal observed: 7 of 7 progress with all seven completed rows and check-by");
    // An active quest with more than five done objectives keeps
    // every check, beside its open objective.
    r = await getPage(`${base}/goal?leader=${LEADER}&goal=${encodeURIComponent(`${LEADER}::${LEADER}/G1`)}&quest=${encodeURIComponent(`${LEADER}::${LEADER}/G1/Q2`)}`);
    assert.equal(r.status, 200, r.text.slice(0, 300));
    assert.ok(r.text.includes("6 of 7 objectives done"), "active goal progress counts every completed objective");
    const q2 = questSection(r.text, `${LEADER}::${LEADER}/G1/Q2`);
    for (let i = 1; i <= 6; i += 1) {
      assert.ok(q2.includes(`Active goal completed check ${i}`), `completed objective ${i} row renders beyond the journal five`);
    }
    assert.ok(q2.includes("Active goal open check"), "open objective renders beside the completed checks");
    assert.ok(q2.includes("2026-03-02") && q2.includes("2026-03-03"), "check-by dates render for completed and open rows");
    console.log("goal-complete active observed: six completed checks plus open objective in Q2, 6 of 7 progress");
    // The public goal contract is recorded in the architecture.
    const { readFileSync } = await import("node:fs");
    const arch = readFileSync(path.join(ROOT, "ARCHITECTURE.md"), "utf8");
    assert.ok(arch.includes("tack.goal.v1"), "ARCHITECTURE.md records the tack.goal.v1 contract");
    assert.ok(arch.includes("/goal"), "ARCHITECTURE.md records the public /goal route");
    assert.ok(arch.includes("X-Tack-Goal"), "ARCHITECTURE.md records the goal response header");
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
});

// NOT-1784 repair (red-first for the [agent] criterion): the direct
// second-quest flow on its own — the FIRST goal request names Q2,
// an objective is created there through the scoped write, and a
// reload reads it back in Q2 (not Q1). This is the exit predicate
// stated without any completed-goal fixture in between.
test("live board: tack.goal.v1 direct second-quest open creates and reads back an objective there", { timeout: 90000 }, async () => {
  const MARA_RW = { ...TOKEN, scopes: ["read:mara", "write:mara"] };
  const state = { ...goalFirstState(), tokens: [MARA_RW, JIN_TOKEN] };
  const put = await httpJson("PUT", `${fakeUrl}/__fake/state`, state);
  assert.equal(put.status, 200, put.text);
  const port = await freePort();
  const srv = createBoardServer({
    questUrl: fakeUrl,
    leader: LEADER,
    leaders: [
      { leader: LEADER, token: SECRET },
      { leader: JIN, token: JIN_SECRET },
    ],
    tack: true,
    host: "127.0.0.1", port,
  });
  const base = `http://127.0.0.1:${port}`;
  const questSection = (html, questId) => {
    const m = html.match(new RegExp(`<section[^>]*data-quest-key="${questId.replace(/\//g, "\\/")}"[^>]*>[\\s\\S]*?<\\/section>`));
    assert.ok(m, `quest section ${questId} present`);
    return m[0];
  };
  const postCreate = async (body, headers = {}) => {
    const res = await fetch(`${base}/actions/create`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { /* keep null */ }
    return { status: res.status, body: parsed, text };
  };
  try {
    await new Promise((resolve) => srv.listen(port, "127.0.0.1", resolve));
    // Direct open: the first and only goal request names Q2.
    const goalUrl = `${base}/goal?leader=all&goal=${encodeURIComponent(`${LEADER}::${LEADER}/G1`)}&quest=${encodeURIComponent(`${LEADER}::${LEADER}/G1/Q2`)}`;
    let r = await getPage(goalUrl);
    console.log(`direct-q2 open observed: status=${r.status} x-tack-goal=${r.headers.get("x-tack-goal")}`);
    assert.equal(r.status, 200, r.text.slice(0, 300));
    assert.equal(r.headers.get("x-tack-goal"), "tack.goal.v1", "goal contract header on the direct Q2 open");
    const focusCount = r.text.split("data-focus-quest=").length - 1;
    assert.equal(focusCount, 1, "exactly one quest is focused on a direct Q2 open");
    assert.ok(r.text.includes(`data-focus-quest="${LEADER}::${LEADER}/G1/Q2"`), "the focused quest is the requested second quest");
    const q2Before = questSection(r.text, `${LEADER}::${LEADER}/G1/Q2`);
    assert.ok(q2Before.includes("Stuck fixture objective"), "second quest's own objective renders on the direct open");
    assert.ok(q2Before.includes("2026-02-11"), "second quest check-by renders on the direct open");
    assert.ok(q2Before.includes('data-run-state="waiting"'), "waiting run chip renders for the open second-quest objective");
    assert.ok(q2Before.includes(`data-quest="${LEADER}/G1/Q2"`), "in-context New objective form is scoped to Q2");
    assert.ok(!q2Before.includes("Direct second quest objective"), "new objective absent before creation");

    // Create there: one scoped write into Q2, replay-safe.
    const created = await postCreate({
      leader: LEADER, goal_id: `${LEADER}/G1`, quest: `${LEADER}/G1/Q2`, place: "quest",
      title: "Direct second quest objective", idempotency_key: "goal-direct-q2-1",
    }, { "Idempotency-Key": "goal-direct-q2-1" });
    console.log(`direct-q2 create observed: status=${created.status} ok=${created.body?.ok} quest=${created.body?.objective?.quest}`);
    assert.equal(created.status, 201, created.text);
    assert.equal(created.body.ok, true, created.text);
    assert.equal(created.body.objective.quest, `${LEADER}/G1/Q2`, "created objective lands in the directly-opened second quest");
    const dupe = await postCreate({
      leader: LEADER, goal_id: `${LEADER}/G1`, quest: `${LEADER}/G1/Q2`, place: "quest",
      title: "Direct second quest objective", idempotency_key: "goal-direct-q2-1",
    }, { "Idempotency-Key": "goal-direct-q2-1" });
    assert.equal(dupe.body.objective.id, created.body.objective.id, "duplicate direct-Q2 create replays the same objective");

    // Reload readback: the fake serves a stored snapshot, refreshed
    // here with the created record exactly as a serve-mode readback
    // would surface it.
    const refreshedState = structuredClone(state);
    refreshedState.boards[LEADER].goals[0].objectives.push(created.body.objective);
    refreshedState.objectives = [created.body.objective];
    const reput = await httpJson("PUT", `${fakeUrl}/__fake/state`, refreshedState);
    assert.equal(reput.status, 200, reput.text);
    r = await getPage(goalUrl);
    assert.equal(r.status, 200);
    const q2After = questSection(r.text, `${LEADER}::${LEADER}/G1/Q2`);
    const q1After = questSection(r.text, `${LEADER}::${LEADER}/G1/Q1`);
    assert.ok(q2After.includes("Direct second quest objective"), "created objective reads back in Q2 after reload");
    assert.ok(!q1After.includes("Direct second quest objective"), "created objective does not leak into the first quest");
    assert.ok(q2After.includes("2026-02-11"), "check-by still renders after the direct-Q2 reload");
    console.log("direct-q2 observed: opened Q2 directly, created there, reload reads it back in Q2 only");

    // Refusal without write scope persists nothing.
    const refused = await postCreate({
      leader: "nobody", goal_id: "nobody/G1", quest: "nobody/G1/Q2", place: "quest",
      title: "Direct foreign objective", idempotency_key: "goal-direct-foreign-1",
    }, { "Idempotency-Key": "goal-direct-foreign-1" });
    assert.equal(refused.body.ok, false, refused.text);
    assert.equal(refused.body.definitive, true, "create without write scope is definitively refused");
    assert.equal(refused.body.code, "forbidden", "refusal names the missing write scope");
    const list = await httpJson("GET", `${fakeUrl}/v1/leaders/${LEADER}/objectives`, undefined, SECRET);
    assert.equal(list.status, 200, list.text);
    assert.ok(!(list.body.items || []).some((o) => o.title === "Foreign goal objective" || o.title === "Direct foreign objective"), "refused create persisted nothing");
    console.log("direct-q2 refusal observed: no-write-scope create refused for nobody, nothing persisted");
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
});

// NOT-1784 repair: a completed objective's stored wait fields are
// inert history (docs/status-invariants.md). Its Runs cell must read
// "None yet" beside the Done badge — never a live Running chip from
// a stale signal_state, nor a Waiting chip from a stale waiting_on —
// while open objectives keep their real chips.
test("live board: tack.goal.v1 completed objectives never show a live or waiting run chip", { timeout: 90000 }, async () => {
  const state = boardFirstState();
  const objectives = state.boards[LEADER].goals[0].objectives;
  const doneLive = objectives.find((o) => o.id === `${LEADER}/O3`);
  assert.ok(doneLive && doneLive.status === "done", "fixture completed objective present");
  doneLive.waiting_on = "run";
  doneLive.signal_state = "running";
  objectives.push(boardFirstObjective(LEADER, 30, {
    title: "Done waiting fixture objective", status: "done",
    waiting_on: "run", signal_state: "unknown",
    goal_id: `${LEADER}/G1`, quest: `${LEADER}/G1/Q2`,
    check_by: "2026-02-12", done_check: "fixture record",
  }));
  const put = await httpJson("PUT", `${fakeUrl}/__fake/state`, state);
  assert.equal(put.status, 200, put.text);
  const port = await freePort();
  const srv = createBoardServer({
    questUrl: fakeUrl,
    leader: LEADER,
    leaders: [
      { leader: LEADER, token: SECRET },
      { leader: JIN, token: JIN_SECRET },
    ],
    tack: true,
    host: "127.0.0.1", port,
  });
  const base = `http://127.0.0.1:${port}`;
  const rowFor = (html, title) => {
    const m = html.match(new RegExp(`<tr><td data-label="Objective"><strong>${title}</strong>[\\s\\S]*?</tr>`));
    assert.ok(m, `objective row for ${title} present`);
    return m[0];
  };
  try {
    await new Promise((resolve) => srv.listen(port, "127.0.0.1", resolve));
    const r = await getPage(`${base}/goal?leader=${LEADER}&goal=${encodeURIComponent(`${LEADER}::${LEADER}/G1`)}`);
    assert.equal(r.status, 200, r.text.slice(0, 300));
    assert.equal(r.headers.get("x-tack-goal"), "tack.goal.v1", "goal contract header");
    const doneLiveRow = rowFor(r.text, "Done fixture objective");
    assert.ok(doneLiveRow.includes('data-state="done">Done'), "completed objective shows the Done state badge");
    assert.ok(!doneLiveRow.includes("tack-run-chip"), "completed objective with a stale live signal shows no run chip");
    assert.ok(!doneLiveRow.includes("Running"), "completed objective never reads Running beside Done");
    assert.ok(doneLiveRow.includes("None yet"), "completed objective Runs cell is honestly None yet");
    const doneWaitingRow = rowFor(r.text, "Done waiting fixture objective");
    assert.ok(doneWaitingRow.includes('data-state="done">Done'), "completed waiting-field objective shows the Done state badge");
    assert.ok(!doneWaitingRow.includes("tack-run-chip"), "completed objective with a stale waiting_on shows no run chip");
    assert.ok(!doneWaitingRow.includes("Waiting on run"), "completed objective never reads Waiting on run beside Done");
    assert.ok(doneWaitingRow.includes("None yet"), "completed waiting-field objective Runs cell is None yet");
    // Open objectives keep their real chips (the fix is done-first,
    // not chip-removal).
    const runningRow = rowFor(r.text, "Running fixture objective");
    assert.ok(runningRow.includes('data-run-state="running">Running'), "open objective with a live signal still shows Running");
    const stuckRow = rowFor(r.text, "Stuck fixture objective");
    assert.ok(stuckRow.includes('data-run-state="waiting">Waiting on run'), "open objective waiting on a run still shows the waiting chip");
    console.log("goal-done-chip observed: Done rows read None yet with no chip; open rows keep Running/Waiting chips");
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
});


// NOT-1784 repair: snapshot-command mode serves ONE leader's
// snapshot. A goal/quest selection (or ?leader= filter) naming a
// different leader must be rejected before that snapshot renders —
// never render mara's goal under jin's declared scope, with or
// without a scoped (<leader>::<id>) selection.
test("live board: tack.goal.v1 snapshot-command route rejects a selection outside the snapshot leader", { timeout: 60000 }, async () => {
  assert.equal(typeof createBoardServer, "function", "createBoardServer exported by board-server.mjs");
  const port = await freePort();
  const srv = createBoardServer({
    snapshotCmd: `bash ${path.join(ROOT, "tests", "fixtures", "snapshot-leader-cmd.sh")}`,
    actionCmd: `bash ${path.join(ROOT, "tests", "fixtures", "action-cmd-refuse.sh")}`,
    tack: true,
    host: "127.0.0.1", port,
  });
  const base = `http://127.0.0.1:${port}`;
  try {
    await new Promise((resolve) => srv.listen(port, "127.0.0.1", resolve));
    // The fixture snapshot's only leader is mara (LEADER, stamped on
    // the snapshot by snapshot-leader-cmd.sh). Every foreign-leader
    // below must degrade to the explicit unavailable page — no
    // snapshot goal data and no New objective form, even though
    // this board is writable (actionCmd configured).
    for (const query of [
      "leader=jin&goal=G1",
      `goal=${encodeURIComponent("jin::G1")}`,
      `leader=all&goal=${encodeURIComponent("jin::G1")}`,
      "leader=jin&quest=G1/Q1",
      `quest=${encodeURIComponent("jin::G1/Q1")}`,
      `leader=all&quest=${encodeURIComponent("jin::G1/Q1")}`,
      `leader=${LEADER}&goal=${encodeURIComponent("jin::G1")}`,
    ]) {
      const r = await getPage(`${base}/goal?${query}`);
      assert.equal(r.status, 200, query);
      assert.equal(r.headers.get("x-tack-goal"), "tack.goal.v1", `goal contract header (${query})`);
      assert.ok(r.text.includes("Unavailable"), `${query}: mismatched snapshot leader is explicitly unavailable`);
      assert.ok(!r.text.includes("Ship the demo robot"), `${query}: snapshot goal title not rendered under a foreign leader`);
      assert.ok(!r.text.includes("Assemble the fixture chassis"), `${query}: snapshot quest not rendered under a foreign leader`);
      assert.ok(!r.text.includes("tack-new-objective-form"), `${query}: no New objective form under a foreign leader`);
    }
    console.log("goal snapshot-leader observed: foreign leader/filter/scoped selections unavailable with no snapshot goal or form");
    // Positive controls: the snapshot leader's own selections —
    // bare, scoped, and under leader=all — still render the goal.
    for (const query of [
      `leader=${LEADER}&goal=G1`,
      "goal=G1",
      `goal=${encodeURIComponent(`${LEADER}::G1`)}`,
      `leader=all&goal=${encodeURIComponent(`${LEADER}::G1`)}`,
      `leader=${LEADER}&quest=G1/Q2`,
    ]) {
      const r = await getPage(`${base}/goal?${query}`);
      assert.equal(r.status, 200, query);
      assert.ok(r.text.includes("Ship the demo robot"), `${query}: snapshot leader's own goal still renders`);
      assert.ok(!r.text.includes("Goal unavailable"), `${query}: snapshot leader's own goal is not refused`);
    }
    console.log("goal snapshot-leader observed: snapshot leader's bare/scoped/all selections still render the goal");
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
});

// NOT-1784 repair (round 9): a schema-valid leaderless snapshot must
// not lend its goal to any explicit leader scope. With no snapshot
// leader and no configured primary, every nonempty explicitLeader
// (?leader= or its ?scope= alias), goalSel.leader and questSel.leader
// is unverified and must refuse before rendering data or forms —
// never infer authority from the URL. Unscoped bare reads and
// leader=all without a scoped ID still recover.
test("live board: tack.goal.v1 leaderless snapshot refuses explicit leader scopes, unscoped recovery renders", { timeout: 60000 }, async () => {
  assert.equal(typeof createBoardServer, "function", "createBoardServer exported by board-server.mjs");
  const port = await freePort();
  const srv = createBoardServer({
    snapshotCmd: `bash ${path.join(ROOT, "tests", "fixtures", "snapshot-cmd.sh")}`,
    actionCmd: `bash ${path.join(ROOT, "tests", "fixtures", "action-cmd.sh")}`,
    tack: true,
    host: "127.0.0.1", port,
  });
  const base = `http://127.0.0.1:${port}`;
  try {
    await new Promise((resolve) => srv.listen(port, "127.0.0.1", resolve));
    for (const query of [
      "leader=jin&goal=G1",
      `goal=${encodeURIComponent("jin::G1")}`,
      `leader=all&quest=${encodeURIComponent("jin::G1/Q1")}`,
      "scope=jin&goal=G1",
      `quest=${encodeURIComponent("jin::G1/Q1")}`,
      "leader=jin&quest=G1/Q1",
      `scope=jin&quest=${encodeURIComponent("jin::G1/Q1")}`,
    ]) {
      const r = await getPage(`${base}/goal?${query}`);
      assert.equal(r.status, 200, query);
      assert.equal(r.headers.get("x-tack-goal"), "tack.goal.v1", `goal contract header (${query})`);
      assert.ok(r.text.includes("Unavailable"), `${query}: leaderless snapshot refuses explicit leader scope`);
      assert.ok(!r.text.includes("Ship the demo robot"), `${query}: no goal text under unverified leader`);
      assert.ok(!r.text.includes("Assemble the fixture chassis"), `${query}: no quest text under unverified leader`);
      assert.ok(!r.text.includes("Choose the fixture paint colour"), `${query}: no focused quest text under unverified leader`);
      assert.ok(!r.text.includes("tack-new-objective-form"), `${query}: no New objective form under unverified leader`);
    }
    console.log("goal leaderless observed: explicit leader/scope/scoped selections unavailable with no goal/quest text or form");
    // Valid unscoped recovery: bare goal and leader=all without a
    // scoped ID still render the snapshot goal.
    for (const query of [
      "goal=G1",
      "leader=all&goal=G1",
      "goal=G1&quest=G1/Q2",
    ]) {
      const r = await getPage(`${base}/goal?${query}`);
      assert.equal(r.status, 200, query);
      assert.ok(r.text.includes("Ship the demo robot"), `${query}: unscoped bare read recovers on leaderless snapshot`);
    }
    const chooser = await getPage(`${base}/goal?leader=all`);
    assert.equal(chooser.status, 200);
    assert.ok(chooser.text.includes("Ship the demo robot"), "leader=all without a scoped ID still lists the leaderless snapshot goal");
    console.log("goal leaderless observed: unscoped bare and leader=all recovery render the snapshot goal");
    // Generated navigation round trip (round 10): the links the
    // Board and the leader=all chooser actually emit must resolve.
    // Hand-built bare URLs above prove the reader; these prove the
    // producer — extract the real G1/Q2 hrefs, decode them, follow
    // each one, reload the quest link, and return via the goal
    // page's own Board back-link.
    const decodeHref = (raw) => raw.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
    const hrefBeforeText = (html, text) => {
      const m = html.match(new RegExp(`<a[^>]*href="([^"]+)"[^>]*>${text}</a>`));
      assert.ok(m, `generated link for "${text}"`);
      return decodeHref(m[1]);
    };
    const assertQuestFocus = (html, label) => {
      assert.equal((html.match(/data-focus-quest=/g) || []).length, 1, `${label}: exactly one focused quest`);
      const q2 = html.match(/<section[^>]*id="q-G1\/Q2"[^>]*>/);
      assert.ok(q2, `${label}: Q2 section present`);
      assert.ok(q2[0].includes("tack-goal-quest-focus") && q2[0].includes("data-focus-quest="), `${label}: Q2 section carries the focus`);
      const q1 = html.match(/<section[^>]*id="q-G1\/Q1"[^>]*>/);
      assert.ok(q1 && !q1[0].includes("data-focus-quest="), `${label}: Q1 section is not focused`);
    };
    const board = await getPage(`${base}/`);
    assert.equal(board.status, 200);
    const generated = [
      ["board goal", hrefBeforeText(board.text, "Ship the demo robot"), null],
      ["board Q2", hrefBeforeText(board.text, "Choose the fixture paint colour"), "G1/Q2"],
      ["chooser goal", hrefBeforeText(chooser.text, "Ship the demo robot"), null],
      ["chooser Q2", hrefBeforeText(chooser.text, "Choose the fixture paint colour"), "G1/Q2"],
    ];
    let questGoalPage = null;
    for (const [label, href, expectQuest] of generated) {
      const u = new URL(href, base);
      assert.equal(u.pathname, "/goal", `${label}: generated href targets /goal (${href})`);
      assert.equal(u.searchParams.get("goal"), "G1", `${label}: goal selection is the bare ID on a leaderless snapshot (${href})`);
      assert.equal(u.searchParams.get("quest"), expectQuest, `${label}: quest selection (${href})`);
      const leaderParam = u.searchParams.get("leader");
      assert.ok(leaderParam === null || leaderParam === "all", `${label}: no empty/foreign leader param (${href})`);
      const r = await getPage(href.startsWith("http") ? href : `${base}${href}`);
      assert.equal(r.status, 200, `${label}: followed generated href`);
      assert.ok(r.text.includes("Ship the demo robot"), `${label}: followed href renders the goal`);
      assert.ok(!r.text.includes("Goal not found"), `${label}: followed href is not Goal not found`);
      assert.ok(!r.text.includes("Goal unavailable"), `${label}: followed href is not unavailable`);
      if (expectQuest) {
        assertQuestFocus(r.text, label);
        questGoalPage = r.text;
      }
      console.log(`goal leaderless observed: ${label} href ${href} renders the goal${expectQuest ? " with Q2-only focus" : ""}`);
    }
    // Reload the Board Q2 link and return to the Board.
    const boardQuestHref = generated[1][1];
    const reloaded = await getPage(`${base}${boardQuestHref}`);
    assert.ok(reloaded.text.includes("Ship the demo robot"), "reload: Board Q2 href still renders the goal");
    assertQuestFocus(reloaded.text, "reload");
    const backHref = hrefBeforeText(questGoalPage, "Board");
    const backUrl = new URL(backHref, base);
    assert.equal(backUrl.searchParams.get("goal"), "G1", `back link carries the bare goal selection (${backHref})`);
    const returned = await getPage(backHref.startsWith("http") ? backHref : `${base}${backHref}`);
    assert.equal(returned.status, 200, "return: Board back-link loads");
    assert.ok(returned.text.includes("Ship the demo robot"), "return: Board back-link renders the goal card");
    assert.ok(returned.text.includes("tack-goal-title"), "return: Board shows the goal title link again");
    console.log("goal leaderless observed: Board and chooser G1/Q2 hrefs follow to the goal with Q2-only focus, reload holds, back-link returns to the Board");
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
});


// NOT-1794: tack.tools.v1 — show local tool connections and
// subscription readiness. One tool disconnects and reconnects
// through the board server (audited server-side through the
// owner's signals API with that leader's own grant); one plan is
// exhausted (held actions), one window has reset, and local
// agent / Orca / box health reads explicitly, with unavailable
// distinct from disconnected. No credential ever reaches the page.
test("live board: tack.tools.v1 connections, held plan, disconnect and reconnect without leaking tokens", { timeout: 120000 }, async (t) => {
  assert.equal(typeof createBoardServer, "function", "createBoardServer exported by board-server.mjs");
  const MARA_SIG = { ...TOKEN, scopes: ["read:mara", "write:mara", "signals"] };
  const JIN_SIG = { ...JIN_TOKEN, scopes: ["read:jin", "write:jin", "signals"] };
  const PLANTED = "sk-fixture-tool-secret-9";
  const future = new Date(Date.now() + 86400000).toISOString();
  const past = new Date(Date.now() - 86400000).toISOString();
  const fresh = new Date().toISOString();
  // PT calendar dates for the date-only hold cases: the service
  // caps a date-only until through that whole PT day, so a
  // date-only until equal to today (PT) is held, never reset.
  const ptParts = (d) => Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(d).map((p) => [p.type, p.value]));
  const ptTodayDate = ptParts(new Date());
  const ptDate = (offsetDays) => {
    const base = Date.UTC(Number(ptTodayDate.year), Number(ptTodayDate.month) - 1, Number(ptTodayDate.day));
    const d = new Date(base + offsetDays * 86400000);
    const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
    const dd = String(d.getUTCDate()).padStart(2, "0");
    return `${d.getUTCFullYear()}-${mm}-${dd}`;
  };
  const ptToday = ptDate(0);
  const ptYesterday = ptDate(-1);
  // Seed through the real board snapshot projection: stored
  // signals carry the full producer body (including the planted
  // credential); the fake board serves only what the installed
  // board's projection returns, exactly as in production.
  const projectSignal = (sig) => {
    assert.equal(typeof workModule.projectBoardSignal, "function",
      "work.mjs exports projectBoardSignal (the real snapshot projection)");
    const entry = workModule.projectBoardSignal(sig, sig.body?.state || "known");
    assert.ok(!JSON.stringify(entry).includes(PLANTED),
      "snapshot projection drops the planted tool credential");
    return entry;
  };
  const capSignal = (key, body) => projectSignal({
    kind: "client-cap", key, leader: null, observed_at: fresh, body,
  });
  const sessSignal = (key, body) => projectSignal({
    kind: "session", key, leader: null, observed_at: fresh, body,
  });
  function toolsState({ jinRevoked = false, claudeDisconnected = false, claudeBody = null, geminiBody = null } = {}) {
    const maraBoard = {
      ...sharedBoard(LEADER, "Mara tools goal", "Mara tools quest", "Mara tools objective", null),
      signals: [
        // claudeBody, when given, is the exact signal body the
        // board wrote upstream on disconnect/reconnect: feeding
        // it back through the projection proves the round trip
        // preserves subscription readiness instead of the test
        // reseeding the original details by hand.
        claudeBody
          ? capSignal("claude-code", claudeBody)
          : capSignal("claude-code", {
            client: "claude-code", label: "Claude Code",
            state: claudeDisconnected ? "disconnected" : "ready",
            capped: claudeDisconnected, plan: "Owner subscription",
            used: 40, limit: 100, reset_at: future, api_token: PLANTED,
          }),
        capSignal("codex", {
          client: "codex", label: "Codex", state: "capped", capped: true,
          plan: "Owner subscription", used: 100, limit: 100, reset_at: future, until: future,
        }),
        // Exhausted by the numbers alone (no capped flag): the
        // plan is spent, so its actions are held too.
        capSignal("windsurf", {
          client: "windsurf", label: "Windsurf", state: "ready", capped: false,
          plan: "Owner subscription", used: 100, limit: 100, reset_at: future,
        }),
        // Capped with only an informational reset_at in the past
        // and no service-recognized until: the service still holds
        // this client, so the page must NOT call it spendable.
        capSignal("cursor", {
          client: "cursor", label: "Cursor", state: "capped", capped: true,
          plan: "Owner subscription", used: 100, limit: 100, reset_at: past,
        }),
        // Reset: the service-recognized until has passed, so the
        // service releases the client and the page may say so.
        // geminiBody, when given, is the exact body the board
        // wrote on disconnecting this reset tool (readback below).
        geminiBody
          ? capSignal("gemini-cli", geminiBody)
          : capSignal("gemini-cli", {
            client: "gemini-cli", label: "Gemini CLI", state: "capped", capped: true,
            plan: "Owner subscription", used: 100, limit: 100, reset_at: past, until: past,
          }),
        // Valid service caps the board must also read as held:
        // a future service-recognized until alone (no capped flag,
        // state ready) holds the client at the service.
        capSignal("mistral", {
          client: "mistral", label: "Mistral", state: "ready", capped: false,
          plan: "Owner subscription", used: 10, limit: 100, until: future,
        }),
        // A non-null cap fact alone holds the client at the service.
        capSignal("aider", {
          client: "aider", label: "Aider", state: "ready", capped: false, cap: "fixture-cap",
          plan: "Owner subscription", used: 10, limit: 100, reset_at: future,
        }),
        // Zero slots alone holds the client at the service.
        capSignal("continue", {
          client: "continue", label: "Continue", state: "ready", capped: false, slots: 0,
          plan: "Owner subscription", used: 10, limit: 100, reset_at: future,
        }),
        // Every non-null cap shape holds the client at the service
        // (body.cap != null), including object and array values the
        // snapshot projection must carry as a safe presence boolean
        // — never the raw value — and an empty string.
        capSignal("amp", {
          client: "amp", label: "Amp", state: "ready", capped: false,
          cap: { limit: 10, note: "planted-cap-value-9" },
          plan: "Owner subscription", used: 10, limit: 100, reset_at: future,
        }),
        capSignal("cline", {
          client: "cline", label: "Cline", state: "ready", capped: false,
          cap: ["planted-cap-value-9"],
          plan: "Owner subscription", used: 10, limit: 100, reset_at: future,
        }),
        capSignal("trae", {
          client: "trae", label: "Trae", state: "ready", capped: false, cap: "",
          plan: "Owner subscription", used: 10, limit: 100, reset_at: future,
        }),
        // Date-only until equal to today (PT): the service caps
        // through that whole day, so this is held — never reset,
        // even though Date.parse puts the date at midnight.
        capSignal("zed", {
          client: "zed", label: "Zed", state: "ready", capped: false,
          plan: "Owner subscription", used: 10, limit: 100, until: ptToday,
        }),
        // Date-only until yesterday (PT): the hold has expired,
        // so a capped tool reads reset, ready to spend again.
        capSignal("ollama", {
          client: "ollama", label: "Ollama", state: "capped", capped: true,
          plan: "Owner subscription", used: 100, limit: 100, until: ptYesterday,
        }),
        sessSignal("local-agent", { state: "online", label: "Local agent" }),
        sessSignal("orca", { state: "unknown", label: "Orca" }),
        sessSignal("box", { state: "online", label: "Box" }),
      ],
    };
    const jinBoard = {
      ...sharedBoard(JIN, "Jin tools goal", "Jin tools quest", "Jin tools objective", null),
      signals: [
        capSignal("claude-code", {
          client: "claude-code", label: "Jin Claude Code", state: "ready",
          plan: "Owner subscription", used: 5, limit: 100, reset_at: future,
        }),
        sessSignal("local-agent", { state: "online", label: "Local agent" }),
      ],
    };
    return {
      tokens: [MARA_SIG, { ...JIN_SIG, revoked: jinRevoked }],
      boards: { [LEADER]: maraBoard, [JIN]: jinBoard },
    };
  }
  let put = await httpJson("PUT", `${fakeUrl}/__fake/state`, toolsState());
  assert.equal(put.status, 200, put.text);

  const port = await freePort();
  const srv = createBoardServer({
    questUrl: fakeUrl,
    leader: LEADER,
    leaders: [
      { leader: LEADER, token: SECRET },
      { leader: JIN, token: JIN_SECRET },
    ],
    tack: true,
    host: "127.0.0.1", port,
  });
  const base = `http://127.0.0.1:${port}`;
  const postTool = async (path2, body, headers = {}) => {
    const res = await fetch(`${base}${path2}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { /* keep null */ }
    return { status: res.status, headers: res.headers, body: parsed, text };
  };
  try {
    await new Promise((resolve) => srv.listen(port, "127.0.0.1", resolve));

    // --- Page shape: contract, closed connect panel, status table,
    // held / reset / unavailable / connected states, no secrets.
    let r = await getPage(`${base}/tools?leader=mara&view=grid`);
    console.log(`tools page: status=${r.status} toolsHeader=${r.headers.get("x-tack-tools")}`);
    // Behaviour first: the Tools surface itself (404 on a pre-fix tree).
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("x-tack-tools"), "tack.tools.v1");
    assert.equal(r.headers.get("x-tack-contract"), "tack.shell.v1");
    assert.ok(r.text.includes('<meta name="tack-tools" content="tack.tools.v1">'), "tools contract meta");
    assert.ok(r.text.includes('data-route="tools"'), "tools route landmark");
    assert.ok(r.text.includes("<h1>Tools &amp; connections</h1>") || r.text.includes("<h1>Tools & connections</h1>"), "tools heading");
    assert.ok(r.text.includes("bring their own subscriptions") || r.text.includes("bring your own subscription") || r.text.includes("Users bring"), "users bring their own subscriptions stated");
    for (const col of ["Tool", "Connection", "Send / spend", "Status"]) {
      assert.ok(r.text.includes(`<th scope="col">${col}</th>`), `column ${col} present`);
      assert.ok(r.text.includes(`data-label="${col}"`), `stacked label ${col}`);
    }
    // Secondary choices (connect panel) stay closed until invoked.
    assert.ok(!/<details[^>]*\sopen[\s>]/.test(r.text), "no details starts open");
    assert.ok(r.text.includes('id="tack-tools-connect"'), "connect panel present but closed");
    assert.ok(r.text.includes("Deck"), "connect panel names the existing Deck flow");
    assert.ok(!/<input[^>]*(token|password|secret)/i.test(r.text), "no credential input on the page");
    // Connected tool: login/connection ready, may send/spend within
    // plan, Disconnect action offered.
    assert.ok(r.text.includes("Claude Code"), "connected tool listed");
    assert.ok(/data-tool-id="claude-code"[^>]*data-tool-state="connected"/.test(r.text), "claude-code row is connected");
    assert.ok(r.text.includes("within plan"), "send/spend policy for a ready tool");
    assert.ok(/data-tool-action="disconnect"[^>]*data-tool-id="claude-code"/.test(r.text)
      || /data-tool-id="claude-code"[^>]*data-tool-action="disconnect"/.test(r.text), "disconnect action for the connected tool");
    // Exhausted plan/codex: actions held until reset, reset shown.
    assert.ok(/data-tool-id="codex"[^>]*data-tool-state="held"/.test(r.text), "codex row is held (plan exhausted)");
    const codexAt = r.text.indexOf('data-tool-id="codex"');
    const codexRow = r.text.slice(codexAt, codexAt + 1200);
    assert.ok(codexRow.includes("Held") && /exhausted/i.test(codexRow), "held row says the plan is exhausted");
    assert.ok(codexRow.includes("May not send or spend") || codexRow.includes("may not send"), "held row blocks send/spend");
    assert.ok(!/data-tool-action="(disconnect|reconnect)"[^>]*data-tool-id="codex"/.test(codexRow)
      && !/data-tool-id="codex"[^>]*data-tool-action="(disconnect|reconnect)"/.test(codexRow), "held tool offers no action that could spend");
    // Reset window: gemini-cli's service-recognized until has passed.
    assert.ok(/data-tool-id="gemini-cli"[^>]*data-tool-state="reset"/.test(r.text), "gemini-cli row is reset");
    assert.ok(r.text.includes("Reset"), "reset state labelled");
    // A reset tool is spendable again, so the owner can turn it
    // off: its row offers Disconnect like a connected tool's.
    assert.ok(/data-tool-action="disconnect"[^>]*data-tool-id="gemini-cli"/.test(r.text)
      || /data-tool-id="gemini-cli"[^>]*data-tool-action="disconnect"/.test(r.text),
      "reset tool offers Disconnect");
    assert.ok(!r.text.includes("planted-cap-value-9"), "raw cap value never reaches the page");
    // Real plan/usage fields survive the snapshot projection:
    // the connected row shows its plan and counters, not Unknown.
    const claudeAt = r.text.indexOf('data-tool-id="claude-code"');
    const claudeRow = r.text.slice(claudeAt, claudeAt + 1200);
    assert.ok(claudeRow.includes("Owner subscription"), "connected row shows the projected plan");
    assert.ok(claudeRow.includes("40 of 100 used"), "connected row shows projected usage counters");
    assert.ok(codexRow.includes("100 of 100 used"), "held row shows projected usage counters");
    // A past informational reset_at alone does not release a
    // capped tool: cursor stays held (the service still holds it).
    assert.ok(/data-tool-id="cursor"[^>]*data-tool-state="held"/.test(r.text),
      "cursor row is held, not reset, on a past reset_at with no until");
    const cursorAt = r.text.indexOf('data-tool-id="cursor"');
    const cursorRow = r.text.slice(cursorAt, cursorAt + 1200);
    assert.ok(cursorRow.includes("May not send or spend"), "cursor row blocks send/spend");
    // Exhausted by the numbers alone is held as well.
    assert.ok(/data-tool-id="windsurf"[^>]*data-tool-state="held"/.test(r.text),
      "windsurf row is held (used >= limit)");
    // Every other valid service cap shape is held too, with
    // send/spend blocked and no Disconnect offered: a future
    // service-recognized until alone, a non-null cap fact alone
    // (string above, plus object / array / empty-string caps),
    // and zero slots alone all hold the client at the service.
    for (const heldId of ["mistral", "aider", "continue", "amp", "cline", "trae"]) {
      assert.ok(new RegExp(`data-tool-id="${heldId}"[^>]*data-tool-state="held"`).test(r.text),
        `${heldId} row is held (service cap shape)`);
      const heldAt = r.text.indexOf(`data-tool-id="${heldId}"`);
      const heldRow = r.text.slice(heldAt, heldAt + 1200);
      assert.ok(heldRow.includes("May not send or spend"), `${heldId} row blocks send/spend`);
      assert.ok(!/data-tool-action="disconnect"[^>]*data-tool-id="${heldId}"/.test(heldRow)
        && !/data-tool-id="${heldId}"[^>]*data-tool-action="disconnect"/.test(heldRow),
        `${heldId} row offers no Disconnect while held`);
    }
    // A date-only until equal to today (PT) caps through today:
    // held, not reset, and send/spend stays blocked.
    assert.ok(/data-tool-id="zed"[^>]*data-tool-state="held"/.test(r.text),
      `zed row is held on a date-only until equal to PT today (${ptToday}), not reset`);
    const zedAt = r.text.indexOf('data-tool-id="zed"');
    const zedRow = r.text.slice(zedAt, zedAt + 1200);
    assert.ok(zedRow.includes("May not send or spend"), "zed row blocks send/spend on its date-only hold");
    // A date-only until yesterday (PT) has expired: reset.
    assert.ok(/data-tool-id="ollama"[^>]*data-tool-state="reset"/.test(r.text),
      `ollama row is reset on a date-only until before PT today (${ptYesterday})`);
    // Local health: local agent + box connected, Orca unavailable —
    // unavailable is distinct from disconnected.
    assert.ok(r.text.includes("Local agent") && r.text.includes("Orca") && r.text.includes("Box"), "health rows listed");
    assert.ok(/data-health-id="orca"[^>]*data-tool-state="unavailable"/.test(r.text)
      || /data-tool-state="unavailable"[^>]*Orca/.test(r.text), "orca health is unavailable, not disconnected");
    assert.ok(/data-health-id="local-agent"[^>]*data-tool-state="connected"/.test(r.text)
      || /data-tool-state="connected"[^>]*Local agent/.test(r.text), "local agent health connected");
    assert.ok(r.text.includes("health"), "health section labelled");
    // Secrets never reach HTML, in any field.
    assert.ok(!r.text.includes(SECRET), "grant token never in the tools page");
    assert.ok(!r.text.includes(PLANTED), "planted tool credential never in the tools page");
    assert.ok(!r.text.includes(JIN_SECRET), "another grant's token never in the page");
    // Scope + context survive navigation; Board back-link intact.
    assert.ok(/href="\/tools\?[^"]*leader=mara[^"]*view=grid/.test(r.text), "tools links preserve leader + filters");
    assert.ok(/href="\/tack\?[^"]*leader=mara/.test(r.text), "Board link preserves scope");
    assert.ok(/href="\/routines\?[^"]*leader=mara/.test(r.text), "Routines link preserves scope");
    const board = await getPage(`${base}/tack?leader=mara&view=grid`);
    assert.ok(/href="\/tools\?[^"]*leader=mara[^"]*view=grid/.test(board.text), "Board nav gains Tools with scope + filters preserved");
    const plainTools = await getPage(`${pageUrl}/tools`);
    assert.equal(plainTools.status, 404, "without --tack /tools is unavailable");

    // --- Scope: jin alone never shows mara's tools; all shows both.
    r = await getPage(`${base}/tools?leader=jin`);
    assert.equal(r.status, 200);
    assert.ok(r.text.includes("Jin Claude Code"), "jin tool reads in jin scope");
    assert.ok(!r.text.includes(">Codex<") && !r.text.includes("gemini-cli"), "jin scope leaks no mara tool");
    r = await getPage(`${base}/tools?leader=all`);
    assert.equal(r.status, 200);
    assert.ok(r.text.includes("Claude Code") && r.text.includes("Jin Claude Code"), "all scope shows both leaders' tools");
    r = await getPage(`${base}/tools?leader=nobody`);
    assert.equal(r.status, 200);
    assert.ok(/data-leader="nobody"[^>]*data-unavailable="true"/.test(r.text), "unconfigured leader is unavailable");
    assert.ok(!r.text.includes("Claude Code"), "unavailable scope leaks no other leader's tools");

    // --- Disconnect one tool (audited server-side, idempotent),
    // refresh upstream state (the serve-mode board reflects the
    // signal write automatically; the fake serves a stored board,
    // so refresh it as the live-create test does), then the page
    // reads disconnected and offers Reconnect.
    const disc = await postTool("/tools/claude-code/disconnect", { leader: LEADER }, { "Idempotency-Key": "tools-disc-claude-1" });
    console.log(`tools disconnect: status=${disc.status} ok=${disc.body?.ok} state=${disc.body?.tool?.state}`);
    assert.equal(disc.status, 200, disc.text);
    assert.equal(disc.body.ok, true);
    assert.ok(!disc.text.includes(SECRET) && !disc.text.includes(PLANTED), "disconnect response leaks no credential");
    const discDupe = await postTool("/tools/claude-code/disconnect", { leader: LEADER }, { "Idempotency-Key": "tools-disc-claude-1" });
    assert.equal(discDupe.body.ok, true, discDupe.text);
    const recordedDisc = await httpJson("GET", `${fakeUrl}/__fake/requests`);
    const discPuts = recordedDisc.body.requests.filter((x) => x.method === "PUT" && x.path === "/v1/signals/client-cap/claude-code");
    assert.ok(discPuts.length >= 1, "disconnect wrote the client-cap signal upstream");
    assert.equal(discPuts[0].body.body.state, "disconnected", "upstream signal carries the disconnected state");
    assert.equal(discPuts[0].body.leader, LEADER, "upstream signal is scoped to the owning leader");
    assert.ok(discPuts[0].headers.authorization === "Bearer <redacted>", "grant token stayed server-side (fake log redacts it)");
    // The service PUT replaces the stored signal record, so the
    // disconnect body itself must carry the subscription
    // readiness forward — plan, usage counters and reset detail
    // — or the write would erase them for good.
    const discBody = discPuts[0].body.body;
    assert.equal(discBody.plan, "Owner subscription", "disconnect PUT preserves the plan");
    assert.equal(discBody.used, 40, "disconnect PUT preserves usage used");
    assert.equal(discBody.limit, 100, "disconnect PUT preserves the usage limit");
    assert.equal(discBody.reset_at, future, "disconnect PUT preserves the reset detail");
    assert.ok(!JSON.stringify(discBody).includes(PLANTED), "disconnect PUT carries no credential");

    // Read back through the exact body the board wrote (the fake
    // replaces the stored signal with it, as the service does):
    // still disconnected, still showing its subscription.
    put = await httpJson("PUT", `${fakeUrl}/__fake/state`, toolsState({ claudeBody: discBody }));
    assert.equal(put.status, 200, put.text);
    r = await getPage(`${base}/tools?leader=mara`);
    assert.ok(/data-tool-id="claude-code"[^>]*data-tool-state="disconnected"/.test(r.text), "disconnected state reads back after refresh");
    assert.ok(/data-tool-action="reconnect"[^>]*data-tool-id="claude-code"/.test(r.text)
      || /data-tool-id="claude-code"[^>]*data-tool-action="reconnect"/.test(r.text), "reconnect offered for the disconnected tool");
    const discRowAt = r.text.indexOf('data-tool-id="claude-code"');
    const discRow = r.text.slice(discRowAt, discRowAt + 1200);
    assert.ok(discRow.includes("Owner subscription") && discRow.includes("40 of 100 used"),
      "disconnected row still shows the preserved plan and usage after the writes replaces the record");
    assert.ok(!r.text.includes(SECRET) && !r.text.includes(PLANTED), "no credential after disconnect");

    // --- Reconnect recovers; exhausted codex stays held throughout.
    const recon = await postTool("/tools/claude-code/reconnect", { leader: LEADER }, { "Idempotency-Key": "tools-recon-claude-1" });
    console.log(`tools reconnect: status=${recon.status} ok=${recon.body?.ok} state=${recon.body?.tool?.state}`);
    assert.equal(recon.status, 200, recon.text);
    assert.equal(recon.body.ok, true);
    const recordedRecon = await httpJson("GET", `${fakeUrl}/__fake/requests`);
    const reconPuts = recordedRecon.body.requests.filter((x) => x.method === "PUT" && x.path === "/v1/signals/client-cap/claude-code");
    assert.ok(reconPuts.some((x) => x.body?.body?.state === "ready"), "reconnect wrote the ready signal upstream");
    // Reconnect replaces the record too, so its body must carry
    // the readiness it read from the disconnected signal forward.
    const reconBody = reconPuts.find((x) => x.body?.body?.state === "ready").body.body;
    assert.equal(reconBody.plan, "Owner subscription", "reconnect PUT preserves the plan");
    assert.equal(reconBody.used, 40, "reconnect PUT preserves usage used");
    assert.equal(reconBody.limit, 100, "reconnect PUT preserves the usage limit");
    assert.equal(reconBody.reset_at, future, "reconnect PUT preserves the reset detail");
    assert.ok(!JSON.stringify(reconBody).includes(PLANTED), "reconnect PUT carries no credential");
    // Read back through the exact reconnect body, as the service
    // would serve it after replacing the stored record.
    put = await httpJson("PUT", `${fakeUrl}/__fake/state`, toolsState({ claudeBody: reconBody }));
    assert.equal(put.status, 200, put.text);
    r = await getPage(`${base}/tools?leader=mara`);
    assert.ok(/data-tool-id="claude-code"[^>]*data-tool-state="connected"/.test(r.text), "reconnected tool reads connected again");
    const reconRowAt = r.text.indexOf('data-tool-id="claude-code"');
    const reconRow = r.text.slice(reconRowAt, reconRowAt + 1200);
    assert.ok(reconRow.includes("Owner subscription") && reconRow.includes("40 of 100 used"),
      "reconnected row shows the preserved plan and usage, recovered without reseeding");
    assert.ok(/data-tool-id="codex"[^>]*data-tool-state="held"/.test(r.text), "exhausted plan stays held after reconnect");
    assert.ok(!r.text.includes(SECRET) && !r.text.includes(PLANTED), "no credential after reconnect");

    // --- Disconnect a reset (spendable-again) tool: the owner can
    // turn it off like a connected one. The write carries its
    // plan forward, drops the expired hold-until (carrying it
    // would release the client at the service), and reads back
    // disconnected through the exact body the board wrote.
    const geminiDisc = await postTool("/tools/gemini-cli/disconnect", { leader: LEADER }, { "Idempotency-Key": "tools-disc-gemini-reset-1" });
    console.log(`tools reset disconnect: status=${geminiDisc.status} ok=${geminiDisc.body?.ok} state=${geminiDisc.body?.tool?.state}`);
    assert.equal(geminiDisc.status, 200, geminiDisc.text);
    assert.equal(geminiDisc.body.ok, true);
    assert.equal(geminiDisc.body.tool.state, "disconnected");
    assert.ok(!geminiDisc.text.includes(SECRET) && !geminiDisc.text.includes(PLANTED), "reset disconnect leaks no credential");
    const recordedGemini = await httpJson("GET", `${fakeUrl}/__fake/requests`);
    const geminiPuts = recordedGemini.body.requests.filter((x) => x.method === "PUT" && x.path === "/v1/signals/client-cap/gemini-cli");
    assert.equal(geminiPuts.length, 1, "reset disconnect wrote the client-cap signal upstream once");
    const geminiDiscBody = geminiPuts[0].body.body;
    assert.equal(geminiDiscBody.state, "disconnected", "reset disconnect PUT carries the disconnected state");
    assert.equal(geminiDiscBody.capped, true, "reset disconnect PUT caps the tool at the service");
    assert.equal(geminiDiscBody.plan, "Owner subscription", "reset disconnect PUT preserves the plan");
    assert.ok(!("until" in geminiDiscBody), "reset disconnect PUT drops the expired hold-until");
    assert.ok(!JSON.stringify(geminiDiscBody).includes(PLANTED), "reset disconnect PUT carries no credential");
    put = await httpJson("PUT", `${fakeUrl}/__fake/state`, toolsState({ claudeBody: reconBody, geminiBody: geminiDiscBody }));
    assert.equal(put.status, 200, put.text);
    r = await getPage(`${base}/tools?leader=mara`);
    assert.ok(/data-tool-id="gemini-cli"[^>]*data-tool-state="disconnected"/.test(r.text),
      "reset tool reads disconnected after disconnect readback");
    assert.ok(/data-tool-action="reconnect"[^>]*data-tool-id="gemini-cli"/.test(r.text)
      || /data-tool-id="gemini-cli"[^>]*data-tool-action="reconnect"/.test(r.text),
      "disconnected former-reset tool offers Reconnect");
    // Restore the reset seed for the guard cases below.
    put = await httpJson("PUT", `${fakeUrl}/__fake/state`, toolsState({ claudeBody: reconBody }));
    assert.equal(put.status, 200, put.text);

    // --- Server-side state guard: a direct POST cannot bypass the
    // page's offered actions. Reconnecting a held (exhausted) or
    // already-connected tool, or any action on an unpaired tool,
    // is definitively refused with NO upstream signal write.
    const putCountFor = async (tool) => {
      const rec = await httpJson("GET", `${fakeUrl}/__fake/requests`);
      return rec.body.requests.filter((x) => x.method === "PUT" && x.path === `/v1/signals/client-cap/${tool}`).length;
    };
    const guardCases = [
      ["/tools/codex/reconnect", "codex", "tools-recon-held-1", "reconnect a held tool"],
      ["/tools/claude-code/reconnect", "claude-code", "tools-recon-connected-1", "reconnect an already-connected tool"],
      ["/tools/nope-tool/reconnect", "nope-tool", "tools-recon-unpaired-1", "reconnect an unpaired tool"],
      ["/tools/nope-tool/disconnect", "nope-tool", "tools-disc-unpaired-1", "disconnect an unpaired tool"],
      ["/tools/codex/disconnect", "codex", "tools-disc-held-1", "disconnect a held tool"],
    ];
    for (const [path2, tool, key, label] of guardCases) {
      const beforeCount = await putCountFor(tool);
      const refusedGuard = await postTool(path2, { leader: LEADER }, { "Idempotency-Key": key });
      console.log(`tools guard ${label}: status=${refusedGuard.status} ok=${refusedGuard.body?.ok} definitive=${refusedGuard.body?.definitive}`);
      assert.equal(refusedGuard.body.ok, false, `${label} is refused`);
      assert.equal(refusedGuard.body.definitive, true, `${label} refusal is definitive`);
      assert.equal(await putCountFor(tool), beforeCount, `${label} wrote no upstream signal`);
      assert.ok(!refusedGuard.text.includes(SECRET) && !refusedGuard.text.includes(PLANTED),
        `${label} response leaks no credential`);
    }

    // --- Refused write: definitive, retryable after recovery;
    // unauthorized leader refused with no upstream write.
    const scripted = await httpJson("POST", `${fakeUrl}/__fake/script`, {
      method: "PUT", path: "/v1/signals/client-cap/claude-code",
      respond: { status: 403, body: { code: "forbidden", message: "signals scope required", field: null } },
    });
    assert.equal(scripted.status, 200, scripted.text);
    const refused = await postTool("/tools/claude-code/disconnect", { leader: LEADER }, { "Idempotency-Key": "tools-disc-refused-1" });
    console.log(`tools refused disconnect: status=${refused.status} definitive=${refused.body?.definitive} code=${refused.body?.code}`);
    assert.equal(refused.body.ok, false, refused.text);
    assert.equal(refused.body.definitive, true, "upstream 403 is a definitive refusal: explicit retry is safe");
    assert.equal(refused.body.code, "forbidden", "upstream refusal code preserved");
    const retried = await postTool("/tools/claude-code/disconnect", { leader: LEADER }, { "Idempotency-Key": "tools-disc-refused-1" });
    assert.equal(retried.body.ok, true, retried.text);
    const foreign = await postTool("/tools/claude-code/disconnect", { leader: "nobody" }, { "Idempotency-Key": "tools-disc-foreign-1" });
    assert.equal(foreign.body.ok, false);
    assert.equal(foreign.body.definitive, true, "unconfigured leader is definitively refused");
    const recordedForeign = await httpJson("GET", `${fakeUrl}/__fake/requests`);
    assert.ok(!recordedForeign.body.requests.some((x) => x.body?.leader === "nobody"), "foreign disconnect wrote nothing upstream");

    // --- Partial data: jin's grant revoked upstream degrades to an
    // explicit unavailable section beside readable mara tools.
    put = await httpJson("PUT", `${fakeUrl}/__fake/state`, toolsState({ jinRevoked: true }));
    assert.equal(put.status, 200, put.text);
    r = await getPage(`${base}/tools?leader=all`);
    console.log(`tools partial: status=${r.status} unavailable=${/data-unavailable="true"/.test(r.text)}`);
    assert.equal(r.status, 200, "one leader down degrades to a section, not a whole-page failure");
    assert.ok(r.text.includes("Partial data:"), "partial data stated explicitly");
    assert.ok(/data-leader="jin"[^>]*data-unavailable="true"/.test(r.text), "jin section marked unavailable");
    assert.ok(r.text.includes("Claude Code"), "healthy leader's tools still readable");
    assert.ok(!r.text.includes("Jin Claude Code"), "unavailable scope shows no jin tool data");
    put = await httpJson("PUT", `${fakeUrl}/__fake/state`, toolsState());
    assert.equal(put.status, 200, put.text);
    r = await getPage(`${base}/tools?leader=all`);
    assert.equal(r.status, 200);
    assert.ok(!/data-unavailable="true"/.test(r.text), "restored grant recovers on refresh");
    assert.ok(r.text.includes("Jin Claude Code"), "jin tools read again after restore");

    // --- Client + style contract for the actions.
    const js = await getPage(`${base}/assets/tack.js`);
    assert.equal(js.status, 200);
    assert.ok(js.text.includes("tack-tool-action"), "tool row actions wired in tack.js");
    assert.ok(js.text.includes("/tools/"), "tool actions post to the board server");
    assert.ok(js.text.includes("definitive"), "definitive verdict drives tool retry handling");
    const css = await getPage(`${base}/assets/tack.css`);
    assert.equal(css.status, 200);
    assert.ok(css.text.includes(".tack-tools"), "tools styles scoped in tack.css");
    assert.ok(css.text.includes('[data-state="held"]'), "held badge style");
    assert.ok(css.text.includes('[data-state="disconnected"]'), "disconnected badge style");
    assert.ok(css.text.includes('[data-state="unavailable"]'), "unavailable badge style");
    assert.ok(css.text.includes('[data-state="reset"]'), "reset badge style");
    console.log("tools client: disconnect/reconnect wiring present; held/disconnected/unavailable/reset styles present");

    // --- Browser segment: real page at both widths, connect panel
    // closed until invoked, no horizontal scrolling. Skips only
    // when no browser binary exists; CI owns screenshot proof.
    const browser = findBrowserBinary();
    if (!browser) {
      t.skip("no Chrome/Chromium binary available; CI owns browser proof");
    } else {
      const { chrome, target } = await launchBrowser(browser, "tack-tools-browser-");
      let cdp;
      try {
        const ws = new WebSocket(target.webSocketDebuggerUrl);
        await new Promise((resolve) => ws.addEventListener("open", resolve, { once: true }));
        cdp = new Cdp(ws);
        await cdp.send("Page.enable");
        await cdp.send("Runtime.enable");
        const evaluate = async (expression) => {
          const out = await cdp.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
          if (out.exceptionDetails) throw new Error(out.exceptionDetails.exception?.description || "evaluate failed");
          return out.result.value;
        };
        const waitFor2 = async (expression, label, timeoutMs = 10000) => {
          const end = Date.now() + timeoutMs;
          let last;
          while (Date.now() < end) {
            last = await evaluate(expression);
            if (last) return last;
            await new Promise((res2) => setTimeout(res2, 150));
          }
          throw new Error(`timed out waiting for ${label}; last=${JSON.stringify(last)}`);
        };
        for (const [w, h, mobile] of [[1440, 900, false], [390, 844, true]]) {
          await cdp.send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile });
          await cdp.send("Page.navigate", { url: `${base}/tools?leader=mara` });
          await waitFor2(`!!document.querySelector('[data-route="tools"]') && document.readyState === 'complete'`, `tools page at ${w}px`);
          const state = await evaluate(`({
            innerWidth,
            doc: document.documentElement.scrollWidth,
            body: document.body.scrollWidth,
            connectOpen: document.getElementById('tack-tools-connect')?.open,
            held: !!document.querySelector('[data-tool-state="held"]'),
          })`);
          console.log(`tools browser ${w}x${h}: ${JSON.stringify(state)}`);
          assert.equal(state.connectOpen, false, "connect panel starts closed");
          assert.equal(state.held, true, "held state renders in the browser");
          assert.ok(state.doc <= state.innerWidth && state.body <= state.innerWidth, `no horizontal scroll at ${w}px`);
        }
        await evaluate(`document.querySelector('#tack-tools-connect summary').click()`);
        const opened = await evaluate(`document.getElementById('tack-tools-connect').open`);
        assert.equal(opened, true, "connect panel opens when invoked");
        console.log("tools browser: both widths render without clipping; connect panel closed until invoked");
      } finally {
        try { if (cdp) cdp.ws.close(); } catch { /* already gone */ }
        chrome.kill("SIGTERM");
      }
    }
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
});

// NOT-1785: tack.run.v1 — inspect a checked result by objective and
// run. The objective page reads one scoped grant server-side (board
// snapshot for breadcrumbs/state, the owner's objective-context read
// for attempts/evidence/grades, and the stored run result for the
// selected run): breadcrumbs, status and decision, run tabs, brief,
// result, passed/failed check, evidence, timeline and execution
// details. Switching the run in the deep link switches evidence,
// account/session and duration with it; reload restores the same
// run. No runs, a waiting run and an unavailable result are explicit
// states, never fabricated.
function runFirstState() {
  const state = boardFirstState();
  const maraBoard = state.boards[LEADER];
  const goal = maraBoard.goals[0];
  const checked = goal.objectives.find((o) => o.id === `${LEADER}/O1`);
  checked.title = "Checked fixture objective";
  checked.run = "run-check-passed";
  checked.done_check = "fixture jig record passes";
  checked.detail = "Calibrate with the fixture jig";
  const noRuns = boardFirstObjective(LEADER, 5, {
    title: "No-runs fixture objective", status: "active", waiting_on: "none",
    signal_state: "unknown", check_by: "2026-02-05", done_check: "later record",
  });
  const waiting = boardFirstObjective(LEADER, 6, {
    title: "Waiting fixture objective", status: "active", waiting_on: "run",
    signal_state: "unknown", check_by: "2026-02-06", done_check: "waiting record",
    run: "run-check-waiting",
  });
  goal.objectives.push(noRuns, waiting);
  const misc = maraBoard.goals[1].objectives[0];
  misc.title = "Misc checked objective";
  misc.run = "run-misc-passed";
  const repoChecked = boardFirstObjective(LEADER, 1, {
    title: "Checked fixture objective", status: "active", waiting_on: "run",
    goal_id: `${LEADER}/G1`, quest: `${LEADER}/G1/Q1`,
    done_check: "fixture jig record passes", detail: "Calibrate with the fixture jig",
    check_by: "2026-02-01",
    extra: {
      interrupted_grades: {
        [`${LEADER}/O1/A1`]: {
          state: "unmet", tier: "verified", detail: "jig reading stayed red",
          graded_at: "2026-01-15T10:13:00Z",
        },
        [`${LEADER}/O1/A2`]: {
          state: "pass", tier: "verified", detail: "jig reading turned green",
          graded_at: "2026-01-15T11:06:00Z",
        },
      },
    },
  });
  const repoNoRuns = boardFirstObjective(LEADER, 5, {
    title: "No-runs fixture objective", status: "active", waiting_on: "none",
    done_check: "later record", check_by: "2026-02-05",
  });
  const repoWaiting = boardFirstObjective(LEADER, 6, {
    title: "Waiting fixture objective", status: "active", waiting_on: "run",
    done_check: "waiting record", check_by: "2026-02-06",
  });
  const repoMisc = boardFirstObjective(LEADER, 9, {
    title: "Misc checked objective", status: "active", waiting_on: "none",
    goal_id: null, quest: "misc", done_check: "misc fixture record",
  });
  // Superseded ask: a stored owner ask with a newer recorded answer.
  // The board's shared status rules suppress it (ask_superseded), so
  // the inspector must not revive it as "Needs you" from the raw ask.
  const repoSuperseded = boardFirstObjective(LEADER, 7, {
    title: "Superseded fixture objective", status: "active", waiting_on: "owner",
    signal_state: "unknown", ask: "Fixture owner ask?", asked_at: "2026-01-10T10:00:00Z",
    check_by: "2999-01-20", done_check: "superseded record",
  });
  state.objectives = [repoChecked, repoNoRuns, repoWaiting, repoMisc, repoSuperseded];
  state.attempts = [
    {
      id: `${LEADER}/O1/A1`, objective_id: `${LEADER}/O1`, leader: LEADER,
      kind: "automatic", state: "failed", run: "run-check-failed",
      created_at: "2026-01-15T10:00:00Z", updated_at: "2026-01-15T10:12:00Z",
      version: 1,
      extra: { session: "claude:session-failed-1", skill: "fixture-check", skill_version: "1.2.0" },
    },
    {
      id: `${LEADER}/O1/A2`, objective_id: `${LEADER}/O1`, leader: LEADER,
      kind: "automatic", state: "complete", run: "run-check-passed",
      created_at: "2026-01-15T11:00:00Z", updated_at: "2026-01-15T11:05:00Z",
      version: 1,
      extra: { session: "claude:session-passed-2", skill: "fixture-check", skill_version: "1.3.0" },
    },
    {
      id: `${LEADER}/O1/A3`, objective_id: `${LEADER}/O1`, leader: LEADER,
      kind: "manual", state: "failed", run: "run-check-missing-result",
      created_at: "2026-01-15T12:00:00Z", updated_at: "2026-01-15T12:03:00Z",
      version: 1,
      extra: { session: "claude:session-missing-3" },
    },
    {
      id: `${LEADER}/O6/A1`, objective_id: `${LEADER}/O6`, leader: LEADER,
      kind: "automatic", state: "pending", run: "run-check-waiting",
      created_at: "2026-01-15T12:30:00Z", updated_at: "2026-01-15T12:30:00Z",
      version: 1,
      extra: { session: "claude:session-waiting-1" },
    },
    {
      id: `${LEADER}/O9/A1`, objective_id: `${LEADER}/O9`, leader: LEADER,
      kind: "manual", state: "complete", run: "run-misc-passed",
      created_at: "2026-01-15T09:00:00Z", updated_at: "2026-01-15T09:04:00Z",
      version: 1,
      extra: { session: "claude:session-misc-1" },
    },
  ];
  state.results = [
    {
      run: "run-check-failed", leader: LEADER, revision: 1,
      received_at: "2026-01-15T10:12:30Z",
      result: {
        schema: "agent-result/1", run: "run-check-failed", status: "failed",
        summary: "Fixture check failed on the jig",
        detail: "The fixture arm missed the jig mark.",
        evidence: ["Failed run jig reading"],
        ledger: `${LEADER}/O1`,
        verified: [],
        unverified: [{ claim: "the fixture arm reaches the mark", because: "jig reading stayed red" }],
      },
    },
    {
      run: "run-check-passed", leader: LEADER, revision: 1,
      received_at: "2026-01-15T11:05:30Z",
      result: {
        schema: "agent-result/1", run: "run-check-passed", status: "complete",
        summary: "Fixture check passed on the jig",
        detail: "The fixture arm reached the mark.",
        evidence: ["Passed run jig reading"],
        // Bare ledger format: the service accepts and preserves a
        // result ledger naming the objective without its leader
        // prefix (session-label.mjs ledgerMatchesObjective) — the
        // board must read it as this objective's result, exactly
        // like the qualified `${LEADER}/O1` on the failed result.
        ledger: "O1",
        verified: [{ claim: "the fixture arm reaches the mark", failed_first: "jig reading stayed red", passes_now: "jig reading turned green" }],
        unverified: [],
      },
    },
    {
      run: "run-misc-passed", leader: LEADER, revision: 1,
      received_at: "2026-01-15T09:04:30Z",
      result: {
        schema: "agent-result/1", run: "run-misc-passed", status: "complete",
        summary: "Misc fixture check passed",
        evidence: ["Misc run jig reading"],
        ledger: `${LEADER}/O9`,
        verified: [{ claim: "the misc fixture reaches its mark", failed_first: "misc reading stayed red", passes_now: "misc reading turned green" }],
        unverified: [],
      },
    },
  ];
  state.evidence = [
    {
      id: `${LEADER}/O1/E1`, objective_id: `${LEADER}/O1`, leader: LEADER,
      kind: "evidence", body: "Failed attempt source note",
      at: "2026-01-15T10:11:00Z",
      extra: { run: "run-check-failed", attempt_id: `${LEADER}/O1/A1`, source: "fixture-source-failed" },
    },
    {
      id: `${LEADER}/O1/E2`, objective_id: `${LEADER}/O1`, leader: LEADER,
      kind: "evidence", body: "Passed attempt source note",
      at: "2026-01-15T11:04:00Z",
      extra: { run: "run-check-passed", attempt_id: `${LEADER}/O1/A2`, source: "https://example.invalid/fixture-passed" },
    },
    {
      id: `${LEADER}/O1/E3`, objective_id: `${LEADER}/O1`, leader: LEADER,
      kind: "evidence", body: "Unlinked objective note",
      at: "2026-01-15T09:30:00Z", extra: {},
    },
    // Prose-only mentions: these bodies name runs/attempts in text
    // but carry no recorded linkage fields. They belong to the
    // objective history only — never to a selected run's evidence
    // or timeline (a substring match would also conflate
    // run-check-failed-<n>-style ids sharing a prefix).
    {
      id: `${LEADER}/O1/E4`, objective_id: `${LEADER}/O1`, leader: LEADER,
      kind: "evidence",
      body: "Prose-only note naming run-check-failed and run-check-passed",
      at: "2026-01-15T09:45:00Z", extra: {},
    },
    {
      id: `${LEADER}/O1/E5`, objective_id: `${LEADER}/O1`, leader: LEADER,
      kind: "evidence",
      body: `Prose-only note naming ${LEADER}/O1/A1 and ${LEADER}/O1/A2`,
      at: "2026-01-15T09:50:00Z", extra: {},
    },
    // Recorded linkage at top level (the shape grade records
    // carry): attempt_id names the passed attempt directly.
    {
      id: `${LEADER}/O1/E6`, objective_id: `${LEADER}/O1`, leader: LEADER,
      kind: "evidence", body: "Passed top-level linked note",
      at: "2026-01-15T11:03:00Z",
      attempt_id: `${LEADER}/O1/A2`, extra: {},
    },
    // The answer that supersedes O7's stored ask (newer than asked_at).
    {
      id: `${LEADER}/O7/E1`, objective_id: `${LEADER}/O7`, leader: LEADER,
      kind: "answer", body: "Fixture owner answer",
      at: "2026-01-12T10:00:00Z", extra: {},
    },
  ];
  return state;
}

test("live board: tack.run.v1 switch failed to passed attempt by deep link; evidence, account and duration follow; no runs, waiting and unavailable explicit", { timeout: 90000 }, async () => {
  assert.equal(typeof createBoardServer, "function", "createBoardServer exported by board-server.mjs");
  const state = runFirstState();
  const put = await httpJson("PUT", `${fakeUrl}/__fake/state`, state);
  assert.equal(put.status, 200, put.text);
  const port = await freePort();
  const srv = createBoardServer({
    questUrl: fakeUrl,
    leader: LEADER,
    leaders: [
      { leader: LEADER, token: SECRET },
      { leader: JIN, token: JIN_SECRET },
    ],
    tack: true,
    host: "127.0.0.1", port,
  });
  const base = `http://127.0.0.1:${port}`;
  const objKey = encodeURIComponent(`${LEADER}::${LEADER}/O1`);
  const objUrl = (run) => `${base}/objective?leader=all&objective=${objKey}${run ? `&run=${encodeURIComponent(run)}` : ""}`;
  const runSection = (html) => {
    const m = html.match(/<section[^>]*data-route-slot="objective-run"[^>]*>([\s\S]*?)<\/section>\s*<section[^>]*data-route-slot="objective-evidence"/);
    assert.ok(m, "selected-run section present");
    return m[0];
  };
  const historySection = (html) => {
    const m = html.match(/<section[^>]*data-route-slot="objective-evidence"[^>]*>([\s\S]*?)<\/section>/);
    assert.ok(m, "objective evidence history section present");
    return m[1];
  };
  try {
    await new Promise((resolve) => srv.listen(port, "127.0.0.1", resolve));

    // --- Failed attempt first (deep link names its run).
    let r = await getPage(objUrl("run-check-failed"));
    console.log(`run-first failed attempt: status=${r.status} runHeader=${r.headers.get("x-tack-run")}`);
    assert.equal(r.status, 200, r.text.slice(0, 300));
    assert.equal(r.headers.get("x-tack-run"), "tack.run.v1", "run contract header");
    assert.ok(r.text.includes('<meta name="tack-run" content="tack.run.v1">'), "run contract meta");
    assert.ok(r.text.includes('data-tack-run="tack.run.v1"'), "run contract on shell");
    assert.equal(boardServer.TACK_RUN_CONTRACT, "tack.run.v1", "run contract export");
    assert.ok(r.text.includes("Checked fixture objective"), "objective title renders");
    // Breadcrumbs: Board > goal (focused quest) > quest > objective.
    assert.ok(/href="\/goal\?[^"]*goal=mara%3A%3Amara%2FG1[^"]*quest=mara%3A%3Amara%2FG1%2FQ1"/.test(r.text)
      || /href="\/goal\?[^"]*quest=mara%3A%3Amara%2FG1%2FQ1[^"]*goal=mara%3A%3Amara%2FG1"/.test(r.text),
    "breadcrumb links the goal page focused on the objective's quest");
    assert.ok(r.text.includes('aria-label="Breadcrumb"'), "breadcrumbs present");
    // Status and decision follow the selected (failed) attempt.
    assert.ok(r.text.includes("Decision"), "decision label present");
    assert.ok(/data-decision="failed"[^>]*>\s*Failed/.test(r.text), "failed attempt decision reads Failed");
    assert.ok(r.text.includes("Fixture check failed on the jig"), "failed run result summary renders");
    assert.ok(r.text.includes("jig reading stayed red"), "failed check detail renders");
    // Run tabs: every attempt/run, selected marked current.
    for (const run of ["run-check-failed", "run-check-passed", "run-check-missing-result"]) {
      assert.ok(r.text.includes(`run=${encodeURIComponent(run)}`), `run tab links ${run}`);
      assert.ok(r.text.includes(`data-run-tab="${run}"`), `run tab for ${run} present`);
    }
    assert.ok(/data-run-tab="run-check-failed"[^>]*aria-current="true"/.test(r.text)
      || /aria-current="true"[^>]*data-run-tab="run-check-failed"/.test(r.text),
    "failed run tab is the current one");
    // Brief carries the objective's own brief/done-check.
    assert.ok(r.text.includes("Calibrate with the fixture jig"), "brief detail renders");
    assert.ok(r.text.includes("fixture jig record passes"), "done-check brief renders");
    // Evidence follows the failed attempt only (run section).
    const failedSection = runSection(r.text);
    assert.ok(failedSection.includes('data-decision="failed"'), "selected failed run section carries its own decision");
    assert.ok(!failedSection.includes('data-decision="passed"'), "failed run section carries no passed decision");
    assert.ok(failedSection.includes("Failed attempt source note"), "failed run evidence note renders");
    assert.ok(failedSection.includes("Failed run jig reading"), "failed result evidence line renders");
    assert.ok(!failedSection.includes("Passed attempt source note"), "passed evidence does not leak into the failed run");
    assert.ok(!failedSection.includes("Passed run jig reading"), "passed result evidence does not leak into the failed run");
    // Prose-only mentions carry no recorded linkage: never the
    // selected run's evidence or timeline, on either run.
    assert.ok(!failedSection.includes("Prose-only note naming run-check-failed"), "prose-only run mention is not failed-run evidence");
    assert.ok(!failedSection.includes("Prose-only note naming"), "prose-only attempt mention is not failed-run evidence");
    assert.ok(!failedSection.includes("2026-01-15T09:45:00Z"), "prose-only mention stays out of the failed run timeline");
    assert.ok(!failedSection.includes("Passed top-level linked note"), "passed linked evidence does not leak into the failed run");
    // ...but the prose-only events stay in objective history.
    const failedHistory = historySection(r.text);
    assert.ok(failedHistory.includes("Prose-only note naming run-check-failed"), "prose-only note remains in objective history");
    assert.ok(failedHistory.includes("Unlinked objective note"), "unlinked note remains in objective history");
    assert.ok(r.text.includes("fixture-source-failed"), "cited source recorded ID renders");
    assert.ok(r.text.includes("1.2.0"), "recorded skill version for the failed attempt renders");
    // Navigable by recorded ID: the non-URL cited source links to
    // the evidence record that recorded it (stable anchor in the
    // objective evidence history), and the skill/version links to
    // the run record that recorded them — never plain code text.
    assert.ok(/<a [^>]*data-source-id="fixture-source-failed"[^>]*><code>fixture-source-failed<\/code><\/a>/.test(r.text)
      || /<a [^>]*><code>fixture-source-failed<\/code><\/a>/.test(r.text),
    "cited source ID is a link, not plain code");
    assert.ok(r.text.includes('id="evidence-mara-O1-E1"'), "evidence record carrying the source has a stable anchor");
    assert.ok(/<a [^>]*data-skill-version="1\.2\.0"[^>]*>[\s\S]*?fixture-check@1\.2\.0[\s\S]*?<\/a>/.test(r.text),
    "recorded skill version is a link by recorded ID, not plain code");
    // Execution details follow the failed attempt: account + duration.
    assert.ok(r.text.includes("claude:session-failed-1"), "failed attempt account/session renders");
    assert.ok(r.text.includes("12m"), "failed attempt duration is 12m");
    assert.ok(r.text.includes("run-check-failed"), "failed run id renders in execution details");
    // Timeline records the attempt's own events only.
    assert.ok(r.text.includes("2026-01-15T10:00:00Z"), "timeline carries the failed attempt start");
    console.log("run-first failed observed: breadcrumbs, Failed decision, failed evidence/account/duration/skill 1.2.0");

    // --- Switch to the passed attempt; evidence, account and
    // duration follow it, then reload the same deep link.
    r = await getPage(objUrl("run-check-passed"));
    assert.equal(r.status, 200, r.text.slice(0, 300));
    assert.equal(r.headers.get("x-tack-run"), "tack.run.v1", "run contract header on switch");
    assert.ok(/data-decision="passed"[^>]*>\s*Passed/.test(r.text), "passed attempt decision reads Passed");
    assert.ok(r.text.includes("Fixture check passed on the jig"), "passed run result summary renders");
    assert.ok(r.text.includes("jig reading turned green"), "passed check detail renders");
    const passedSection = runSection(r.text);
    assert.ok(passedSection.includes('data-decision="passed"'), "selected passed run section carries its own decision");
    assert.ok(!passedSection.includes('data-decision="failed"'), "passed run section carries no failed decision");
    assert.ok(passedSection.includes("Passed attempt source note"), "passed run evidence note renders");
    assert.ok(passedSection.includes("Passed run jig reading"), "passed result evidence line renders");
    assert.ok(!passedSection.includes("Failed attempt source note"), "failed evidence does not leak into the passed run");
    // The passed result's bare ledger ("O1") is this objective's
    // own under the service's comparison rule — its summary and
    // check render above, never as another objective's result.
    assert.ok(!r.text.includes("belongs to another objective"), "bare-ledger result is not refused as another objective's");
    assert.ok(!passedSection.includes("Prose-only note naming"), "prose-only mentions are not passed-run evidence");
    assert.ok(!passedSection.includes("2026-01-15T09:50:00Z"), "prose-only attempt mention stays out of the passed timeline");
    assert.ok(passedSection.includes("Passed top-level linked note"), "top-level attempt_id linkage counts as recorded linkage");
    assert.ok(r.text.includes("https://example.invalid/fixture-passed"), "passed cited source link renders");
    assert.ok(r.text.includes("1.3.0"), "recorded skill version for the passed attempt renders");
    assert.ok(/<a [^>]*data-skill-version="1\.3\.0"[^>]*>[\s\S]*?fixture-check@1\.3\.0[\s\S]*?<\/a>/.test(r.text),
    "passed recorded skill version is a link by recorded ID");
    assert.ok(!r.text.includes('data-skill-version="1.2.0"'), "failed skill version link does not leak into the passed view");
    assert.ok(r.text.includes("claude:session-passed-2"), "passed attempt account/session renders");
    assert.ok(r.text.includes("5m"), "passed attempt duration is 5m");
    assert.ok(!r.text.includes("claude:session-failed-1") || r.text.includes("claude:session-passed-2"), "passed view leads with the passed account");
    assert.ok(/data-run-tab="run-check-passed"[^>]*aria-current="true"/.test(r.text)
      || /aria-current="true"[^>]*data-run-tab="run-check-passed"/.test(r.text),
    "passed run tab is current after the switch");
    const reloaded = await getPage(objUrl("run-check-passed"));
    assert.equal(reloaded.status, 200);
    assert.ok(reloaded.text.includes("claude:session-passed-2"), "deep link reload restores the passed attempt account");
    assert.ok(/data-decision="passed"/.test(reloaded.text), "deep link reload restores the passed decision");
    console.log("run-first passed observed: switched failed->passed, evidence/account/duration follow, deep link reload stable");

    // --- Unavailable result: a resolved attempt whose stored
    // result is missing reads explicitly unavailable (with retry),
    // never a fabricated summary.
    r = await getPage(objUrl("run-check-missing-result"));
    assert.equal(r.status, 200, r.text.slice(0, 300));
    assert.ok(r.text.includes("Result unavailable"), "missing stored result is explicit");
    assert.ok(r.text.includes("run-check-missing-result"), "unavailable result names its run");
    assert.ok(!r.text.includes("Fixture check passed on the jig"), "unavailable result fabricates no passed summary");
    assert.ok(!r.text.includes("Fixture check failed on the jig"), "unavailable result borrows no other run's summary");
    assert.ok(/data-decision="unavailable"/.test(r.text), "decision reads unavailable without a stored result");
    assert.ok(r.text.includes("Retry"), "unavailable result offers retry without replaying writes");
    console.log("run-first unavailable observed: missing result explicit with retry, no fabricated summary");

    // --- Unknown run: explicit notice, latest attempt shown.
    r = await getPage(objUrl("run-nope-404"));
    assert.equal(r.status, 200);
    assert.ok(r.text.includes("run-nope-404"), "unknown run notice names the requested run");
    assert.ok(r.text.includes("not found for this objective"), "unknown run is explicit, not silently selected");
    console.log("run-first unknown-run observed: explicit notice for run-nope-404");

    // --- Waiting: a pending attempt with no result yet.
    r = await getPage(`${base}/objective?leader=${LEADER}&objective=${encodeURIComponent(`${LEADER}::${LEADER}/O6`)}`);
    assert.equal(r.status, 200, r.text.slice(0, 300));
    assert.ok(r.text.includes("Waiting fixture objective"), "waiting objective renders");
    assert.ok(/data-decision="waiting"/.test(r.text), "pending attempt decision reads waiting");
    assert.ok(r.text.includes("Waiting — no result recorded yet"), "waiting result state is explicit");
    assert.ok(r.text.includes("claude:session-waiting-1"), "waiting attempt account renders");
    console.log("run-first waiting observed: pending attempt reads waiting with no result yet");

    // --- No runs: an objective with no attempts at all.
    r = await getPage(`${base}/objective?leader=${LEADER}&objective=${encodeURIComponent(`${LEADER}::${LEADER}/O5`)}`);
    assert.equal(r.status, 200, r.text.slice(0, 300));
    assert.ok(r.text.includes("No-runs fixture objective"), "no-runs objective renders");
    assert.ok(r.text.includes("No runs recorded yet"), "no-runs state is explicit");
    assert.ok(!r.text.includes("data-run-tab="), "no run tabs without runs");
    assert.ok(!/data-decision="(passed|failed)"/.test(r.text), "no fabricated decision without runs");
    // Status follows the board/journal rules: an active objective
    // waiting on nothing reads Planned here, exactly as on the
    // board — never a hardcoded Open.
    assert.ok(r.text.includes('data-state="planned"'), "planned objective reads Planned on the inspector, matching the board");
    assert.ok(!r.text.includes('data-state="open"'), "planned objective is not mislabeled Open");
    console.log("run-first no-runs observed: explicit empty state, no tabs, no fabricated decision");

    // --- Superseded ask: the stored ask is history once a newer
    // answer is recorded. The board suppresses it (ask_superseded);
    // the inspector derives its badge through the same rules, so it
    // never revives "Needs you" from the raw stored ask.
    r = await getPage(`${base}/objective?leader=${LEADER}&objective=${encodeURIComponent(`${LEADER}::${LEADER}/O7`)}`);
    assert.equal(r.status, 200, r.text.slice(0, 300));
    assert.ok(r.text.includes("Superseded fixture objective"), "superseded-ask objective renders");
    assert.ok(!r.text.includes('data-state="needs-you"'), "superseded ask does not read Needs you on the inspector");
    assert.ok(!r.text.includes(">Needs you<"), "superseded ask badge label is not Needs you");
    assert.ok(r.text.includes('data-state="open"'), "superseded-ask objective reads Open, matching the board");
    console.log("run-first superseded observed: newer answer suppresses the stored ask on the inspector, badge Open");

    // --- Misc preserved: a goal-less objective's breadcrumbs say
    // Misc and its run still inspects normally.
    r = await getPage(`${base}/objective?leader=${LEADER}&objective=${encodeURIComponent(`${LEADER}::${LEADER}/O9`)}&run=run-misc-passed`);
    assert.equal(r.status, 200, r.text.slice(0, 300));
    assert.ok(r.text.includes("Misc checked objective"), "misc objective renders");
    assert.ok(r.text.includes("Misc"), "misc breadcrumb preserved");
    assert.ok(r.text.includes("Misc fixture check passed"), "misc run result renders");
    console.log("run-first misc observed: goal-less objective keeps Misc breadcrumb and inspects its run");

    // --- Scope: a selection outside the filter (or for a leader
    // with no grant) is explicit unavailable with no other data.
    r = await getPage(`${base}/objective?leader=${JIN}&objective=${objKey}&run=run-check-passed`);
    assert.equal(r.status, 200);
    assert.ok(r.text.includes("Unavailable"), "cross-scope objective selection is unavailable");
    assert.ok(!r.text.includes("Fixture check passed on the jig"), "cross-scope selection leaks no result");
    assert.ok(!r.text.includes("Passed attempt source note"), "cross-scope selection leaks no evidence");
    r = await getPage(`${base}/objective?objective=${encodeURIComponent("nobody::nobody/O1")}`);
    assert.equal(r.status, 200);
    assert.ok(r.text.includes("Unavailable"), "unconfigured leader's objective is unavailable");
    assert.ok(!r.text.includes("Fixture check passed on the jig"), "unconfigured leader leaks no other scope's result");
    console.log("run-first scope observed: foreign selections unavailable with no leaked result or evidence");

    // --- Goal page objective rows open the objective inspector.
    const goal = await getPage(`${base}/goal?leader=${LEADER}&goal=${encodeURIComponent(`${LEADER}::${LEADER}/G1`)}&quest=${encodeURIComponent(`${LEADER}::${LEADER}/G1/Q1`)}`);
    assert.equal(goal.status, 200, goal.text.slice(0, 300));
    assert.ok(/href="\/objective\?[^"]*objective=mara%3A%3Amara%2FO1[^"]*run=run-check-passed/.test(goal.text)
      || /href="\/objective\?[^"]*run=run-check-passed[^"]*objective=mara%3A%3Amara%2FO1/.test(goal.text),
    "goal objective row links the objective inspector at its latest run");
    console.log("run-first goal-link observed: goal row opens the objective inspector at run-check-passed");

    // --- Assets carry the run view styles; architecture records it.
    const css = await getPage(`${base}/assets/tack.css`);
    assert.equal(css.status, 200);
    assert.ok(css.text.includes(".tack-run-tab"), "run tabs styled");
    assert.ok(css.text.includes(".tack-objective-timeline"), "timeline styled");
    const { readFileSync } = await import("node:fs");
    const arch = readFileSync(path.join(ROOT, "ARCHITECTURE.md"), "utf8");
    assert.ok(arch.includes("tack.run.v1"), "ARCHITECTURE.md records the tack.run.v1 contract");
    assert.ok(arch.includes("/objective"), "ARCHITECTURE.md records the public /objective route");
    assert.ok(arch.includes("X-Tack-Run"), "ARCHITECTURE.md records the run response header");
    console.log("run-first observed: failed->passed switch + deep-link reload, evidence/account/duration follow, no-runs/waiting/unavailable explicit");
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
});

// NOT-1789: tack.knowledge.v1 — browse local sources and inspect
// what each run cited. The Knowledge page reads, per configured
// grant and with that leader's own token, the board snapshot plus
// every objective context (attempts/evidence) and stored run
// result in scope: Sources (uploaded local files plus recorded
// cited sources), Items most cited (distinct runs per cited
// source, so uploads and replays cannot inflate it), and What a
// run cited with run tabs — only the citing run's pack shows its
// recorded reference. Uploading a local file registers it under
// the chosen objective through the owner's objective update with
// the grant token, the client's Idempotency-Key and the current
// version (If-Match): a failed ingest is a structured definitive
// refusal the owner can retry, and a duplicate submission replays
// without writing twice. Private sources stay scoped to their
// leader; a foreign or unconfigured leader shows no other data.
test("live board: tack.knowledge.v1 upload a file, switch runs with per-run citations, failed ingest retry without inflating counts", { timeout: 120000 }, async () => {
  assert.equal(typeof createBoardServer, "function", "createBoardServer exported by board-server.mjs");
  const MARA_RW = { ...TOKEN, scopes: ["read:mara", "write:mara"] };
  const JIN_RW = { ...JIN_TOKEN, scopes: ["read:jin", "write:jin"] };
  const state = runFirstState();
  state.tokens = [MARA_RW, JIN_RW];
  const put = await httpJson("PUT", `${fakeUrl}/__fake/state`, state);
  assert.equal(put.status, 200, put.text);
  const port = await freePort();
  const srv = createBoardServer({
    questUrl: fakeUrl,
    leader: LEADER,
    leaders: [
      { leader: LEADER, token: SECRET },
      { leader: JIN, token: JIN_SECRET },
    ],
    tack: true,
    host: "127.0.0.1", port,
  });
  const base = `http://127.0.0.1:${port}`;
  const knowledgeUrl = (qs) => `${base}/knowledge?${qs}`;
  // The "What a run cited" pack for the selected run: from its
  // section marker to the end of the pack card. Citations are
  // asserted inside this section only — the Items table above it
  // legitimately lists every cited source at once.
  const packSection = (html) => {
    const m = html.match(/<section[^>]*data-route-slot="knowledge-pack"[^>]*>([\s\S]*?)<\/section>/);
    assert.ok(m, "knowledge run pack section present");
    return m[0];
  };
  const postIngest = async (body, headers = {}) => {
    const res = await fetch(`${base}/knowledge/ingest`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { /* keep null */ }
    return { status: res.status, body: parsed, text };
  };
  try {
    await new Promise((resolve) => srv.listen(port, "127.0.0.1", resolve));

    // --- Knowledge page: contract, Sources, Items most cited.
    let r = await getPage(knowledgeUrl(`leader=${LEADER}&run=run-check-failed`));
    console.log(`knowledge page: status=${r.status} knowledgeHeader=${r.headers.get("x-tack-knowledge")}`);
    assert.equal(r.status, 200, `knowledge page serves tack.knowledge.v1 (local-source upload, per-run citation packs, failed-ingest retry): ${r.text.slice(0, 300)}`);
    assert.equal(r.headers.get("x-tack-knowledge"), "tack.knowledge.v1", "knowledge contract header");
    assert.equal(r.headers.get("x-tack-contract"), "tack.shell.v1", "shell contract header");
    assert.ok(r.text.includes('<meta name="tack-knowledge" content="tack.knowledge.v1">'), "knowledge contract meta");
    assert.ok(r.text.includes('data-tack-knowledge="tack.knowledge.v1"'), "knowledge contract on shell");
    assert.equal(boardServer.TACK_KNOWLEDGE_CONTRACT, "tack.knowledge.v1", "knowledge contract export");
    assert.ok(r.text.includes('data-route="knowledge"'), "knowledge route landmark");
    assert.ok(r.text.includes("<h1>Knowledge</h1>"), "knowledge heading");
    assert.ok(r.text.includes("Sources"), "sources section renders");
    assert.ok(r.text.includes("Items most cited"), "most-cited section renders");
    assert.ok(r.text.includes("What a run cited"), "run pack heading renders");
    // Secondary choices (the upload panel) stay closed until invoked.
    assert.ok(!/<details[^>]*\sopen[\s>]/.test(r.text), "no details starts open");
    assert.ok(r.text.includes("tack-knowledge-upload"), "upload panel present but closed");
    assert.ok(r.text.includes("fixture-source-failed"), "recorded cited source appears");
    assert.ok(r.text.includes("1 run"), "most-cited count is one citing run");
    console.log("knowledge observed: contract headers/meta, closed upload panel, recorded sources and counts");

    // --- Switch runs: only the citing run shows its reference.
    let pack = packSection(r.text);
    assert.ok(pack.includes("fixture-source-failed"), "failed run pack shows its recorded citation");
    assert.ok(!pack.includes("example.invalid/fixture-passed"), "failed run pack does not show the passed run's citation");
    assert.ok(pack.includes('data-run-tab="run-check-failed"'), "failed run tab present");
    assert.ok(pack.includes('data-run-tab="run-check-passed"'), "passed run tab present");
    // The pack line must only claim what the records show: sources
    // recorded for the run (from its stored result), never that a
    // context pack was handed to the run before it started.
    assert.ok(pack.includes("Sources recorded for run run-check-failed"), "pack line names the recorded sources for this run");
    assert.ok(!pack.includes("handed to run"), "pack must not claim citations were handed to the run");
    assert.ok(!pack.includes("before it started"), "pack must not claim pre-start delivery unsupported by the records");
    console.log("knowledge run switch (failed): pack shows fixture-source-failed only");

    r = await getPage(knowledgeUrl(`leader=${LEADER}&run=run-check-passed`));
    assert.equal(r.status, 200, r.text.slice(0, 300));
    pack = packSection(r.text);
    assert.ok(pack.includes("example.invalid/fixture-passed"), "passed run pack shows its recorded citation");
    assert.ok(!pack.includes("fixture-source-failed"), "passed run pack does not show the failed run's citation");
    // The pack returns to the objective inspector at this exact run.
    assert.ok(/href="\/objective\?[^"]*objective=mara%3A%3Amara%2FO1[^"]*run=run-check-passed/.test(pack)
      || /href="\/objective\?[^"]*run=run-check-passed[^"]*objective=mara%3A%3Amara%2FO1/.test(pack),
    "knowledge pack links back to the objective inspector at the exact run");
    // Reload restores the same run (deep link is the state).
    const reloaded = await getPage(knowledgeUrl(`leader=${LEADER}&run=run-check-passed`));
    assert.ok(packSection(reloaded.text).includes("example.invalid/fixture-passed"), "reload restores the passed run pack");
    console.log("knowledge run switch (passed): pack shows its citation only, links to /objective at that run, reload-stable");

    // The objective inspector links back to this run's knowledge pack.
    const obj = await getPage(`${base}/objective?leader=${LEADER}&objective=${encodeURIComponent(`${LEADER}::${LEADER}/O1`)}&run=run-check-passed`);
    assert.equal(obj.status, 200, obj.text.slice(0, 300));
    assert.ok(/href="\/knowledge\?[^"]*run=run-check-passed/.test(obj.text), "objective inspector links to the knowledge pack for its run");
    console.log("knowledge observed: objective inspector returns to the exact run pack");

    // --- Failed ingest: empty file name is a definitive refusal,
    // retryable, and it changes no counts.
    let ingest = await postIngest(
      { leader: LEADER, objective_id: `${LEADER}/O1`, filename: "", size: 0 },
      { "Idempotency-Key": "knowledge-fixture-empty-1" },
    );
    console.log(`knowledge failed ingest (empty): status=${ingest.status} body=${ingest.text.slice(0, 200)}`);
    assert.equal(ingest.status, 422);
    assert.equal(ingest.body?.ok, false);
    assert.equal(ingest.body?.definitive, true, "empty ingest is definitive (nothing written, safe explicit retry)");
    r = await getPage(knowledgeUrl(`leader=${LEADER}&run=run-check-failed`));
    assert.ok(r.text.includes("fixture-source-failed"), "recorded source still listed after failed ingest");
    assert.ok(!r.text.includes("fixture-upload.csv"), "failed ingest registered no source");
    console.log("knowledge failed ingest observed: 422 definitive, counts and sources unchanged");

    // --- Oversize ingest fails definitively too; retrying the
    // same idempotency key with a corrected size succeeds once.
    ingest = await postIngest(
      { leader: LEADER, objective_id: `${LEADER}/O1`, filename: "fixture-upload.csv", size: 100 * 1024 * 1024 + 1 },
      { "Idempotency-Key": "knowledge-fixture-upload-1" },
    );
    assert.equal(ingest.status, 422, ingest.text);
    assert.equal(ingest.body?.definitive, true, "oversize ingest is definitive");
    ingest = await postIngest(
      { leader: LEADER, objective_id: `${LEADER}/O1`, filename: "fixture-upload.csv", size: 1234 },
      { "Idempotency-Key": "knowledge-fixture-upload-1" },
    );
    console.log(`knowledge ingest retry: status=${ingest.status} body=${ingest.text.slice(0, 200)}`);
    assert.equal(ingest.status, 200, ingest.text);
    assert.equal(ingest.body?.ok, true);
    assert.equal(ingest.body?.source?.name, "fixture-upload.csv");
    assert.equal(ingest.body?.source?.leader, LEADER);

    // Duplicate submission (same key, same body) replays without a
    // second write: the source is listed exactly once and the
    // citation counts do not move.
    const dup = await postIngest(
      { leader: LEADER, objective_id: `${LEADER}/O1`, filename: "fixture-upload.csv", size: 1234 },
      { "Idempotency-Key": "knowledge-fixture-upload-1" },
    );
    assert.equal(dup.status, 200, dup.text);
    r = await getPage(knowledgeUrl(`leader=${LEADER}&run=run-check-failed`));
    assert.equal(r.status, 200, r.text.slice(0, 300));
    const sourceCardCount = (r.text.match(/data-source-name="fixture-upload\.csv"/g) || []).length;
    assert.equal(sourceCardCount, 1, "uploaded source listed exactly once after retry + duplicate");
    assert.ok(r.text.includes("fixture-source-failed"), "recorded citation still listed");
    // An upload is a source, not a citation: no run pack claims it
    // and Items most cited still counts the failed source once.
    pack = packSection(r.text);
    assert.ok(!pack.includes("fixture-upload.csv"), "no run claims the upload as a citation");
    assert.ok(r.text.includes("1 run"), "citation counts unchanged by upload/replay");
    console.log("knowledge upload observed: retry succeeds once, duplicate replays, source listed once, counts uninflated");

    // --- Concurrent uploads: two writers registering distinct files
    // against the same objective at the same time must both succeed
    // and both survive readback. Neither may receive success while
    // its registration was overwritten by the other's replacement
    // knowledge_uploads array.
    const concurrent = await Promise.all([
      postIngest(
        { leader: LEADER, objective_id: `${LEADER}/O1`, filename: "fixture-concurrent-a.csv", size: 111 },
        { "Idempotency-Key": "knowledge-fixture-concurrent-a" },
      ),
      postIngest(
        { leader: LEADER, objective_id: `${LEADER}/O1`, filename: "fixture-concurrent-b.csv", size: 222 },
        { "Idempotency-Key": "knowledge-fixture-concurrent-b" },
      ),
    ]);
    for (const c of concurrent) {
      assert.equal(c.status, 200, c.text);
      assert.equal(c.body?.ok, true, c.text);
    }
    r = await getPage(knowledgeUrl(`leader=${LEADER}&run=run-check-failed`));
    assert.equal(r.status, 200, r.text.slice(0, 300));
    for (const name of ["fixture-concurrent-a.csv", "fixture-concurrent-b.csv"]) {
      const n = (r.text.match(new RegExp(`data-source-name="${name.replace(/\./g, "\\.")}"`, "g")) || []).length;
      assert.equal(n, 1, `${name} listed exactly once after concurrent uploads`);
    }
    assert.ok(r.text.includes("1 run"), "citation counts unchanged by concurrent uploads");
    console.log("knowledge concurrent uploads observed: both registrations succeed and survive readback exactly once");

    // --- Zero-byte upload: a known size of 0 renders as "0 bytes",
    // never as unknown size.
    const emptyFile = await postIngest(
      { leader: LEADER, objective_id: `${LEADER}/O1`, filename: "fixture-empty.csv", size: 0 },
      { "Idempotency-Key": "knowledge-fixture-zero-byte-1" },
    );
    assert.equal(emptyFile.status, 200, emptyFile.text);
    assert.equal(emptyFile.body?.source?.size, 0, emptyFile.text);
    r = await getPage(knowledgeUrl(`leader=${LEADER}&run=run-check-failed`));
    assert.equal(r.status, 200, r.text.slice(0, 300));
    const emptyCard = r.text.match(/data-source-name="fixture-empty\.csv"[\s\S]*?<\/article>/)?.[0] || "";
    assert.ok(emptyCard.includes("0 bytes"), "zero-byte upload renders its known size as 0 bytes");
    assert.ok(!emptyCard.includes("size unknown"), "zero-byte upload is not rendered as unknown size");
    assert.ok(!r.text.includes("size unknown"), "no uploaded source on the page has unknown size");
    console.log("knowledge zero-byte observed: 0-byte upload renders 0 bytes, not size unknown");

    // Filename uniqueness is local to the selected objective.
    const second = await postIngest(
      { leader: LEADER, objective_id: `${LEADER}/O5`, filename: "fixture-upload.csv", size: 5678 },
      { "Idempotency-Key": "knowledge-fixture-upload-o5" },
    );
    assert.equal(second.status, 200, second.text);
    r = await getPage(knowledgeUrl(`leader=${LEADER}&run=run-check-failed`));
    assert.equal(r.status, 200);
    const cards = r.text.match(/<article [^>]*data-source-name="fixture-upload\.csv"[^>]*>.*?<\/article>/gs) || [];
    assert.equal(cards.length, 2, "one registration per objective for the same filename");
    assert.ok(cards.some((card) => card.includes("Checked fixture objective") && card.includes("1234 bytes")));
    assert.ok(cards.some((card) => card.includes("No-runs fixture objective") && card.includes("5678 bytes")));
    assert.ok(!packSection(r.text).includes("fixture-upload.csv"));
    console.log("knowledge observed: same filename listed once each under O1 and O5");

    // --- Scope: another leader's knowledge never leaks into this
    // scope, and an unconfigured leader is explicit unavailable.
    r = await getPage(knowledgeUrl(`leader=${JIN}&run=run-check-failed`));
    assert.equal(r.status, 200, r.text.slice(0, 300));
    assert.ok(!r.text.includes("fixture-source-failed"), "jin scope shows no mara citations");
    assert.ok(!r.text.includes("fixture-upload.csv"), "jin scope shows no mara uploads");
    assert.ok(!packSection(r.text).includes("fixture-source-failed"), "jin pack shows no mara citation");
    r = await getPage(knowledgeUrl("leader=nobody&run=run-check-failed"));
    assert.equal(r.status, 200);
    assert.ok(r.text.includes("Unavailable"), "unconfigured leader is unavailable");
    assert.ok(!r.text.includes("fixture-source-failed"), "unconfigured leader leaks no mara citations");
    assert.ok(!r.text.includes("fixture-upload.csv"), "unconfigured leader leaks no mara uploads");
    console.log("knowledge scope observed: foreign/unconfigured leaders unavailable with no source leak");

    // --- Assets carry the knowledge styles; architecture records it.
    const css = await getPage(`${base}/assets/tack.css`);
    assert.equal(css.status, 200);
    assert.ok(css.text.includes(".tack-knowledge-upload-form"), "knowledge upload form styled");
    assert.ok(css.text.includes(".tack-knowledge-pack"), "knowledge pack styled");
    const { readFileSync } = await import("node:fs");
    const arch = readFileSync(path.join(ROOT, "ARCHITECTURE.md"), "utf8");
    assert.ok(arch.includes("tack.knowledge.v1"), "ARCHITECTURE.md records the tack.knowledge.v1 contract");
    assert.ok(arch.includes("/knowledge"), "ARCHITECTURE.md records the public /knowledge route");
    assert.ok(arch.includes("X-Tack-Knowledge"), "ARCHITECTURE.md records the knowledge response header");
    console.log("knowledge observed: upload + per-run packs, failed ingest retryable without inflation, scope sealed");
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
});

// NOT-1786: tack.review.v1 — resolve Needs you beside Stuck and
// Finished. The Review page reads scoped boards server-side per
// grant: Needs-you decisions first (answer / change / defer an ask
// in place, secondary choices closed until invoked), Stuck with its
// reason and a retry, Finished with its check evidence. Writes go
// through the owner's scoped objective answer/ask operations with
// that leader's grant token and a stale-ask guard: a refused answer
// stays actionable (definitive refusal, retry succeeds once),
// a confirmed answer survives reload and updates the selected
// leader's counts, and a stale decision form cannot modify a new
// ask. State is seeded as repo records (no scripted board
// override), so the fake generates the board from the same records
// the writes mutate — reload readback is the real counterpart.
test("live board: tack.review.v1 needs-you beside stuck and finished; refused answer retries once, stale decision cannot modify a new ask", { timeout: 120000 }, async () => {
  assert.equal(typeof createBoardServer, "function", "createBoardServer exported by board-server.mjs");
  // Real counterpart: the installed quest service in serve mode
  // (fake mode stubs answer/ask with 501). Seed it through its own
  // owner API, then point the live Node board at it.
  const MARA_RW_SECRET = "qs-fixture-review-mara";
  const JIN_RW_SECRET = "qs-fixture-review-jin";
  const scratch = mkdtempSync(path.join(tmpdir(), "tack-review-"));
  const tokenFile = path.join(scratch, "tokens.json");
  writeFileSync(tokenFile, JSON.stringify([
    { id: "tok-review-admin", secret: "qs-fixture-review-admin", leader: null, label: "review admin", scopes: ["admin"], session: null, run: null, revoked: false, version: 1 },
    { id: "tok-review-mara", secret: MARA_RW_SECRET, leader: LEADER, label: "mara review writer", scopes: ["read:mara", "write:mara"], session: "claude:review-fixture-1", run: null, revoked: false, version: 1 },
    { id: "tok-review-jin", secret: JIN_RW_SECRET, leader: JIN, label: "jin review writer", scopes: ["read:jin", "write:jin"], session: "claude:review-fixture-2", run: null, revoked: false, version: 1 },
  ]));
  const servePort = await freePort();
  const serveUrl = `http://127.0.0.1:${servePort}`;
  const serveChild = spawnNodeBin("bin/quest-service.mjs", [
    "serve", "--host", "127.0.0.1", "--port", String(servePort),
    "--db", path.join(scratch, "quest.db"), "--token-file", tokenFile,
  ]);
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      const ready = await fetch(`${serveUrl}/v1/leaders/${LEADER}/board`);
      console.log(`review serve ready: status=${ready.status}`);
      break;
    } catch (e) {
      if (attempt === 19) throw e;
      await new Promise((r2) => setTimeout(r2, 250));
    }
  }
  let idemN = 0;
  const serveJson = async (method, pathName, body, { token = MARA_RW_SECRET, ifMatch = null } = {}) => {
    const headers = { "Content-Type": "application/json", Authorization: `Bearer ${token}` };
    if (method !== "GET") headers["Idempotency-Key"] = `review-seed-${++idemN}`;
    if (ifMatch !== null) headers["If-Match"] = String(ifMatch);
    const res = await fetch(`${serveUrl}${pathName}`, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { /* keep null */ }
    return { status: res.status, body: parsed, text };
  };
  const seedGoal = async (leader, token, title) => {
    const r = await serveJson("POST", `/v1/leaders/${leader}/goals`, {
      title, why: "Review fixture goal", owner_quote: "fixture review seeding", source: "live-board test",
    }, { token });
    assert.equal(r.status, 201, r.text);
    return r.body.id;
  };
  const seedQuest = async (leader, token, goalId, title) => {
    const r = await serveJson("POST", `/v1/leaders/${leader}/quests`, { goal_id: goalId, title }, { token });
    assert.equal(r.status, 201, r.text);
    return r.body.id;
  };
  const seedObjective = async (leader, token, body) => {
    const r = await serveJson("POST", `/v1/leaders/${leader}/objectives`, { form: "new", ...body }, { token });
    assert.equal(r.status, 201, r.text);
    return r.body;
  };
  const seedAsk = async (leader, token, objective, ask) => {
    const r = await serveJson("POST", `/v1/leaders/${leader}/objectives/${objective.id}/ask`,
      { ask }, { token, ifMatch: objective.version });
    assert.equal(r.status, 200, r.text);
    return r.body;
  };
  const maraGoal = await seedGoal(LEADER, MARA_RW_SECRET, "Mara review goal");
  const maraQ1 = await seedQuest(LEADER, MARA_RW_SECRET, maraGoal, "Mara review quest");
  const maraQ2 = await seedQuest(LEADER, MARA_RW_SECRET, maraGoal, "Mara stuck quest");
  const jinGoal = await seedGoal(JIN, JIN_RW_SECRET, "Jin review goal");
  const jinQ1 = await seedQuest(JIN, JIN_RW_SECRET, jinGoal, "Jin review quest");
  const askSeed = async (leader, token, goalId, quest, n, title, ask) => {
    const created = await seedObjective(leader, token, {
      id: `${leader}/O${n}`, title, goal_id: goalId, quest,
      check_by: "2999-02-01", done_check: "fixture record",
    });
    return seedAsk(leader, token, created, ask);
  };
  await askSeed(LEADER, MARA_RW_SECRET, maraGoal, maraQ1, 2, "Ask fixture objective", "Mara board ask?");
  await askSeed(LEADER, MARA_RW_SECRET, maraGoal, maraQ1, 5, "Defer fixture objective", "Defer fixture ask?");
  await askSeed(LEADER, MARA_RW_SECRET, maraGoal, maraQ1, 6, "Change fixture objective", "Change fixture ask?");
  await askSeed(LEADER, MARA_RW_SECRET, maraGoal, maraQ1, 7, "Stale fixture objective", "Stale fixture ask?");
  await askSeed(JIN, JIN_RW_SECRET, jinGoal, jinQ1, 2, "Jin ask fixture objective", "Jin board ask?");
  const doneCreated = await seedObjective(LEADER, MARA_RW_SECRET, {
    id: `${LEADER}/O3`, title: "Done fixture objective", goal_id: maraGoal, quest: maraQ1,
    check_by: "2999-02-01", done_check: "fixture record passes", status: "done",
  });
  const ev = await serveJson("POST", `/v1/leaders/${LEADER}/objectives/${doneCreated.id}/evidence`,
    { body: "Fixture jig record verified" }, { token: MARA_RW_SECRET, ifMatch: doneCreated.version });
  assert.equal(ev.status, 200, ev.text);
  // Repair round 3: six more evidence lines on O3 (seven total).
  // The Finished render must show every recorded line — or mark
  // any omission explicitly — never silently stop after five.
  for (let ln = 2; ln <= 7; ln++) {
    const ctxNow = await serveJson("GET", `/v1/leaders/${LEADER}/objectives/${doneCreated.id}/context`, undefined, { token: MARA_RW_SECRET });
    assert.equal(ctxNow.status, 200, ctxNow.text);
    const evRow = await serveJson("POST", `/v1/leaders/${LEADER}/objectives/${doneCreated.id}/evidence`,
      { body: `Fixture jig evidence line 0${ln}` }, { token: MARA_RW_SECRET, ifMatch: ctxNow.body.objective.version });
    assert.equal(evRow.status, 200, evRow.text);
  }

  const stuckCreated = await seedObjective(LEADER, MARA_RW_SECRET, {
    id: `${LEADER}/O4`, title: "Stuck fixture objective", goal_id: maraGoal, quest: maraQ2,
    check_by: "2999-02-01", done_check: "stuck record",
  });
  const stuckNow = await serveJson("POST", `/v1/leaders/${LEADER}/objectives/${stuckCreated.id}/update`,
    { waiting_on: "run" }, { token: MARA_RW_SECRET, ifMatch: stuckCreated.version });
  assert.equal(stuckNow.status, 200, stuckNow.text);
  // Bulk Finished seed (repair round 2): 30 done objectives across
  // six quests (five each, the per-quest Finished render cap), each
  // with its own recorded evidence line. With the O3 done objective
  // the Finished section renders 31 items — past the old 25-item
  // evidence-read limit — so every rendered item must carry its
  // evidence or an explicit omission, never silence.
  for (let qi = 0; qi < 6; qi++) {
    const bulkQuest = await seedQuest(LEADER, MARA_RW_SECRET, maraGoal, `Mara bulk finished quest ${qi + 1}`);
    for (let oi = 0; oi < 5; oi++) {
      const n = qi * 5 + oi + 1;
      const created = await seedObjective(LEADER, MARA_RW_SECRET, {
        id: `${LEADER}/O${9 + n}`, title: `Bulk done fixture objective ${String(n).padStart(2, "0")}`,
        goal_id: maraGoal, quest: bulkQuest,
        check_by: "2999-02-01", done_check: `bulk fixture record ${String(n).padStart(2, "0")} passes`, status: "done",
      });
      const evRow = await serveJson("POST", `/v1/leaders/${LEADER}/objectives/${created.id}/evidence`,
        { body: `Fixture bulk evidence ${String(n).padStart(2, "0")}` }, { token: MARA_RW_SECRET, ifMatch: created.version });
      assert.equal(evRow.status, 200, evRow.text);
    }
  }
  console.log(`review seed observed: serve goals/quests/objectives created; mara asks O2/O5/O6/O7, done O3 with evidence, stuck O4, 30 bulk done with evidence`);
  const port = await freePort();
  const srv = createBoardServer({
    questUrl: serveUrl,
    leader: LEADER,
    leaders: [
      { leader: LEADER, token: MARA_RW_SECRET },
      { leader: JIN, token: JIN_RW_SECRET },
    ],
    tack: true,
    host: "127.0.0.1", port,
  });
  const base = `http://127.0.0.1:${port}`;
  const postReview = async (body, headers = {}) => {
    const res = await fetch(`${base}/review/answer`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { /* keep null */ }
    return { status: res.status, body: parsed, text };
  };
  const upstreamContext = async (leader, id, secret) => {
    const r = await httpJson("GET", `${serveUrl}/v1/leaders/${leader}/objectives/${id}/context`, undefined, secret);
    assert.equal(r.status, 200, r.text);
    return r.body;
  };
  const sectionOf = (html, slot) => {
    const m = html.match(new RegExp(`<section[^>]*data-route-slot="${slot}"[^>]*>([\\s\\S]*?)</section>`));
    assert.ok(m, `review section ${slot} present`);
    return m[1];
  };
  try {
    await new Promise((resolve) => srv.listen(port, "127.0.0.1", resolve));

    // --- Review page for the selected leader: Needs you first,
    // then Stuck, then Finished, under the tack.review.v1 contract.
    let r = await getPage(`${base}/review?leader=${LEADER}`);
    console.log(`review page: status=${r.status} reviewHeader=${r.headers.get("x-tack-review")}`);
    assert.equal(r.status, 200, r.text.slice(0, 300));
    assert.equal(r.headers.get("x-tack-review"), "tack.review.v1", "review contract header");
    assert.ok(r.text.includes('<meta name="tack-review" content="tack.review.v1">'), "review contract meta");
    assert.ok(r.text.includes('data-tack-review="tack.review.v1"'), "review contract on shell");
    assert.equal(boardServer.TACK_REVIEW_CONTRACT, "tack.review.v1", "review contract export");
    const needs = sectionOf(r.text, "review-needs");
    const stuck = sectionOf(r.text, "review-stuck");
    const finished = sectionOf(r.text, "review-finished");
    assert.ok(r.text.indexOf('data-route-slot="review-needs"') < r.text.indexOf('data-route-slot="review-stuck"')
      && r.text.indexOf('data-route-slot="review-stuck"') < r.text.indexOf('data-route-slot="review-finished"'),
    "Needs you decisions come first, beside Stuck and Finished");
    // Selected leader's counts: four mara asks pending.
    assert.ok(/Needs you[\s\S]*?>\s*4\s*</.test(needs) || needs.includes("4"), "needs count badge reads 4 for mara");
    assert.ok(needs.includes("Mara board ask?"), "needs section carries the ask text");
    assert.ok(needs.includes("Ask fixture objective"), "needs section carries the objective label");
    assert.ok(needs.includes('data-ask="Mara board ask?"'), "answer form pins the ask it was rendered for (stale guard)");
    assert.ok(needs.includes("tack-review-answer-form"), "in-place answer form present");
    assert.ok(needs.includes('value="answer"') && needs.includes('value="change"') && needs.includes('value="defer"'),
      "answer, change and defer are offered in place");
    assert.ok(/<details[^>]*class="tack-review-item"/.test(needs), "each ask decision sits in a details item");
    assert.ok(!/<details[^>]*class="tack-review-item"[^>]*\sopen[\s>]/.test(needs), "secondary choices stay closed until invoked");
    assert.ok(/href="\/objective\?[^"]*objective=mara%3A%3Amara%2FO2/.test(needs), "each ask reopens its objective");
    assert.ok(!needs.includes("Jin board ask?"), "selected-leader review leaks no other scope's ask");
    // Stuck beside it, with reason and retry.
    assert.ok(stuck.includes("Stuck fixture objective"), "stuck section carries the stuck objective");
    assert.ok(stuck.includes("waiting on a run with no live signal"), "stuck shows its reason");
    assert.ok(/href="\/review\?[^"]*leader=mara[^"]*">Retry/.test(stuck), "stuck offers a retry refresh");
    // Finished with check evidence.
    assert.ok(finished.includes("Done fixture objective"), "finished section carries the done objective");
    assert.ok(finished.includes("fixture record passes"), "finished shows the done check");
    assert.ok(finished.includes("Fixture jig record verified"), "finished shows recorded check evidence");
    // Repair round 3: all seven recorded evidence lines on O3 are
    // shown — the render no longer silently stops after five.
    for (let ln = 2; ln <= 7; ln++) {
      assert.ok(finished.includes(`Fixture jig evidence line 0${ln}`), `finished evidence past the old five-line slice is shown: line ${ln}`);
    }
    assert.ok(/href="\/objective\?[^"]*objective=mara%3A%3Amara%2FO3/.test(finished), "finished reopens its objective");
    // Every rendered Finished item past the old 25-item evidence
    // read limit keeps its recorded evidence — no silent omission.
    for (let n = 1; n <= 30; n++) {
      const line = `Fixture bulk evidence ${String(n).padStart(2, "0")}`;
      assert.ok(finished.includes(line), `finished evidence beyond the 25-item limit is read: ${line}`);
    }
    assert.ok(!finished.includes("Check evidence unavailable"), "no finished item's evidence is silently omitted or failed here");
    // Board nav gains Review with scope preserved.
    const board = await getPage(`${base}/tack?leader=${LEADER}`);
    assert.ok(/href="\/review\?[^"]*leader=mara/.test(board.text), "Board nav carries Review for the selected leader");
    console.log("review observed: Needs you first (4, closed in-place forms), Stuck with reason+retry, Finished with check evidence");

    // --- All leaders: both scopes render, counts follow scope.
    r = await getPage(`${base}/review?leader=all`);
    assert.equal(r.status, 200, r.text.slice(0, 300));
    assert.ok(r.text.includes("Jin board ask?"), "all-leaders review carries jin's ask under jin");
    assert.ok(r.text.includes("Mara board ask?"), "all-leaders review carries mara's ask under mara");
    // Unconfigured leader: explicit unavailable, no leak.
    r = await getPage(`${base}/review?leader=nobody`);
    assert.equal(r.status, 200);
    assert.ok(r.text.includes("not authorized"), "unconfigured leader reads unavailable on review");
    assert.ok(!r.text.includes("Mara board ask?"), "unconfigured leader leaks no other scope's ask");
    console.log("review scope observed: all-leaders sections coexist; unconfigured leader unavailable with no leak");

    // --- A refused answer stays actionable: a multiline answer is
    // definitively refused upstream (nothing stored), then the
    // retry under a fresh key succeeds exactly once.
    let w = await postReview({
      leader: LEADER, objective_id: `${LEADER}/O2`, mode: "answer",
      answer: "first line\nsecond line", ask: "Mara board ask?",
    }, { "Idempotency-Key": "review-refused-1" });
    console.log(`review refused: status=${w.status} definitive=${w.body?.definitive} code=${w.body?.code} error=${w.body?.error}`);
    assert.equal(w.body?.ok, false, w.text);
    assert.equal(w.body?.definitive, true, "upstream refusal is definitive: the form stays actionable for retry");
    let ctx = await upstreamContext(LEADER, `${LEADER}/O2`, MARA_RW_SECRET);
    assert.equal(ctx.objective.ask, "Mara board ask?", "refused answer stored nothing: ask stands");
    assert.equal((ctx.answers || []).length, 0, "refused answer recorded no answer event");
    w = await postReview({
      leader: LEADER, objective_id: `${LEADER}/O2`, mode: "answer",
      answer: "Use the matte fixture finish", ask: "Mara board ask?",
    }, { "Idempotency-Key": "review-retry-1" });
    console.log(`review retry: status=${w.status} ok=${w.body?.ok}`);
    assert.equal(w.status, 200, w.text);
    assert.equal(w.body?.ok, true, "retry after definitive refusal succeeds");
    // Duplicate submission under the same key replays the recorded
    // success instead of writing twice.
    const dupe = await postReview({
      leader: LEADER, objective_id: `${LEADER}/O2`, mode: "answer",
      answer: "Use the matte fixture finish", ask: "Mara board ask?",
    }, { "Idempotency-Key": "review-retry-1" });
    assert.equal(dupe.body?.ok, true, "duplicate submission replays the recorded success");
    ctx = await upstreamContext(LEADER, `${LEADER}/O2`, MARA_RW_SECRET);
    assert.equal((ctx.answers || []).length, 1, "exactly one answer recorded after retry + duplicate");
    assert.equal(ctx.answers[0].body, "Use the matte fixture finish", "recorded answer is the retried text");
    assert.ok(!ctx.objective.ask, "answered ask is cleared upstream");
    // Survives reload and updates the selected leader's counts.
    r = await getPage(`${base}/review?leader=${LEADER}`);
    const needsAfter = sectionOf(r.text, "review-needs");
    assert.ok(!needsAfter.includes("Mara board ask?"), "answered ask leaves Needs you after reload");
    assert.ok(needsAfter.includes("Defer fixture ask?"), "unanswered asks remain after reload");
    assert.ok(/Needs you[\s\S]*?>\s*3\s*</.test(needsAfter) || needsAfter.includes(">3<"), "needs count drops 4 -> 3 for the selected leader after reload");
    console.log("review retry observed: refused (nothing stored) -> retry succeeded once, duplicate replayed, reload shows 3 needs");

    // --- Defer and change in place.
    w = await postReview({
      leader: LEADER, objective_id: `${LEADER}/O5`, mode: "defer",
      answer: "Decide next week", ask: "Defer fixture ask?",
    }, { "Idempotency-Key": "review-defer-1" });
    assert.equal(w.body?.ok, true, w.text);
    ctx = await upstreamContext(LEADER, `${LEADER}/O5`, MARA_RW_SECRET);
    assert.equal((ctx.answers || []).length, 1, "defer records exactly one answer upstream");
    assert.equal(ctx.answers[0].extra?.deferred, true, "defer is recorded as deferred upstream");
    w = await postReview({
      leader: LEADER, objective_id: `${LEADER}/O6`, mode: "change",
      answer: "Changed fixture ask?", ask: "Change fixture ask?",
    }, { "Idempotency-Key": "review-change-1" });
    assert.equal(w.body?.ok, true, w.text);
    ctx = await upstreamContext(LEADER, `${LEADER}/O6`, MARA_RW_SECRET);
    assert.equal(ctx.objective.ask, "Changed fixture ask?", "change rewrites the ask in place upstream");
    assert.equal(ctx.objective.waiting_on, "owner", "changed ask still waits on the owner");
    console.log("review defer/change observed: deferred answer recorded; changed ask waits on owner with new wording");

    // --- A stale decision cannot modify a new ask. The rendered
    // form for O7 pins "Stale fixture ask?"; upstream the ask is
    // answered and a new ask raised. Submitting the stale form
    // must be definitively refused and leave the new ask intact.
    const directWrite = async (verb, body, key) => {
      const before = await upstreamContext(LEADER, `${LEADER}/O7`, MARA_RW_SECRET);
      const res = await fetch(`${serveUrl}/v1/leaders/${LEADER}/objectives/${LEADER}/O7/${verb}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${MARA_RW_SECRET}`,
          "Idempotency-Key": key,
          "If-Match": String(before.objective.version),
        },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      return { status: res.status, text };
    };
    const direct = await directWrite("answer", { body: "Direct fixture answer" }, "review-direct-answer-1");
    assert.equal(direct.status, 200, direct.text);
    const reask = await directWrite("ask", { ask: "Brand new fixture ask?" }, "review-direct-ask-1");
    assert.equal(reask.status, 200, reask.text);
    w = await postReview({
      leader: LEADER, objective_id: `${LEADER}/O7`, mode: "answer",
      answer: "Stale decision text", ask: "Stale fixture ask?",
    }, { "Idempotency-Key": "review-stale-1" });
    console.log(`review stale: status=${w.status} definitive=${w.body?.definitive} code=${w.body?.code}`);
    assert.equal(w.body?.ok, false, w.text);
    assert.equal(w.body?.definitive, true, "stale decision is a definitive refusal, nothing written");
    assert.equal(w.body?.code, "stale_ask", "stale refusal names the stale ask");
    ctx = await upstreamContext(LEADER, `${LEADER}/O7`, MARA_RW_SECRET);
    assert.equal(ctx.objective.ask, "Brand new fixture ask?", "stale decision did not modify the new ask");
    assert.equal((ctx.answers || []).length, 1, "stale decision recorded no answer (only the direct one)");
    // Recovery: reload shows the new ask actionable, and answering
    // it through the board succeeds.
    r = await getPage(`${base}/review?leader=${LEADER}`);
    assert.ok(sectionOf(r.text, "review-needs").includes("Brand new fixture ask?"), "reload shows the new ask in Needs you");
    w = await postReview({
      leader: LEADER, objective_id: `${LEADER}/O7`, mode: "answer",
      answer: "Fresh fixture answer", ask: "Brand new fixture ask?",
    }, { "Idempotency-Key": "review-stale-recovery-1" });
    assert.equal(w.body?.ok, true, w.text);
    ctx = await upstreamContext(LEADER, `${LEADER}/O7`, MARA_RW_SECRET);
    assert.equal((ctx.answers || []).length, 2, "fresh answer recorded after reload recovery");
    console.log("review stale observed: stale form refused (stale_ask, new ask intact); reload recovery answers the new ask");

    // --- Repair round 3: the form pins the ask INSTANCE by a value
    // that changes for EVERY ask instance, not only its wording or
    // its whole-second asked_at stamp. O8's ask is answered upstream
    // and re-raised with identical wording IMMEDIATELY (no wait for
    // the next second): the new instance may carry the very same
    // asked_at second, but its objective version has moved, so the
    // old form (same text, old asked_at, old version) must still
    // refuse stale_ask and leave the new ask untouched, while the
    // reloaded form (new version) answers it.
    const o8Created = await seedObjective(LEADER, MARA_RW_SECRET, {
      id: `${LEADER}/O8`, title: "Repeated ask fixture objective", goal_id: maraGoal, quest: maraQ1,
      check_by: "2999-02-01", done_check: "repeated ask fixture record",
    });
    await seedAsk(LEADER, MARA_RW_SECRET, o8Created, "Repeated fixture ask?");
    let o8Ctx = await upstreamContext(LEADER, `${LEADER}/O8`, MARA_RW_SECRET);
    const o8FirstAskedAt = o8Ctx.objective.asked_at;
    const o8FirstVersion = o8Ctx.objective.version;
    assert.ok(o8FirstAskedAt, "seeded ask carries its recorded asked_at");
    assert.ok(o8FirstVersion !== null && o8FirstVersion !== undefined, "seeded ask carries its objective version");
    r = await getPage(`${base}/review?leader=${LEADER}`);
    const o8Needs = sectionOf(r.text, "review-needs");
    const o8Form = o8Needs.match(new RegExp(`<form class="tack-review-answer-form"[^>]*data-objective="mara/O8"[^>]*>`));
    assert.ok(o8Form, "O8 in-place form rendered");
    assert.ok(o8Form[0].includes(`data-ask-at="${o8FirstAskedAt}"`), "form pins the ask instance by its recorded asked_at, not only its wording");
    assert.ok(o8Form[0].includes(`data-ask-version="${o8FirstVersion}"`), "form pins the ask instance by its objective version, which changes for every ask instance");
    // Answer upstream and re-raise the identical wording with NO
    // wait for a new wall-clock second: asked_at (whole-second
    // precision) may collide with the first instance's stamp, but
    // the version must move.
    const o8Write = async (verb, body, key) => {
      const before = await upstreamContext(LEADER, `${LEADER}/O8`, MARA_RW_SECRET);
      const res = await fetch(`${serveUrl}/v1/leaders/${LEADER}/objectives/${LEADER}/O8/${verb}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${MARA_RW_SECRET}`,
          "Idempotency-Key": key,
          "If-Match": String(before.objective.version),
        },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      assert.equal(res.status, 200, text);
      return text;
    };
    await o8Write("answer", { body: "Direct repeated-ask answer" }, "review-o8-direct-answer-1");
    await o8Write("ask", { ask: "Repeated fixture ask?" }, "review-o8-direct-ask-1");
    o8Ctx = await upstreamContext(LEADER, `${LEADER}/O8`, MARA_RW_SECRET);
    const o8SecondAskedAt = o8Ctx.objective.asked_at;
    const o8SecondVersion = o8Ctx.objective.version;
    assert.ok(o8SecondAskedAt, "re-raised identical ask carries a recorded asked_at");
    assert.ok(o8SecondVersion !== o8FirstVersion, "re-raised identical ask is a new instance (new objective version)");
    // The stale form: identical wording, superseded asked_at AND
    // superseded objective version. Even when the re-raise landed
    // in the same wall-clock second (same asked_at), the version
    // pin alone must refuse it.
    w = await postReview({
      leader: LEADER, objective_id: `${LEADER}/O8`, mode: "answer",
      answer: "Stale repeated-ask decision", ask: "Repeated fixture ask?", ask_at: o8FirstAskedAt, ask_version: String(o8FirstVersion),
    }, { "Idempotency-Key": "review-o8-stale-1" });
    console.log(`review o8 stale-same-wording: status=${w.status} definitive=${w.body?.definitive} code=${w.body?.code} sameSecond=${o8SecondAskedAt === o8FirstAskedAt}`);
    assert.equal(w.body?.ok, false, w.text);
    assert.equal(w.body?.definitive, true, "same-wording stale decision is a definitive refusal");
    assert.equal(w.body?.code, "stale_ask", "same-wording stale decision refused by ask instance, not wording");
    o8Ctx = await upstreamContext(LEADER, `${LEADER}/O8`, MARA_RW_SECRET);
    assert.equal(o8Ctx.objective.ask, "Repeated fixture ask?", "stale same-wording decision did not modify the new ask");
    assert.equal((o8Ctx.answers || []).length, 1, "stale same-wording decision recorded no answer (only the direct one)");
    assert.equal(o8Ctx.objective.asked_at, o8SecondAskedAt, "new ask instance untouched by the stale decision");
    assert.equal(o8Ctx.objective.version, o8SecondVersion, "stale decision did not bump the new ask instance");
    // Recovery: the reloaded form pins the new instance and answers.
    r = await getPage(`${base}/review?leader=${LEADER}`);
    const o8NeedsAfter = sectionOf(r.text, "review-needs");
    assert.ok(o8NeedsAfter.includes(`data-ask-at="${o8SecondAskedAt}"`), "reload pins the new ask instance by asked_at");
    assert.ok(o8NeedsAfter.includes(`data-ask-version="${o8SecondVersion}"`), "reload pins the new ask instance by objective version");
    w = await postReview({
      leader: LEADER, objective_id: `${LEADER}/O8`, mode: "answer",
      answer: "Fresh repeated-ask answer", ask: "Repeated fixture ask?", ask_at: o8SecondAskedAt, ask_version: String(o8SecondVersion),
    }, { "Idempotency-Key": "review-o8-recovery-1" });
    assert.equal(w.body?.ok, true, w.text);
    o8Ctx = await upstreamContext(LEADER, `${LEADER}/O8`, MARA_RW_SECRET);
    assert.equal((o8Ctx.answers || []).length, 2, "fresh answer recorded for the new ask instance after reload");
    console.log(`review o8 observed: identical-wording re-ask refused stale by version pin (sameSecond=${o8SecondAskedAt === o8FirstAskedAt}); reload recovery answers the new instance`);

    // --- Foreign leader write refused definitively, nothing stored.
    w = await postReview({
      leader: "nobody", objective_id: "nobody/O2", mode: "answer",
      answer: "Foreign fixture answer", ask: "Mara board ask?",
    }, { "Idempotency-Key": "review-foreign-1" });
    assert.equal(w.body?.ok, false, w.text);
    assert.equal(w.body?.definitive, true, "unconfigured leader write is definitively refused");
    // Without --tack the review surface does not exist.
    const plainPort = await freePort();
    const plain = createBoardServer({ questUrl: serveUrl, leader: LEADER, host: "127.0.0.1", port: plainPort });
    try {
      await new Promise((resolve) => plain.listen(plainPort, "127.0.0.1", resolve));
      const off = await getPage(`http://127.0.0.1:${plainPort}/review`);
      assert.equal(off.status, 404, "without --tack /review is unavailable");
    } finally {
      await new Promise((resolve) => plain.close(resolve));
    }
    // Assets carry the review handler/styles; architecture records it.
    const js = await getPage(`${base}/assets/tack.js`);
    assert.ok(js.text.includes("/review/answer"), "review answers post to the board server");
    assert.ok(js.text.includes("tack-review-answer-form"), "review answer protection wired in tack.js");
    assert.ok(js.text.includes("ask_at"), "review and board answer forms send the pinned ask instance (ask_at) with the decision");
    assert.ok(js.text.includes("ask_version"), "review and board answer forms send the pinned ask instance version (ask_version) with the decision");
    const css = await getPage(`${base}/assets/tack.css`);
    assert.ok(css.text.includes(".tack-review"), "review styles scoped in tack.css");
    const { readFileSync } = await import("node:fs");
    const arch = readFileSync(path.join(ROOT, "ARCHITECTURE.md"), "utf8");
    assert.ok(arch.includes("tack.review.v1"), "ARCHITECTURE.md records the tack.review.v1 contract");
    assert.ok(arch.includes("/review"), "ARCHITECTURE.md records the public /review route");
    assert.ok(arch.includes("X-Tack-Review"), "ARCHITECTURE.md records the review response header");
    console.log("review observed: refused->retry once + reload counts, defer/change recorded, stale refused with recovery, foreign refused");
  } finally {
    serveChild.kill("SIGTERM");
    await new Promise((resolve) => srv.close(resolve));
  }
});

// NOT-1786 repair round 2: snapshot-command mode serves ONE
// leader's snapshot. GET /review?leader=<other> must return the
// explicit unavailable state for the requested leader — never
// render the loaded snapshot under its actual leader as if that
// were the requested scope. Snapshot-mode Finished items carry no
// objective-context evidence reads, so their evidence absence is
// explicit per item, and the snapshot ask form pins its recorded
// asked_at like the live form.
test("live board: tack.review.v1 snapshot-command mode rejects a requested leader outside the snapshot", { timeout: 60000 }, async () => {
  assert.equal(typeof createBoardServer, "function", "createBoardServer exported by board-server.mjs");
  const port = await freePort();
  const srv = createBoardServer({
    snapshotCmd: `bash ${path.join(ROOT, "tests", "fixtures", "snapshot-review-cmd.sh")}`,
    tack: true,
    host: "127.0.0.1", port,
  });
  const base = `http://127.0.0.1:${port}`;
  try {
    await new Promise((resolve) => srv.listen(port, "127.0.0.1", resolve));
    // Foreign requested leader: explicit unavailable, no snapshot
    // items, no answer form.
    let r = await getPage(`${base}/review?leader=jin`);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("x-tack-review"), "tack.review.v1", "review contract header on the unavailable state");
    assert.ok(r.text.includes("not authorized"), "foreign leader reads unavailable on snapshot-mode review");
    assert.ok(r.text.includes('data-leader="jin"'), "unavailable section names the requested leader");
    assert.ok(r.text.includes('data-unavailable="true"'), "foreign leader section is explicitly unavailable");
    assert.ok(!r.text.includes("Snapshot fixture ask?"), "foreign leader sees none of the snapshot's asks");
    assert.ok(!r.text.includes("tack-review-answer-form"), "foreign leader gets no answer form");
    assert.ok(!r.text.includes("Snapshot done fixture objective"), "foreign leader sees none of the snapshot's finished items");
    console.log("review snapshot-leader observed: /review?leader=jin unavailable with no snapshot items or forms");
    // Positive controls: the snapshot leader's own scope, the
    // unscoped read, and leader=all all render the one snapshot.
    for (const query of [`leader=${LEADER}`, "", "leader=all"]) {
      r = await getPage(`${base}/review${query ? `?${query}` : ""}`);
      assert.equal(r.status, 200, query);
      assert.equal(r.headers.get("x-tack-review"), "tack.review.v1", `review contract header (${query})`);
      assert.ok(r.text.includes('data-available="true"'), `snapshot renders available (${query || "unscoped"})`);
      assert.ok(r.text.includes("Snapshot fixture ask?"), `snapshot ask renders (${query || "unscoped"})`);
      assert.ok(r.text.includes('data-ask-at="2026-01-02T03:04:05.000Z"'), "snapshot ask form pins its recorded asked_at");
      assert.ok(r.text.includes('data-ask-version="2"'), "snapshot ask form pins its recorded objective version");
      assert.ok(r.text.includes("Snapshot done fixture objective"), `snapshot finished item renders (${query || "unscoped"})`);
      assert.ok(r.text.includes("Check evidence unavailable"), "snapshot-mode finished evidence absence is explicit per item, never silent");
      assert.ok(!r.text.includes("not authorized"), `snapshot leader is not refused (${query || "unscoped"})`);
    }
    console.log("review snapshot-leader observed: snapshot leader, unscoped and all reads render the snapshot; finished evidence explicitly unavailable");
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
});

// NOT-1792: tack.leaders.v1 — switch projects from Leaders. The
// Leaders page lists every configured leader (the box leader list)
// as a project card with its purpose, Needs-you / running / goals /
// routines counts and goal group chips, read server-side per grant.
// "Show on board" opens that project's filtered board and the
// Review link its scoped review; returning to All restores both
// projects on board, review and this page. A missing leader (expired
// grant or unconfigured name) is an explicit unavailable card with
// retry and no other scope's data. State is seeded as scripted
// boards + routine records on the real fake counterpart.
function leadersState({ jinRevoked = false, maraDiagnostics = false } = {}) {
  const maraRunning = boardFirstObjective(LEADER, 1, {
    title: "Mara leaders running objective", status: "active",
    waiting_on: "run", signal_state: "running",
  });
  const maraAsk = boardFirstObjective(LEADER, 2, {
    title: "Mara leaders ask objective", status: "waiting",
    waiting_on: "owner", signal_state: "unknown",
    ask: "Mara leaders ask?", asked_at: "2026-01-15T12:00:00-08:00",
  });
  const jinAsk = boardFirstObjective(JIN, 1, {
    title: "Jin leaders ask objective", status: "waiting",
    waiting_on: "owner", signal_state: "unknown",
    ask: "Jin leaders ask?", asked_at: "2026-01-15T12:00:00-08:00",
  });
  const boardFor = (leader, goals, diagnostics) => ({
    schema: "quest-board-snapshot/1",
    generated_at: "2026-01-15T12:00:00Z",
    title: `${leader} leaders board`,
    leader,
    goals,
    ...(diagnostics ? { diagnostics } : {}),
  });
  return {
    tokens: [TOKEN, { ...JIN_TOKEN, revoked: jinRevoked }],
    boards: {
      [LEADER]: boardFor(LEADER, [
        {
          id: `${LEADER}/G1`, title: "Mara leaders goal", state: "active",
          why: "Mara leaders fixture purpose", done_when: "Mara leaders fixture done",
          objectives: [maraRunning, maraAsk],
          quests: [boardFirstQuest(LEADER, 1, "Mara leaders quest")],
          done: [],
        },
        {
          id: `${LEADER}/G2`, title: "Mara second leaders goal", state: "active",
          done_when: "Mara second leaders fixture done",
          objectives: [], quests: [], done: [],
        },
      ], maraDiagnostics
        ? [{ code: "objective_events_unreadable", objective_id: `${LEADER}/O9` }]
        : null),
      [JIN]: boardFor(JIN, [
        {
          id: `${JIN}/G1`, title: "Jin leaders goal", state: "active",
          why: "Jin leaders fixture purpose", done_when: "Jin leaders fixture done",
          objectives: [jinAsk],
          quests: [boardFirstQuest(JIN, 1, "Jin leaders quest")],
          done: [],
        },
      ]),
    },
    routines: [{
      id: "leaders-check", leader: LEADER, title: "Mara leaders fixture check",
      label: null, schedule: "daily 06:00", timezone: "America/Los_Angeles",
      instructions: "Run the mara leaders fixture check.",
      enabled: true, hosted_scheduler: false,
      goal_id: `${LEADER}/G1`, quest: `${LEADER}/G1/Q1`, no_goal_reason: null,
      action_class: "internal", done_tier: "verified",
      done_check: "the check run is verified by a stored result",
      owner: `leader:${LEADER}`, created_at: "2026-01-15T05:00:00-08:00",
      last_fired_at: null, last_objective_id: null, version: 1,
      extra: { enabled_at: "2026-01-15T05:00:00-08:00" },
    }],
  };
}

test("live board: tack.leaders.v1 two projects open distinct board and review filters, missing leader unavailable, All restores both", { timeout: 60000 }, async () => {
  assert.equal(typeof createBoardServer, "function", "createBoardServer exported by board-server.mjs");
  const port = await freePort();
  const srv = createBoardServer({
    questUrl: fakeUrl,
    leader: LEADER,
    leaders: [
      { leader: LEADER, token: SECRET },
      { leader: JIN, token: JIN_SECRET },
    ],
    tack: true,
    actionCmd: `bash ${path.join(ROOT, "tests", "fixtures", "action-cmd.sh")}`,
    host: "127.0.0.1", port,
  });
  const base = `http://127.0.0.1:${port}`;
  const cardOf = (html, leader) => {
    const m = html.match(new RegExp(`<section class="tack-card tack-leader-card" data-leader="${leader}"[\\s\\S]*?</section>`));
    assert.ok(m, `leaders card for ${leader} present`);
    return m[0];
  };
  const hrefOf = (html, text) => {
    const m = html.match(new RegExp(`<a[^>]*href="([^"]+)"[^>]*>${text}</a>`));
    assert.ok(m, `link "${text}" present`);
    return m[1].replace(/&amp;/g, "&");
  };
  try {
    await new Promise((resolve) => srv.listen(port, "127.0.0.1", resolve));
    let put = await httpJson("PUT", `${fakeUrl}/__fake/state`, leadersState());
    assert.equal(put.status, 200, put.text);

    // --- Leaders page, All leaders: two distinct project cards.
    let r = await getPage(`${base}/leaders?leader=all`);
    console.log(`leaders page: status=${r.status} leadersHeader=${r.headers.get("x-tack-leaders")} scopeHeader=${r.headers.get("x-tack-scope")}`);
    assert.equal(r.status, 200, r.text.slice(0, 300));
    assert.equal(r.headers.get("x-tack-leaders"), "tack.leaders.v1", "leaders contract header");
    assert.equal(r.headers.get("x-tack-contract"), "tack.shell.v1");
    assert.equal(r.headers.get("x-tack-scope"), "tack.scope.v1");
    assert.ok(r.text.includes('<meta name="tack-leaders" content="tack.leaders.v1">'), "leaders contract meta");
    assert.ok(r.text.includes('data-tack-leaders="tack.leaders.v1"'), "leaders contract on shell");
    assert.ok(r.text.includes('data-route="leaders"'), "leaders route landmark");
    assert.equal(boardServer.TACK_LEADERS_CONTRACT, "tack.leaders.v1", "leaders contract export");
    assert.ok(r.text.includes('<option value="all" selected>All leaders</option>'), "shared selector present with All selected");
    assert.ok(!/<details[^>]*\sopen[\s>]/.test(r.text), "secondary choices stay closed until invoked");

    const maraCard = cardOf(r.text, LEADER);
    assert.ok(/data-available="true"/.test(maraCard), "mara card marked available");
    assert.ok(!maraCard.includes("Partial data") && !/data-partial="true"/.test(maraCard), "clean mara card carries no partial-data marker");
    assert.ok(maraCard.includes("Mara leaders fixture purpose"), "mara card carries its purpose");
    assert.ok(/Needs you[\s\S]*?<strong>1<\/strong>/.test(maraCard), "mara card Needs you count 1");
    assert.ok(/Running[\s\S]*?<strong>1<\/strong>/.test(maraCard), "mara card running count 1");
    assert.ok(/Goals[\s\S]*?<strong>2<\/strong>/.test(maraCard), "mara card goals count 2");
    assert.ok(/Routines[\s\S]*?<strong>1<\/strong>/.test(maraCard), "mara card routines count 1");
    assert.ok(maraCard.includes('data-goal-key="mara::mara/G1"') && maraCard.includes("Mara leaders goal"), "mara goal group chip links its goal");
    assert.ok(maraCard.includes('data-goal-key="mara::mara/G2"') && maraCard.includes("Mara second leaders goal"), "mara second goal group chip present");
    assert.ok(!maraCard.includes("Jin leaders fixture purpose"), "mara card leaks no jin purpose");
    const maraBoardHref = hrefOf(maraCard, "Show on board");
    const maraReviewHref = hrefOf(maraCard, "Review");
    assert.ok(/^\/tack\?[^"]*leader=mara/.test(maraBoardHref), `mara Show on board opens her filtered board: ${maraBoardHref}`);
    assert.ok(/^\/review\?[^"]*leader=mara/.test(maraReviewHref), `mara Review opens her scoped review: ${maraReviewHref}`);

    const jinCard = cardOf(r.text, JIN);
    assert.ok(/data-available="true"/.test(jinCard), "jin card marked available");
    assert.ok(jinCard.includes("Jin leaders fixture purpose"), "jin card carries its purpose");
    assert.ok(/Needs you[\s\S]*?<strong>1<\/strong>/.test(jinCard), "jin card Needs you count 1");
    assert.ok(/Running[\s\S]*?<strong>0<\/strong>/.test(jinCard), "jin card running count 0");
    assert.ok(/Goals[\s\S]*?<strong>1<\/strong>/.test(jinCard), "jin card goals count 1");
    assert.ok(/Routines[\s\S]*?<strong>0<\/strong>/.test(jinCard), "jin card routines count 0");
    assert.ok(jinCard.includes('data-goal-key="jin::jin/G1"') && jinCard.includes("Jin leaders goal"), "jin goal group chip links its goal");
    assert.ok(!jinCard.includes("Mara leaders fixture purpose"), "jin card leaks no mara purpose");
    const jinBoardHref = hrefOf(jinCard, "Show on board");
    const jinReviewHref = hrefOf(jinCard, "Review");
    assert.ok(/^\/tack\?[^"]*leader=jin/.test(jinBoardHref), `jin Show on board opens his filtered board: ${jinBoardHref}`);
    assert.ok(/^\/review\?[^"]*leader=jin/.test(jinReviewHref), `jin Review opens his scoped review: ${jinReviewHref}`);
    console.log(`leaders all observed: mara board=${maraBoardHref} review=${maraReviewHref}; jin board=${jinBoardHref} review=${jinReviewHref}`);

    // --- The two projects open distinct board and review filters.
    r = await getPage(`${base}${maraBoardHref}`);
    assert.equal(r.status, 200);
    assert.ok(r.text.includes("Mara leaders goal"), "mara Show on board renders mara's goal");
    assert.ok(!r.text.includes("Jin leaders goal"), "mara board leaks no jin goal");
    r = await getPage(`${base}${jinBoardHref}`);
    assert.equal(r.status, 200);
    assert.ok(r.text.includes("Jin leaders goal"), "jin Show on board renders jin's goal");
    assert.ok(!r.text.includes("Mara leaders goal"), "jin board leaks no mara goal");
    r = await getPage(`${base}${jinReviewHref}`);
    assert.equal(r.status, 200);
    assert.ok(r.text.includes("Jin leaders ask?"), "jin scoped review carries jin's ask");
    assert.ok(!r.text.includes("Mara leaders ask?"), "jin review leaks no mara ask");
    r = await getPage(`${base}${maraReviewHref}`);
    assert.equal(r.status, 200);
    assert.ok(r.text.includes("Mara leaders ask?"), "mara scoped review carries mara's ask");
    assert.ok(!r.text.includes("Jin leaders ask?"), "mara review leaks no jin ask");
    console.log("leaders distinct observed: each Show on board / Review opens only its own project");

    // --- Returning to All restores both, on board, review and here.
    r = await getPage(`${base}/tack?leader=all`);
    assert.ok(r.text.includes("Mara leaders goal") && r.text.includes("Jin leaders goal"), "All board restores both projects");
    assert.ok(/href="\/leaders\?[^"]*leader=all/.test(r.text), "Board nav gains Leaders with scope preserved");
    r = await getPage(`${base}/review?leader=all`);
    assert.ok(r.text.includes("Mara leaders ask?") && r.text.includes("Jin leaders ask?"), "All review restores both projects");
    r = await getPage(`${base}/leaders?leader=all`);
    assert.ok(cardOf(r.text, LEADER).includes("Mara leaders fixture purpose")
      && cardOf(r.text, JIN).includes("Jin leaders fixture purpose"), "All leaders restores both cards");
    console.log("leaders all-restore observed: board, review and leaders page all show both projects again");

    // --- A missing leader (expired grant) is marked unavailable:
    // explicit card with retry, healthy project intact, no leak.
    put = await httpJson("PUT", `${fakeUrl}/__fake/state`, leadersState({ jinRevoked: true }));
    assert.equal(put.status, 200, put.text);
    r = await getPage(`${base}/leaders?leader=all`);
    console.log(`leaders expired-jin: status=${r.status} unavailable=${/data-unavailable="true"/.test(r.text)}`);
    assert.equal(r.status, 200, "one expired grant degrades to a card, not a whole-page failure");
    assert.ok(r.text.includes("Partial data: 1 of 2 leaders unavailable"), "partial data explicit at top");
    const jinDown = cardOf(r.text, JIN);
    assert.ok(/data-unavailable="true"/.test(jinDown), "missing leader card is marked unavailable");
    assert.ok(jinDown.includes("Unavailable"), "unavailable stated explicitly on the card");
    assert.ok(/href="\/leaders\?leader=all"[^>]*>Retry — refresh/.test(jinDown), "unavailable card offers a refresh retry preserving scope");
    assert.ok(!jinDown.includes("Jin leaders fixture purpose") && !jinDown.includes("Jin leaders goal"), "unavailable card shows no jin data");
    assert.ok(!jinDown.includes("Show on board"), "unavailable card offers no board switch into a missing project");
    const maraOk = cardOf(r.text, LEADER);
    assert.ok(maraOk.includes("Mara leaders fixture purpose"), "healthy project card intact beside the unavailable one");

    // Selecting the missing leader alone, and an unconfigured
    // leader, are likewise explicit unavailable cards — never
    // another scope's data substituted.
    r = await getPage(`${base}/leaders?leader=jin`);
    assert.equal(r.status, 200);
    assert.ok(/data-leader="jin"[^>]*data-unavailable="true"/.test(r.text), "missing leader alone is unavailable");
    assert.ok(!r.text.includes("Mara leaders fixture purpose"), "unavailable scope never falls back to another leader's data");
    r = await getPage(`${base}/leaders?leader=nobody`);
    assert.equal(r.status, 200);
    assert.ok(/data-leader="nobody"[^>]*data-unavailable="true"/.test(r.text), "unconfigured leader is marked unavailable, not leaked");
    assert.ok(!r.text.includes("Mara leaders fixture purpose") && !r.text.includes("Jin leaders fixture purpose"), "unconfigured leader leaks no project's data");
    console.log("leaders unavailable observed: expired jin and unconfigured leader marked unavailable with retry, no scope leak");

    // Restore the grant and refresh: jin's card recovers.
    put = await httpJson("PUT", `${fakeUrl}/__fake/state`, leadersState());
    assert.equal(put.status, 200, put.text);
    r = await getPage(`${base}/leaders?leader=all`);
    assert.equal(r.status, 200);
    assert.ok(!/data-unavailable="true"/.test(r.text), "restored grant no longer unavailable");
    assert.ok(cardOf(r.text, JIN).includes("Jin leaders fixture purpose"), "restored leader's card reads again after refresh");
    console.log("leaders restored observed: jin card available again after grant restore + refresh");

    // --- Partial snapshot diagnostics surface ON the affected
    // card: mara's board read carries an unreadable-record
    // diagnostic, so her definitive-looking counts are qualified
    // as partial on her card (with a refresh retry), while jin's
    // clean card stays unmarked. Clearing the diagnostic and
    // refreshing removes the marker.
    put = await httpJson("PUT", `${fakeUrl}/__fake/state`, leadersState({ maraDiagnostics: true }));
    assert.equal(put.status, 200, put.text);
    r = await getPage(`${base}/leaders?leader=all`);
    assert.equal(r.status, 200);
    const maraPartial = cardOf(r.text, LEADER);
    console.log(`leaders mara-diagnostics: partial=${/data-partial="true"/.test(maraPartial)} diagnostics=${(maraPartial.match(/data-diagnostics="(\d+)"/) || [])[1] || "none"}`);
    assert.ok(/data-available="true"/.test(maraPartial), "partial mara card still renders its available data");
    assert.ok(/data-partial="true"/.test(maraPartial), "diagnostic mara card is marked partial");
    assert.ok(/data-diagnostics="1"/.test(maraPartial), "diagnostic mara card carries the unreadable-record count");
    assert.ok(maraPartial.includes("Partial data: 1 record could not be read in full"), "partial-data diagnostic stated explicitly on the affected card");
    assert.ok(maraPartial.includes("counts on this card may be incomplete"), "card counts are qualified as possibly incomplete, not definitive");
    assert.ok(/href="\/leaders\?leader=all"[^>]*>Retry — refresh/.test(maraPartial), "partial card offers a refresh retry preserving scope");
    assert.ok(/Needs you[\s\S]*?<strong>1<\/strong>/.test(maraPartial), "partial mara card still shows its readable counts, qualified");
    const jinClean = cardOf(r.text, JIN);
    assert.ok(!jinClean.includes("Partial data") && !/data-partial="true"/.test(jinClean), "clean jin card is not marked partial by mara's diagnostic");
    console.log("leaders partial observed: mara card marked partial with qualified counts and retry; jin card clean");
    put = await httpJson("PUT", `${fakeUrl}/__fake/state`, leadersState());
    assert.equal(put.status, 200, put.text);
    r = await getPage(`${base}/leaders?leader=all`);
    assert.ok(!cardOf(r.text, LEADER).includes("Partial data"), "cleared diagnostic no longer marks mara's card partial after refresh");
    console.log("leaders partial-recovery observed: diagnostic cleared, mara card clean again after refresh");

    // Without --tack the surface stays unavailable.
    const plainLeaders = await getPage(`${pageUrl}/leaders`);
    assert.equal(plainLeaders.status, 404, "without --tack /leaders is unavailable");

    // Assets carry the leaders styles; architecture records it.
    const css = await getPage(`${base}/assets/tack.css`);
    assert.ok(css.text.includes(".tack-leader-card"), "leaders styles scoped in tack.css");
    const { readFileSync } = await import("node:fs");
    const arch = readFileSync(path.join(ROOT, "ARCHITECTURE.md"), "utf8");
    assert.ok(arch.includes("tack.leaders.v1"), "ARCHITECTURE.md records the tack.leaders.v1 contract");
    assert.ok(arch.includes("/leaders"), "ARCHITECTURE.md records the public /leaders route");
    assert.ok(arch.includes("X-Tack-Leaders"), "ARCHITECTURE.md records the leaders response header");
    console.log("leaders observed: two projects distinct on board+review, missing leader unavailable with recovery, All restores both");
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
});

// Snapshot-command mode serves ONE leader's snapshot: the Leaders
// page renders that leader's card (routines and any unrecorded
// purpose explicitly unavailable, never fabricated zeros), and a
// ?leader= filter naming anyone else degrades to the explicit
// unavailable card — never the snapshot rendered under a foreign
// scope (mirrors tack.review.v1 snapshot mode).
test("live board: tack.leaders.v1 snapshot-command mode rejects a requested leader outside the snapshot", { timeout: 60000 }, async () => {
  assert.equal(typeof createBoardServer, "function", "createBoardServer exported by board-server.mjs");
  const port = await freePort();
  const srv = createBoardServer({
    snapshotCmd: `bash ${path.join(ROOT, "tests", "fixtures", "snapshot-review-cmd.sh")}`,
    tack: true,
    host: "127.0.0.1", port,
  });
  const base = `http://127.0.0.1:${port}`;
  try {
    await new Promise((resolve) => srv.listen(port, "127.0.0.1", resolve));
    let r = await getPage(`${base}/leaders?leader=jin`);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("x-tack-leaders"), "tack.leaders.v1", "leaders contract header on the unavailable state");
    assert.ok(r.text.includes("not authorized"), "foreign leader reads unavailable on snapshot-mode leaders");
    assert.ok(r.text.includes('data-leader="jin"'), "unavailable card names the requested leader");
    assert.ok(r.text.includes('data-unavailable="true"'), "foreign leader card is explicitly unavailable");
    assert.ok(!r.text.includes('data-available="true"'), "foreign leader gets no available project card");
    assert.ok(!r.text.includes("Show on board"), "foreign leader gets no board switch");
    assert.ok(!r.text.includes("Ship the demo robot"), "foreign leader sees none of the snapshot's goals");
    console.log("leaders snapshot-leader observed: /leaders?leader=jin unavailable with no snapshot card or goals");
    for (const query of [`leader=${LEADER}`, "", "leader=all"]) {
      r = await getPage(`${base}/leaders${query ? `?${query}` : ""}`);
      assert.equal(r.status, 200, query);
      assert.equal(r.headers.get("x-tack-leaders"), "tack.leaders.v1", `leaders contract header (${query})`);
      assert.ok(r.text.includes('data-available="true"'), `snapshot renders available (${query || "unscoped"})`);
      assert.ok(r.text.includes("Ship the demo robot"), `snapshot goal chip renders (${query || "unscoped"})`);
      assert.ok(r.text.includes("No purpose recorded"), "unrecorded purpose is explicit, never fabricated");
      assert.ok(r.text.includes("Routines unavailable"), "snapshot-mode routines absence is explicit, never a fabricated zero");
      assert.ok(!r.text.includes("not authorized"), `snapshot leader is not refused (${query || "unscoped"})`);
    }
    console.log("leaders snapshot-leader observed: snapshot leader, unscoped and all reads render the card; purpose/routines absence explicit");
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
});

// NOT-1791: tack.skills.v1 — inspect skill groups and adopt a version
// for future runs through the live Node board. A stub quest service
// stands in for the installed owner API (scoped GET
// /v1/leaders/{l}/skills plus import/adopt/undo writes): the board
// reads and writes server-side with the scoped grant's own token,
// the in-flight pin never moves, unknown stats stay "Unknown", a
// stale adopt is a definitive refusal, and an unavailable read is
// explicit with recovery — never another leader's skills.
test("live board: tack.skills.v1 import, compare, adopt, reload and undo keeps in-flight pin", { timeout: 60000 }, async () => {
  const bodyV1 = "Review the fixture.\nReport one finding.";
  const bodyV2 = "Review the fixture.\nCheck the evidence.\nReport one finding.";
  const bodyV3 = "Review the fixture.\nCheck the evidence twice.\nReport one finding.\nName the risk.\nCite the line.";
  let skill = {
    id: "fixture-review", leader: "mara", title: "Fixture review",
    group: "Review", tools: ["grep", "diff"], leaders: ["mara", "jin"],
    current: { version: 2, body: bodyV2 }, proposed: null,
    versions: [{ version: 1, body: bodyV1 }, { version: 2, body: bodyV2 }],
    stats: { uses: 12, worked: 9, misfired: null },
    pinned: { version: 2, run_id: "run-fixture-1" }, can_undo: false,
  };
  let previousCurrent = null;
  let skillsDown = false;
  let importPosts = 0;
  const recorded = [];
  const idem = new Map();
  const clone = (v) => JSON.parse(JSON.stringify(v));
  const port = await freePort();
  const stub = createHttpServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    let reqBody = null;
    try { reqBody = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch { reqBody = {}; }
    recorded.push({
      method: req.method, url: req.url,
      auth: req.headers.authorization || "", idem: req.headers["idempotency-key"] || "",
    });
    const parts = String(req.url || "").split(/[/?]/).filter(Boolean).map(decodeURIComponent);
    const leader = parts[2] || "";
    const tail = parts.slice(3);
    const sendJson = (status, obj) => {
      res.statusCode = status;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(obj));
    };
    if (leader !== "mara") { sendJson(404, {}); return; }
    if (req.method === "GET" && tail.length === 1 && tail[0] === "skills") {
      if (skillsDown) { sendJson(503, { message: "skills unavailable in stub" }); return; }
      sendJson(200, {
        leader: "mara", revision: 5,
        groups: [{ name: "Review", tools: ["grep", "diff"], leaders: ["mara", "jin"] }],
        items: [clone(skill), {
          id: "jin-secret-skill", leader: "jin", title: "Jin leaked skill",
          group: "Review", current: { version: 1, body: "leaked" },
        }],
      });
      return;
    }
    if (req.method === "POST" && tail.length === 2 && tail[0] === "skills" && tail[1] === "import") {
      const key = req.headers["idempotency-key"] || "";
      if (key && idem.has(key)) { sendJson(idem.get(key).status, idem.get(key).body); return; }
      importPosts += 1;
      skill.proposed = { version: skill.current.version + 1, body: String(reqBody.body || "") };
      const stored = { status: 201, body: { skill: clone(skill) } };
      if (key) idem.set(key, stored);
      sendJson(stored.status, stored.body);
      return;
    }
    if (req.method === "POST" && tail.length === 3 && tail[0] === "skills" && tail[2] === "adopt") {
      const key = req.headers["idempotency-key"] || "";
      if (key && idem.has(key)) { sendJson(idem.get(key).status, idem.get(key).body); return; }
      if (!skill.proposed) { sendJson(409, { code: "nothing_proposed", message: "no proposed version to adopt", field: "version" }); return; }
      if (reqBody.version !== undefined && Number(reqBody.version) !== skill.proposed.version) {
        sendJson(409, { code: "version_conflict", message: "proposed version changed — reload and compare again", field: "version" });
        return;
      }
      previousCurrent = skill.current;
      skill.versions.push(clone(skill.proposed));
      skill.current = skill.proposed;
      skill.proposed = null;
      skill.can_undo = true;
      const stored = { status: 200, body: { skill: clone(skill) } };
      if (key) idem.set(key, stored);
      sendJson(stored.status, stored.body);
      return;
    }
    if (req.method === "POST" && tail.length === 3 && tail[0] === "skills" && tail[2] === "undo") {
      if (!skill.can_undo || !previousCurrent) {
        sendJson(409, { code: "nothing_to_undo", message: "no adoption to undo", field: "version" });
        return;
      }
      skill.proposed = skill.current;
      skill.current = previousCurrent;
      previousCurrent = null;
      skill.can_undo = false;
      sendJson(200, { skill: clone(skill) });
      return;
    }
    sendJson(404, {});
  });
  const boardPort = await freePort();
  const srv = typeof createBoardServer === "function"
    ? createBoardServer({
      questUrl: `http://127.0.0.1:${port}`,
      leader: "mara",
      leaders: [
        { leader: "mara", token: "qs-fixture-skills-stub-mara" },
        { leader: "jin", token: "qs-fixture-skills-stub-jin" },
      ],
      tack: true, host: "127.0.0.1", port: boardPort,
    })
    : null;
  const plainPort = await freePort();
  const plainSrv = typeof createBoardServer === "function"
    ? createBoardServer({
      questUrl: `http://127.0.0.1:${port}`, leader: "mara", questToken: "qs-fixture-skills-stub-mara",
      tack: false, host: "127.0.0.1", port: plainPort,
    })
    : null;
  try {
    await new Promise((resolve) => stub.listen(port, "127.0.0.1", resolve));
    assert.ok(srv, "createBoardServer exported by board-server.mjs");
    await new Promise((resolve) => srv.listen(boardPort, "127.0.0.1", resolve));
    if (plainSrv) await new Promise((resolve) => plainSrv.listen(plainPort, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${boardPort}`;
    const postBoard = async (p, body, headers = {}) => {
      const res = await fetch(base + p, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      let parsed = null;
      try { parsed = JSON.parse(text); } catch { /* keep null */ }
      return { status: res.status, headers: res.headers, body: parsed, text };
    };
    const skillsPage = async (qs = "") => getPage(`${base}/skills?leader=mara${qs}`);

    // --- Initial read: group, tools, assigned leaders, stats with
    // misfired unknown, in-flight pin, next-run selection, closed
    // import/detail surfaces, and no jin skill leaked into mara.
    let r = await skillsPage();
    console.log(`skills initial: status=${r.status} header=${r.headers.get("x-tack-skills")} pinnedV2=${r.text.includes("pinned to v2")} unknownMisfired=${/Misfired[^<]*Unknown/.test(r.text)}`);
    assert.equal(r.status, 200, "skills page renders");
    assert.equal(r.headers.get("x-tack-skills"), "tack.skills.v1", "skills contract header");
    assert.ok(r.text.includes('<meta name="tack-skills" content="tack.skills.v1">'), "skills contract meta");
    assert.ok(r.text.includes('data-route="skills"'), "skills route landmark");
    assert.ok(r.text.includes("Fixture review"), "seeded skill renders");
    assert.ok(r.text.includes("Review"), "skill group renders");
    assert.ok(r.text.includes("grep") && r.text.includes("diff"), "group tools render");
    assert.ok(/Uses[^<]*12/.test(r.text), "known uses count renders");
    assert.ok(/Worked[^<]*9/.test(r.text), "known worked count renders");
    assert.ok(/Misfired[^<]*Unknown/.test(r.text), "unknown misfired stays Unknown, never 0");
    assert.ok(r.text.includes("In-flight run pinned to v2"), "in-flight pin shown");
    assert.ok(r.text.includes("run-fixture-1"), "pinned run named");
    assert.ok(r.text.includes("Next runs use v2"), "next-run selection is current v2 before adoption");
    assert.ok(r.text.includes('id="tack-skill-import"'), "local import surface present");
    assert.ok(!/<details[^>]*id="tack-skill-import"[^>]*\sopen/.test(r.text), "import stays closed until invoked");
    assert.ok(r.text.includes('class="tack-skill-detail"'), "skill detail present behind closed details");
    assert.ok(!/<details[^>]*class="tack-skill-detail"[^>]*\sopen/.test(r.text), "skill detail stays closed until invoked");
    assert.ok(r.text.includes("Version 1") && r.text.includes("Version 2"), "version history present");
    assert.ok(!r.text.includes("Jin leaked skill"), "jin skill in mara-scoped response never renders");
    assert.ok(!r.text.includes("jin-secret-skill"), "jin skill id never renders");
    assert.ok(/href="\/tack\?leader=mara"/.test(r.text), "Board nav preserves leader scope");
    assert.ok(/href="\/routines\?leader=mara"/.test(r.text), "Routines nav preserves leader scope");
    const plain = await getPage(`http://127.0.0.1:${plainPort}/skills?leader=mara`);
    assert.equal(plain.status, 404, "without --tack /skills is unavailable");

    // --- Preview writes nothing.
    const preview = await postBoard("/skills/preview", {
      leader: "mara", id: "fixture-review", title: "Fixture review",
      group: "Review", tools: "grep, diff", body: bodyV3,
    });
    assert.equal(preview.status, 200, `import preview validates: ${preview.text}`);
    assert.equal(preview.body.preview.id, "fixture-review");
    assert.equal(importPosts, 0, "preview reached no import write upstream");

    // --- Import a new proposed version from the user's agent.
    const imported = await postBoard("/skills/import", {
      leader: "mara", id: "fixture-review", title: "Fixture review",
      group: "Review", tools: ["grep", "diff"], body: bodyV3,
    }, { "Idempotency-Key": "skills-import-fixture-1" });
    console.log(`skills import: status=${imported.status} proposed=${imported.body?.skill?.proposed?.version}`);
    assert.equal(imported.status, 201, `import lands upstream: ${imported.text}`);
    assert.equal(imported.body.skill.proposed.version, 3, "import stages proposed v3");
    assert.equal(importPosts, 1);
    const importReq = recorded.find((x) => x.url.includes("/skills/import"));
    assert.equal(importReq?.auth, "Bearer qs-fixture-skills-stub-mara", "board forwards the scoped grant token server-side");
    assert.equal(importReq?.idem, "skills-import-fixture-1", "board forwards the idempotency key");

    // --- Reload: compare proposed v3 against current v2.
    r = await skillsPage();
    assert.ok(r.text.includes("data-skill-compare"), "compare surface renders proposed vs current");
    assert.ok(r.text.includes("Current v2") && r.text.includes("Proposed v3"), "compare names both versions");
    assert.ok(r.text.includes("Check the evidence."), "current body line shown in compare");
    assert.ok(r.text.includes("Check the evidence twice."), "proposed body line shown in compare");
    assert.ok(r.text.includes("Cite the line."), "proposed-only line shown in compare");
    assert.ok(r.text.includes('data-skill-action="adopt"'), "adopt action offered for proposed version");
    assert.ok(r.text.includes('data-version="3"'), "adopt carries the proposed version");
    assert.ok(r.text.includes("Next runs use v2"), "next runs still use v2 until adoption");

    // --- Refused stale adopt is definitive and changes nothing.
    const stale = await postBoard("/skills/fixture-review/adopt",
      { leader: "mara", version: 99 }, { "Idempotency-Key": "skills-adopt-stale-1" });
    console.log(`skills stale adopt: status=${stale.status} definitive=${stale.body?.definitive} error=${stale.body?.error}`);
    assert.equal(stale.status, 409, "stale adopt refused upstream");
    assert.equal(stale.body.definitive, true, "stale adopt is a definitive refusal (safe explicit retry)");
    assert.equal(stale.body.field, "version");
    r = await skillsPage();
    assert.ok(r.text.includes("Next runs use v2"), "refused adopt leaves next-run selection unchanged");

    // --- Unauthorized leader is refused before any upstream write.
    const foreign = await postBoard("/skills/import", {
      leader: "nobody", id: "foreign-skill", title: "Foreign", body: "x",
    }, { "Idempotency-Key": "skills-import-foreign-1" });
    assert.equal(foreign.status, 403, "unapproved leader refused");
    assert.equal(foreign.body.definitive, true);
    assert.equal(importPosts, 1, "foreign import wrote nothing upstream");

    // --- Adopt proposed v3; a duplicate submit under one key replays.
    const adopted = await postBoard("/skills/fixture-review/adopt",
      { leader: "mara", version: 3 }, { "Idempotency-Key": "skills-adopt-v3-1" });
    console.log(`skills adopt: status=${adopted.status} current=${adopted.body?.skill?.current?.version} pinned=${adopted.body?.skill?.pinned?.version}`);
    assert.equal(adopted.status, 200, `adopt lands: ${adopted.text}`);
    assert.equal(adopted.body.skill.current.version, 3, "adopted version becomes current");
    assert.equal(adopted.body.skill.pinned.version, 2, "in-flight pin unchanged by adoption");
    const adoptedDup = await postBoard("/skills/fixture-review/adopt",
      { leader: "mara", version: 3 }, { "Idempotency-Key": "skills-adopt-v3-1" });
    assert.equal(adoptedDup.status, 200, "duplicate adopt under one key replays upstream");
    assert.equal(skill.versions.filter((v) => v.version === 3).length, 1, "duplicate adopt did not add a second v3");

    // --- Reload after adoption: next runs use v3, pin still v2, undo offered.
    r = await skillsPage();
    assert.ok(r.text.includes("Current v3"), "reloaded page reads back adopted v3");
    assert.ok(r.text.includes("Next runs use v3"), "next-run selection moves to adopted v3");
    assert.ok(r.text.includes("In-flight run pinned to v2"), "in-flight pin still v2 after adoption");
    assert.ok(r.text.includes("unchanged"), "page states the in-flight pin is unchanged");
    assert.ok(/Misfired[^<]*Unknown/.test(r.text), "unknown stats still unknown after adoption");
    assert.ok(r.text.includes('data-skill-action="undo"'), "undo adoption offered");

    // --- Undo returns next runs to v2 and restages the proposal.
    const undone = await postBoard("/skills/fixture-review/undo",
      { leader: "mara" }, { "Idempotency-Key": "skills-undo-v3-1" });
    console.log(`skills undo: status=${undone.status} current=${undone.body?.skill?.current?.version} proposed=${undone.body?.skill?.proposed?.version}`);
    assert.equal(undone.status, 200, `undo lands: ${undone.text}`);
    assert.equal(undone.body.skill.current.version, 2, "undo restores previous current v2");
    assert.equal(undone.body.skill.proposed.version, 3, "undo restages proposed v3 for re-review");
    assert.equal(undone.body.skill.pinned.version, 2, "pin unchanged by undo");
    r = await skillsPage();
    assert.ok(r.text.includes("Next runs use v2"), "next runs back on v2 after undo");
    assert.ok(r.text.includes("Current v2") && r.text.includes("Proposed v3"), "compare available again after undo");

    // --- Unavailable read is explicit (no fabricated empty/skills
    // from another scope), then recovers on refresh.
    skillsDown = true;
    r = await skillsPage();
    console.log(`skills down: status=${r.status} unavailable=${r.text.includes("Unavailable")} leakedSkill=${r.text.includes('data-skill-id="fixture-review"')}`);
    assert.equal(r.status, 200, "skills page renders an explicit unavailable section");
    assert.ok(r.text.includes("Unavailable"), "failed skills read is explicit");
    assert.ok(!r.text.includes('data-skill-id="fixture-review"'), "no stale/fabricated skill while unavailable");
    skillsDown = false;
    r = await skillsPage();
    assert.ok(r.text.includes('data-skill-id="fixture-review"'), "skills recover on refresh");

    // --- Whole-board escape: unconfigured leader scope leaks nothing.
    r = await getPage(`${base}/skills?leader=nobody`);
    assert.ok(!r.text.includes('data-skill-id="fixture-review"'), "unconfigured scope shows no other leader's skills");
    assert.ok(r.text.includes("Unavailable") || r.text.includes("not authorized"), "unconfigured scope is explicit");

    // --- Client wiring ships with the page assets.
    const js = await (await fetch(`${base}/assets/tack.js`)).text();
    assert.ok(js.includes("/skills/import"), "import form posts server-side");
    assert.ok(js.includes("/skills/preview"), "import previews before writing");
    assert.ok(js.includes("tack-skill-action"), "adopt/undo actions wired");
    console.log("skills observed: import -> compare v2/v3 -> stale refuse -> adopt v3 (pin v2) -> undo v2; misfired Unknown throughout");
  } finally {
    if (srv) await new Promise((resolve) => srv.close(resolve));
    if (plainSrv) await new Promise((resolve) => plainSrv.close(resolve));
    await new Promise((resolve) => stub.close(resolve));
  }
});

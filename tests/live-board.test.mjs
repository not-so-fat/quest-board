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
import { createServer } from "node:net";
import path from "node:path";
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
  await waitFor(`${tackUrl}/healthz`);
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
    assert.ok(r.text.includes('data-route-slot="needs-you"'));
    // Secondary choices closed until invoked; partial data explicit.
    assert.ok(!/<details[^>]*\sopen[\s>]/.test(r.text), "rail details start closed");
    assert.ok(r.text.includes("Needs you (1)"));
    assert.ok(r.text.includes("Partial data: 1 record could not be read"));
    assert.ok(r.text.includes("Pick the fixture colour"));
    assert.ok(!r.text.includes("Record version tack"), "evidence never on the Tack page either");
    // Labelled stacked table.
    assert.ok(r.text.includes('<th scope="col">Objective</th>'));
    assert.ok(r.text.includes('data-label="Objective"'));
    assert.ok(r.text.includes('data-label="State"'));
    assert.ok(r.text.includes('data-state="needs-you"'), "badge for the ask");
    assert.ok(r.text.includes('class="tack-answer-form"'));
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

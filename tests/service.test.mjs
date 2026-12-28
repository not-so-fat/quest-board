// Service tests: real loopback HTTP against the Node quest-service
// on invented-leader fixtures (tests/fixtures/service/). Each test
// names the acceptance criterion it proves.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { QuestStore } from "../service/store.mjs";
import { createQuestService, normalizeTokens } from "../service/server.mjs";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const loadFixture = (n) => JSON.parse(fs.readFileSync(path.join(ROOT, "tests/fixtures/service", n), "utf8"));

const TOKENS = normalizeTokens({
  "alice-read-token": "alice-leader:read",
  "alice-write-token": "alice-leader:read,write",
  "bob-read-token": "bob-leader:read",
  "bob-write-token": "bob-leader:read,write",
  "carol-write-token": "carol-leader:read,write",
  "dan-write-token": "dan-leader:read,write",
  "admin-token": { leader: "*", scopes: ["admin", "read", "write"] },
});

async function startSvc({ clock, hooks } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "quest-svc-"));
  const dbPath = path.join(dir, "quest.db");
  const state = { nowMs: clock ?? Date.parse("2026-01-15T12:00:00.000Z") };
  const store = new QuestStore(dbPath, { now: () => new Date(state.nowMs), hooks }).open();
  const server = createQuestService({ store, tokens: TOKENS });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  let seq = 0;
  const api = async (method, p, { token, body, headers = {}, rawBody } = {}) => {
    const h = { ...headers };
    if (token) h.Authorization = `Bearer ${token}`;
    let payload;
    if (rawBody !== undefined) payload = rawBody;
    else if (body !== undefined) { payload = JSON.stringify(body); h["Content-Type"] = "application/json"; }
    const res = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers: h, body: payload });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* empty */ }
    return { status: res.status, headers: res.headers, body: json, text };
  };
  const write = (method, p, body, { token = "alice-write-token", idem, ifMatch } = {}) => {
    const headers = {};
    const key = idem === undefined ? `idem-${++seq}` : idem;
    if (key !== null) headers["Idempotency-Key"] = key;
    if (ifMatch !== undefined) headers["If-Match"] = String(ifMatch);
    return api(method, p, { token, body, headers });
  };
  const close = async () => {
    await new Promise((r) => server.close(r));
    store.close();
  };
  return { dir, dbPath, store, server, port, api, write, close, state, hooks: hooks || {} };
}

const boardOf = async (svc, leader, token = "alice-read-token") =>
  svc.api("GET", `/v1/leaders/${leader}/board`, { token });

async function seedGoalQuest(svc, leader = "alice-leader", writeToken = "alice-write-token") {
  const g = await svc.write("POST", `/v1/leaders/${leader}/goals`, { id: "G1", title: "Goal one", state: "active", priority: 1 }, { token: writeToken });
  assert.equal(g.status, 201, JSON.stringify(g.body));
  const q = await svc.write("POST", `/v1/leaders/${leader}/quests`, { id: "G1/Q1", title: "Quest one", goal_id: "G1", status: "active", waiting_on: "none", task_key: "task-q1" }, { token: writeToken });
  assert.equal(q.status, 201, JSON.stringify(q.body));
  return { goal: g.body.entity, quest: q.body.entity };
}

test("node sqlite binding pinned, migrations + WAL applied, OpenAPI published, snapshot schema preserved", async (t) => {
  const major = Number(process.versions.node.split(".")[0]);
  const minor = Number(process.versions.node.split(".")[1]);
  const patch = Number(process.versions.node.split(".")[2]);
  assert.ok(major > 22 || (major === 22 && (minor > 23 || (minor === 23 && patch >= 5))), `node ${process.version} < 22.23.5`);
  assert.equal(typeof DatabaseSync, "function", "node:sqlite DatabaseSync binding missing");
  const svc = await startSvc();
  t.after(() => svc.close());
  assert.equal(svc.store.userVersion(), 2);
  assert.equal(svc.store.journalMode(), "wal");
  const openapi = await svc.api("GET", "/v1/openapi.json");
  assert.equal(openapi.status, 200);
  assert.ok(openapi.body.paths["/v1/leaders/{leader}/transitions/{name}"]);
  assert.ok(openapi.body.paths["/v1/imports/{id}/activate"]);
  const schema = JSON.parse(fs.readFileSync(path.join(ROOT, "schema/quest-board-snapshot-1.schema.json"), "utf8"));
  assert.equal(schema.properties.schema.const, "quest-board-snapshot/1");
  assert.equal(svc.store.revision("alice-leader"), 0);
});

test("round-trip all seven kinds for two leaders; restart compares IDs, links and revision", async (t) => {
  const svc = await startSvc();
  t.after(() => svc.close());
  const fx = loadFixture("roundtrip.json");
  const writeTokens = { "alice-leader": "alice-write-token", "bob-leader": "bob-write-token" };
  const revisions = {};
  for (const [leader, kinds] of Object.entries(fx.leaders)) {
    for (const plural of ["goals", "objectives", "quests", "checks", "results", "asks", "answers"]) {
      for (const entity of kinds[plural]) {
        const { kind, ...rest } = entity;
        const res = await svc.write("POST", `/v1/leaders/${leader}/${plural}`, rest, { token: writeTokens[leader] });
        assert.equal(res.status, 201, `${leader} ${plural} ${entity.id}: ${JSON.stringify(res.body)}`);
        assert.equal(res.body.entity.id, entity.id);
      }
      const list = await svc.api("GET", `/v1/leaders/${leader}/${plural}`, { token: writeTokens[leader] });
      assert.equal(list.body.items.length, kinds[plural].length, `${leader}/${plural} count`);
    }
    // links
    const quest = await svc.api("GET", `/v1/leaders/${leader}/quests/${kinds.quests[0].id}`, { token: writeTokens[leader] });
    assert.equal(quest.body.goal_id, kinds.goals[0].id);
    const board = await boardOf(svc, leader, writeTokens[leader]);
    assert.equal(board.body.schema, "quest-board-snapshot/1");
    revisions[leader] = board.body.revision;
    assert.ok(board.headers.get("etag"));
  }
  // details / ranks / evidence / unknown signals preserved on the board
  const aliceBoard = (await boardOf(svc, "alice-leader")).body;
  const goal = aliceBoard.goals[0];
  assert.equal(goal.objectives[0].detail, "Bench calibration only");
  assert.equal(goal.quests[0].evidence[0], "commit fixture-1");
  assert.deepEqual(goal.quests[0].custom_signal, { source: "fixture", value: 7 });
  assert.equal(goal.unknown_signal, "alice-goal-signal");
  assert.equal(goal.rank, 1);

  // restart on the same DB file: IDs, links, revision identical
  const dbPath = svc.dbPath;
  await svc.close();
  const store2 = new QuestStore(dbPath).open();
  const server2 = createQuestService({ store: store2, tokens: TOKENS });
  await new Promise((r) => server2.listen(0, "127.0.0.1", r));
  t.after(async () => { await new Promise((r) => server2.close(r)); store2.close(); });
  const port2 = server2.address().port;
  for (const leader of Object.keys(revisions)) {
    const res = await fetch(`http://127.0.0.1:${port2}/v1/leaders/${leader}/board`, { headers: { Authorization: "Bearer admin-token" } });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.revision, revisions[leader], `${leader} revision after restart`);
    assert.equal(body.goals[0].id, fx.leaders[leader].goals[0].id);
    assert.equal(body.goals[0].quests[0].goal_id, fx.leaders[leader].goals[0].id);
  }
});

test("auth 401/403, stale revision 412, idempotent retry once, racing key claim one winner + one 409", async (t) => {
  const svc = await startSvc();
  t.after(() => svc.close());
  assert.equal((await svc.api("GET", "/v1/leaders/alice-leader/board")).status, 401);
  assert.equal((await svc.api("GET", "/v1/leaders/alice-leader/board", { token: "nope" })).status, 401);
  assert.equal((await svc.api("GET", "/v1/leaders/alice-leader/board", { token: "bob-read-token" })).status, 403);
  const readOnly = await svc.write("POST", "/v1/leaders/alice-leader/goals", { id: "G1", title: "x" }, { token: "alice-read-token" });
  assert.equal(readOnly.status, 403);

  const created = await svc.write("POST", "/v1/leaders/alice-leader/goals", { id: "G1", title: "Goal" }, { idem: "create-g1" });
  assert.equal(created.status, 201);
  const rev1 = created.body.revision;
  const retry = await svc.write("POST", "/v1/leaders/alice-leader/goals", { id: "G1", title: "Goal" }, { idem: "create-g1" });
  assert.equal(retry.status, 201);
  assert.equal(retry.headers.get("idempotent-replay"), "true");
  assert.equal(retry.body.revision, rev1, "retry must not advance revision");
  const list = await svc.api("GET", "/v1/leaders/alice-leader/goals", { token: "alice-read-token" });
  assert.equal(list.body.items.length, 1, "retry returns same result once");

  const noIdem = await svc.write("POST", "/v1/leaders/alice-leader/goals", { id: "G2", title: "y" }, { idem: null });
  assert.equal(noIdem.status, 400);

  const stale = await svc.write("PATCH", "/v1/leaders/alice-leader/goals/G1", { title: "new" }, { ifMatch: "0" });
  assert.equal(stale.status, 412);
  const noMatch = await svc.write("PATCH", "/v1/leaders/alice-leader/goals/G1", { title: "new" });
  assert.equal(noMatch.status, 428);
  const patched = await svc.write("PATCH", "/v1/leaders/alice-leader/goals/G1", { title: "new" }, { ifMatch: rev1 });
  assert.equal(patched.status, 200);
  assert.equal(patched.body.entity.title, "new");

  // racing task/resource key claim (creates carry no If-Match: the
  // claim itself, not the revision, decides the race)
  const [r1, r2] = await Promise.all([
    svc.write("POST", "/v1/leaders/alice-leader/quests", { id: "G1/QA", title: "A", goal_id: "G1", task_key: "race-key-1" }),
    svc.write("POST", "/v1/leaders/alice-leader/quests", { id: "G1/QB", title: "B", goal_id: "G1", task_key: "race-key-1" }),
  ]);
  assert.deepEqual([r1.status, r2.status].sort(), [201, 409]);
});

test("rule rejections without mutation; status exercise, deferred answers, record pairing/grading", async (t) => {
  const svc = await startSvc();
  t.after(() => svc.close());
  const { quest } = await seedGoalQuest(svc);
  const rev0 = () => svc.store.revision("alice-leader");
  const reject = async (promise, code, label) => {
    const before = rev0();
    const res = await promise;
    assert.equal(res.status, 422, `${label}: ${JSON.stringify(res.body)}`);
    if (code) assert.equal(res.body.error, code, `${label} code`);
    assert.equal(rev0(), before, `${label} mutated revision`);
    return res;
  };

  await reject(svc.write("POST", "/v1/leaders/alice-leader/quests",
    { id: "G1/Q2", title: "blocked", goal_id: "G1", depends_on: ["G1/Q1"] }), "blocked_depends_on", "blocked depends_on");
  await reject(svc.write("POST", "/v1/leaders/alice-leader/transitions/admit",
    { kind: "quest", id: "G1/QP", title: "protected", goal_id: "G1", protected: true, auto_start: true }), "protected_auto_start", "protected auto-start");
  await reject(svc.write("POST", "/v1/leaders/alice-leader/quests",
    { id: "G1/QX", title: "orphan", goal_id: "NOPE" }), "invalid_parent", "invalid parent");
  await reject(svc.write("POST", "/v1/leaders/alice-leader/asks",
    { id: "AX", quest_id: "G1/Q1", question: "", audience: "owner" }), "empty_owner_ask", "empty owner ask");
  await reject(svc.write("PATCH", `/v1/leaders/alice-leader/quests/${quest.id}`,
    { status: "done", waiting_on: "none" }, { ifMatch: rev0() }), "direct_close", "direct close via PATCH");
  await reject(svc.write("POST", "/v1/leaders/alice-leader/quests",
    { id: "G1/QD", title: "done", goal_id: "G1", status: "done", waiting_on: "none" }), "direct_close", "direct close via POST");
  await reject(svc.write("POST", "/v1/leaders/alice-leader/results",
    { id: "RX", quest_id: "G1/Q1", source: "bogus-source", outcome: "pass" }), "invalid_source", "invalid source");
  await reject(svc.write("POST", "/v1/leaders/alice-leader/results",
    { id: "RY", quest_id: "G1/Q1", source: "ledger-check", outcome: "great" }), "invalid_outcome", "invalid outcome");
  await reject(svc.write("POST", "/v1/leaders/alice-leader/transitions/record",
    { kind: "quest", id: "G1/Q1", status: "active", waiting_on: "human", outcome: "pass", source: "ledger-check", evidence: [{ key: "ev-x", text: "x" }] }), "status_wait_pair", "bad status/wait pair");
  await reject(svc.write("POST", "/v1/leaders/alice-leader/transitions/record",
    { kind: "quest", id: "G1/Q1", status: "active", outcome: "pass", source: "ledger-check", evidence: [{ key: "ev-y", text: "y" }] }), "status_wait_pair_required", "record without pair");

  // exercise active -> waiting -> review -> hold via update transition
  const upd = async (status, waiting_on) => {
    const res = await svc.write("POST", "/v1/leaders/alice-leader/transitions/update",
      { kind: "quest", id: "G1/Q1", status, waiting_on }, { ifMatch: rev0() });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body.entity;
  };
  assert.equal((await upd("waiting", "human")).status, "waiting");
  assert.equal((await upd("review", "human")).status, "review");
  let board = (await boardOf(svc, "alice-leader")).body;
  assert.equal(board.goals[0].quests[0].group, "needs-you");
  assert.equal((await upd("hold", "other")).status, "hold");
  assert.equal((await upd("waiting", "human")).status, "waiting");

  // ask + deferred answer keeps the wait; real answer clears it
  const ask = await svc.write("POST", "/v1/leaders/alice-leader/asks",
    { id: "A1", quest_id: "G1/Q1", question: "Proceed?", audience: "owner" });
  assert.equal(ask.status, 201, JSON.stringify(ask.body));
  const deferred = await svc.write("POST", "/v1/leaders/alice-leader/transitions/answer",
    { kind: "answer", id: "AN1", ask_id: "A1", quest_id: "G1/Q1", text: "Later please", deferred: true });
  assert.equal(deferred.status, 201, JSON.stringify(deferred.body));
  let questNow = (await svc.api("GET", "/v1/leaders/alice-leader/quests/G1%2FQ1", { token: "alice-read-token" })).body;
  assert.equal(questNow.status, "waiting");
  assert.equal(questNow.waiting_on, "human", "deferred answer must not clear wait");
  let askNow = (await svc.api("GET", "/v1/leaders/alice-leader/asks/A1", { token: "alice-read-token" })).body;
  assert.equal(askNow.history.length, 1);
  assert.equal(askNow.history[0].deferred, true);

  const answered = await svc.write("POST", "/v1/leaders/alice-leader/transitions/answer",
    { kind: "answer", id: "AN2", ask_id: "A1", quest_id: "G1/Q1", text: "Go ahead", deferred: false });
  assert.equal(answered.status, 201, JSON.stringify(answered.body));
  questNow = (await svc.api("GET", "/v1/leaders/alice-leader/quests/G1%2FQ1", { token: "alice-read-token" })).body;
  assert.equal(questNow.waiting_on, "none", "real answer clears wait");
  assert.equal(questNow.latest_answer, "Go ahead");
  askNow = (await svc.api("GET", "/v1/leaders/alice-leader/asks/A1", { token: "alice-read-token" })).body;
  assert.equal(askNow.history.length, 2);

  // non-pass record: flagged, not vetoed, paired status applied
  const failRec = await svc.write("POST", "/v1/leaders/alice-leader/transitions/record",
    { kind: "quest", id: "G1/Q1", status: "review", waiting_on: "human", outcome: "fail", source: "ledger-check", evidence: [{ key: "ev-fail-1", text: "fail evidence" }] });
  assert.equal(failRec.status, 200, JSON.stringify(failRec.body));
  assert.equal(failRec.body.flagged, true);
  assert.equal(failRec.body.entity.status, "review", "non-pass flags without veto");
  assert.equal(failRec.body.entity.grade_count, 1);

  // terminal pass record closes and grades once per source, even on replay
  const passRec = await svc.write("POST", "/v1/leaders/alice-leader/transitions/record",
    { kind: "quest", id: "G1/Q1", status: "done", waiting_on: "none", outcome: "pass", source: "proactive-check", evidence: [{ key: "ev-pass-1", text: "pass evidence" }] });
  assert.equal(passRec.status, 200, JSON.stringify(passRec.body));
  assert.equal(passRec.body.entity.grade_count, 2);
  board = (await boardOf(svc, "alice-leader")).body;
  assert.equal(board.goals[0].quests.length, 0);
  assert.equal(board.goals[0].done[0].id, "G1/Q1");
  const revBeforeReplay = rev0();
  const replay = await svc.write("POST", "/v1/leaders/alice-leader/transitions/record",
    { kind: "quest", id: "G1/Q1", status: "done", waiting_on: "none", outcome: "pass", source: "proactive-check", evidence: [{ key: "ev-pass-1", text: "pass evidence" }] });
  assert.equal(replay.status, 200);
  assert.equal(replay.body.duplicate_grade, true);
  assert.equal(rev0(), revBeforeReplay, "replayed grading must not advance revision");
  questNow = (await svc.api("GET", "/v1/leaders/alice-leader/quests/G1%2FQ1", { token: "alice-read-token" })).body;
  assert.equal(questNow.grade_count, 2, "terminal evidence graded once per source");
});

test("injected failure between state and board writes advances neither; retry commits both; timed waits age; missing telemetry unknown", async (t) => {
  const hooks = {};
  const svc = await startSvc({ hooks });
  t.after(() => svc.close());
  await seedGoalQuest(svc);
  // timed wait: waiting_since exactly one day before the injected clock
  const waiting = await svc.write("POST", "/v1/leaders/alice-leader/quests",
    { id: "G1/QW", title: "timed wait", goal_id: "G1", status: "waiting", waiting_on: "other", waiting_since: "2026-01-14T12:00:00.000Z", next: "original next" });
  assert.equal(waiting.status, 201, JSON.stringify(waiting.body));

  let armed = true;
  hooks.beforeBoardWrite = () => { if (armed) throw new Error("injected board failure"); };
  const revBefore = svc.store.revision("alice-leader");
  const failed = await svc.write("PATCH", "/v1/leaders/alice-leader/quests/G1%2FQW",
    { next: "updated next" }, { ifMatch: revBefore, idem: "fail-once-1" });
  assert.equal(failed.status, 500);
  assert.equal(failed.body.error, "board_write_failed");
  assert.equal(svc.store.revision("alice-leader"), revBefore, "state revision must not advance");
  const afterFail = (await boardOf(svc, "alice-leader"));
  assert.equal(afterFail.body.revision, revBefore, "board revision must not advance");
  assert.equal(afterFail.body.goals[0].quests.find((q) => q.id === "G1/QW").next, "original next");

  armed = false;
  const retried = await svc.write("PATCH", "/v1/leaders/alice-leader/quests/G1%2FQW",
    { next: "updated next" }, { ifMatch: revBefore, idem: "fail-once-1" });
  assert.equal(retried.status, 200, JSON.stringify(retried.body));
  assert.equal(retried.body.revision, revBefore + 1, "retry commits both");
  const board = (await boardOf(svc, "alice-leader")).body;
  const qw = board.goals[0].quests.find((q) => q.id === "G1/QW");
  assert.equal(qw.next, "updated next");
  assert.equal(qw.wait_age_ms, 24 * 60 * 60 * 1000, "timed wait ages correctly");
  assert.equal(qw.telemetry_status, "unknown");
  assert.equal(qw.telemetry, "unknown", "missing telemetry stays unknown");
});

test("unavailable store returns 503 and reopening recovers", async (t) => {
  const svc = await startSvc();
  t.after(() => svc.close());
  await seedGoalQuest(svc);
  svc.store.setAvailable(false);
  assert.equal((await boardOf(svc, "alice-leader")).status, 503);
  assert.equal((await svc.write("POST", "/v1/leaders/alice-leader/goals", { id: "G2", title: "x" })).status, 503);
  svc.store.setAvailable(true);
  const recovered = await boardOf(svc, "alice-leader");
  assert.equal(recovered.status, 200);
  assert.equal(recovered.body.goals[0].id, "G1");
  // full reopen on the same file also recovers committed state
  const dbPath = svc.dbPath;
  await svc.close();
  const store2 = new QuestStore(dbPath).open();
  assert.equal(store2.revision("alice-leader"), 2);
  assert.equal(store2.get("alice-leader", "quest", "G1/Q1").title, "Quest one");
  store2.close();
});

test("imports: stage two leaders invisibly, reject partial/duplicate, abort clean, activate atomically, retry safely, deletions + history + opaque bytes", async (t) => {
  const svc = await startSvc();
  t.after(() => svc.close());
  const fx = loadFixture("import-manifest.json");

  assert.equal((await svc.api("POST", "/v1/imports", { token: "carol-write-token", body: fx.manifest })).status, 403);
  assert.equal((await svc.api("POST", "/v1/imports", { body: fx.manifest })).status, 401);

  // pre-existing carol goal + old quest that the manifest deletes
  const pre = await svc.write("POST", "/v1/leaders/carol-leader/goals", { id: "CG1", title: "pre-existing" }, { token: "carol-write-token" });
  assert.equal(pre.status, 201);
  const old = await svc.write("POST", "/v1/leaders/carol-leader/quests", { id: "CG1/OLD", title: "old quest", goal_id: "CG1", status: "active", waiting_on: "none" }, { token: "carol-write-token" });
  assert.equal(old.status, 201);
  const carolRevBefore = svc.store.revision("carol-leader");

  const partial = await svc.api("POST", "/v1/imports", { token: "admin-token", body: fx.partialManifest });
  assert.equal(partial.status, 422);
  assert.equal(partial.body.error, "partial_manifest");
  const dup = await svc.api("POST", "/v1/imports", { token: "admin-token", body: fx.duplicateManifest });
  assert.equal(dup.status, 422);
  assert.equal(dup.body.error, "duplicate_manifest");

  const rawStage = JSON.stringify({ manifest: fx.manifest });
  const staged = await svc.api("POST", "/v1/imports", { token: "admin-token", rawBody: rawStage, headers: { "Content-Type": "application/json" } });
  assert.equal(staged.status, 201, JSON.stringify(staged.body));
  const importId = staged.body.id;
  assert.equal(staged.body.original_sha256, createHash("sha256").update(rawStage).digest("hex"), "opaque original bytes hashed");
  assert.equal(staged.body.original_bytes, Buffer.byteLength(rawStage));

  // invisibly staged: board unchanged, imported quest absent
  assert.equal(svc.store.revision("carol-leader"), carolRevBefore);
  let carolBoard = (await boardOf(svc, "carol-leader", "carol-write-token")).body;
  assert.equal(carolBoard.goals[0].quests.some((q) => q.id === "CG1/Q1"), false);

  // PUT replaces the staged manifest
  const replacedManifest = JSON.parse(JSON.stringify(fx.manifest));
  replacedManifest.leaders["dan-leader"].quests[0].title = "Dan quest replaced";
  const replaced = await svc.api("PUT", `/v1/imports/${importId}`, { token: "admin-token", body: { manifest: replacedManifest } });
  assert.equal(replaced.status, 200);
  assert.equal(replaced.body.manifest.leaders["dan-leader"].quests[0].title, "Dan quest replaced");
  assert.equal(replaced.body.counts["carol-leader"].quests, 1);

  // a second import aborted without changes
  const staged2 = await svc.api("POST", "/v1/imports", { token: "admin-token", body: fx.manifest });
  assert.equal(staged2.status, 201);
  const aborted = await svc.api("POST", `/v1/imports/${staged2.body.id}/abort`, { token: "admin-token", body: {} });
  assert.equal(aborted.body.status, "aborted");
  assert.equal(svc.store.revision("carol-leader"), carolRevBefore);
  assert.equal((await svc.api("POST", `/v1/imports/${staged2.body.id}/activate`, { token: "admin-token", body: {}, headers: { "Idempotency-Key": "act-aborted" } })).status, 409);

  // activate atomically
  const activated = await svc.api("POST", `/v1/imports/${importId}/activate`, { token: "admin-token", body: {}, headers: { "Idempotency-Key": "activate-1" } });
  assert.equal(activated.status, 200, JSON.stringify(activated.body));
  assert.ok(activated.body.leaders["carol-leader"].revision > carolRevBefore);
  assert.ok(activated.body.leaders["dan-leader"].revision >= 1);
  carolBoard = (await boardOf(svc, "carol-leader", "carol-write-token")).body;
  assert.equal(carolBoard.goals[0].quests.filter((q) => q.id === "CG1/Q1").length, 1);
  assert.equal(carolBoard.goals[0].quests.some((q) => q.id === "CG1/OLD"), false, "deletion applied");
  assert.equal((await svc.api("GET", "/v1/leaders/carol-leader/quests/CG1%2FOLD", { token: "carol-write-token" })).status, 404);
  const importedQuest = (await svc.api("GET", "/v1/leaders/carol-leader/quests/CG1%2FQ1", { token: "carol-write-token" })).body;
  assert.deepEqual(importedQuest.history, fx.manifest.leaders["carol-leader"].quests[0].history, "history preserved");
  const danBoard = (await boardOf(svc, "dan-leader", "dan-write-token")).body;
  assert.equal(danBoard.goals[0].quests[0].title, "Dan quest replaced");

  // retry safely: same and fresh idempotency keys replay without duplicating
  const revCarol = svc.store.revision("carol-leader");
  const retrySame = await svc.api("POST", `/v1/imports/${importId}/activate`, { token: "admin-token", body: {}, headers: { "Idempotency-Key": "activate-1" } });
  assert.equal(retrySame.status, 200);
  const retryFresh = await svc.api("POST", `/v1/imports/${importId}/activate`, { token: "admin-token", body: {}, headers: { "Idempotency-Key": "activate-2" } });
  assert.equal(retryFresh.status, 200);
  assert.equal(retryFresh.body.replay, true);
  assert.equal(svc.store.revision("carol-leader"), revCarol);
  const carolQuests = await svc.api("GET", "/v1/leaders/carol-leader/quests", { token: "carol-write-token" });
  assert.equal(carolQuests.body.items.length, 1);
});

test("restore a backup plus journal to identical revision", async (t) => {
  const svc = await startSvc();
  t.after(() => svc.close());
  await seedGoalQuest(svc);
  const revAtBackup = svc.store.revision("alice-leader");
  const backupPath = path.join(svc.dir, "backup.db");
  const journalPath = path.join(svc.dir, "journal.json");
  const info = svc.store.backupTo(backupPath, journalPath);
  assert.equal(info.revisions["alice-leader"], revAtBackup);
  // source advances past the backup
  await svc.write("PATCH", "/v1/leaders/alice-leader/quests/G1%2FQ1", { next: "after backup" }, { ifMatch: revAtBackup });
  assert.equal(svc.store.revision("alice-leader"), revAtBackup + 1);
  const restored = QuestStore.restoreFrom(backupPath, journalPath);
  t.after(() => restored.close());
  assert.equal(restored.revision("alice-leader"), revAtBackup, "restored revision identical to backup point");
  assert.equal(restored.userVersion(), 2);
  assert.equal(restored.get("alice-leader", "quest", "G1/Q1").title, "Quest one");
  assert.ok(restored.audit("alice-leader").length >= 2, "journal/audit rows survive in backup");
});

test("service CLI serves on 127.0.0.1:1913 and answers the scoped board", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "quest-cli-"));
  const tokensFile = path.join(dir, "tokens.json");
  fs.writeFileSync(tokensFile, JSON.stringify({
    "cli-token": { leader: "alice-leader", scopes: ["read", "write"] },
  }));
  const child = spawn(process.execPath, [
    path.join(ROOT, "service/cli.mjs"), "serve",
    "--host", "127.0.0.1", "--port", "1913",
    "--db", path.join(dir, "cli.db"), "--tokens-file", tokensFile,
  ], { stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => { child.kill("SIGKILL"); });
  let out = "";
  child.stdout.on("data", (d) => { out += d; });
  const deadline = Date.now() + 10000;
  let board = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetch("http://127.0.0.1:1913/v1/leaders/alice-leader/board", { headers: { Authorization: "Bearer cli-token" } });
      if (res.status === 200) { board = await res.json(); break; }
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.ok(board, `CLI service did not answer on 1913; stdout=${out}`);
  assert.equal(board.schema, "quest-board-snapshot/1");
  assert.equal(board.revision, 0);
  child.kill("SIGKILL");
});

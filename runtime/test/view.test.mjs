// Board view tests: ported regressions from tests/test_board.py
// and tests/test_live_board.py against the Node board runtime
// (runtime/bin/quest-board), plus the live-mode contract checks:
// one scoped board fetch per page load, no cache and no
// subprocess in live GETs, explicit 502 unavailable with
// recovery, tokens server-side only, and the POST /actions
// envelope/refusal/timeout behavior against Node stub commands.
// The root tests/live-board.test.mjs suite covers the 150-
// objective timing table against the real spawned bins.
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { createServer } from 'node:net';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { BOARD_VERSION, createBoardServer } from '../src/board-server.mjs';
import { SnapshotError, adaptBoard, fetchBoardSnapshot, validateSnapshot } from '../src/board-snapshot.mjs';
import { renderPage } from '../src/board-render.mjs';
import { REPO_ROOT, runCli } from '../src/harness.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RUNTIME_ROOT = path.resolve(HERE, '..');
const FIXTURES = path.join(REPO_ROOT, 'tests', 'fixtures');
const SNAPSHOT_CMD = `bash ${path.join(FIXTURES, 'snapshot-cmd.sh')}`;
const ACTION_CMD = `bash ${path.join(FIXTURES, 'action-cmd.sh')}`;
const LEADER = 'mara';
const SECRET = 'qs-fixture-mara-read';

const children = [];
function freePort() {
  return new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolvePort(port));
    });
  });
}

function spawnBin(relPath, args) {
  const child = spawn(process.execPath, [path.join(RUNTIME_ROOT, relPath), ...args], {
    cwd: REPO_ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  child.stderr.on('data', (d) => process.stderr.write(`[board-test] ${d}`));
  return child;
}

test.after(() => {
  for (const child of children) child.kill('SIGTERM');
});

async function waitFor(url, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return res;
    } catch (e) { lastError = e; }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`timed out waiting for ${url}: ${lastError}`);
}

async function listen(server) {
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  return `http://127.0.0.1:${server.address().port}`;
}

async function close(server) {
  server.closeAllConnections?.();
  await new Promise((resolveClose) => server.close(resolveClose));
}

async function getText(url, options) {
  const res = await fetch(url, options);
  return { status: res.status, headers: res.headers, text: await res.text() };
}

function loadFixture() {
  return JSON.parse(readFileSync(path.join(FIXTURES, 'snapshot.json'), 'utf8'));
}

function writeScript(dir, name, body) {
  const p = path.join(dir, name);
  writeFileSync(p, `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(p, 0o755);
  return p;
}

// ----------------------------------------------------------------
// 1. Snapshot validation (ported SnapshotValidationTest)
// ----------------------------------------------------------------
test('1 snapshot validation: fixture, schema file, and Python refusals', () => {
  const data = loadFixture();
  validateSnapshot(data);
  const schema = JSON.parse(readFileSync(
    path.join(REPO_ROOT, 'schema', 'quest-board-snapshot-1.schema.json'), 'utf8'));
  assert.equal(schema.properties.schema.const, 'quest-board-snapshot/1');
  assert.deepEqual([...schema.required].sort(), ['generated_at', 'goals', 'schema']);

  const wrong = structuredClone(data);
  wrong.schema = 'quest-board-snapshot/2';
  assert.throws(() => validateSnapshot(wrong), (e) => {
    assert.equal(e.message,
      "snapshot: schema must be 'quest-board-snapshot/1', got 'quest-board-snapshot/2'");
    return true;
  });

  const noTitle = structuredClone(data);
  delete noTitle.goals[0].title;
  assert.throws(() => validateSnapshot(noTitle),
    /goals\[0\]: 'title' must be a non-empty string/);

  const bogus = structuredClone(data);
  bogus.goals[0].quests[0].group = 'bogus';
  assert.throws(() => validateSnapshot(bogus), (e) => {
    assert.equal(e.message,
      "goals[0].quests[0]: group must be one of ('needs-you', 'left-to-do', 'in-flight', 'waiting', 'done'), got 'bogus'");
    return true;
  });

  assert.throws(() => validateSnapshot({ schema: 'quest-board-snapshot/1', generated_at: 'x' }),
    /'goals' must be an array/);

  // Explicit null collections are malformed (schema types them as
  // arrays; Python's goal.get(field, []) returns None for an
  // explicit null and refuses it), while absent fields default.
  for (const field of ['objectives', 'quests', 'done']) {
    const nulled = structuredClone(data);
    nulled.goals[0][field] = null;
    assert.throws(() => validateSnapshot(nulled),
      new RegExp(`goals\\[0\\]: ${field} must be an array`),
      `explicit null ${field} must be refused`);
  }
  // The reported case: all three collections explicitly null at
  // once is likewise malformed, never an empty successful board.
  const allNull = structuredClone(data);
  allNull.goals[0].objectives = null;
  allNull.goals[0].quests = null;
  allNull.goals[0].done = null;
  assert.throws(() => validateSnapshot(allNull),
    /goals\[0\]: objectives must be an array/,
    'all-null goal collections must be refused');

  const absent = structuredClone(data);
  delete absent.goals[0].objectives;
  delete absent.goals[0].quests;
  delete absent.goals[0].done;
  validateSnapshot(absent);
});

// ----------------------------------------------------------------
// 1b. Snapshot cost shape (NOT-1887): objective and quest entries
// carry `cost: {usd, known_runs, unknown_runs}`; usd is a number
// >= 0 or null (null = no known-cost run, never a fabricated 0).
// ----------------------------------------------------------------
test('1b snapshot schema: cost on objectives and quests, validated when present', () => {
  const schema = JSON.parse(readFileSync(
    path.join(REPO_ROOT, 'schema', 'quest-board-snapshot-1.schema.json'), 'utf8'));
  const goalProps = schema.properties.goals.items.properties;
  for (const section of ['objectives', 'quests']) {
    const cost = goalProps[section].items.properties.cost;
    assert.ok(cost, `schema types ${section}[].cost`);
    assert.deepEqual([...cost.required].sort(), ['known_runs', 'unknown_runs', 'usd']);
    assert.deepEqual([...cost.properties.usd.type].sort(), ['null', 'number']);
    assert.equal(cost.properties.usd.minimum, 0);
    assert.equal(cost.properties.known_runs.type, 'integer');
    assert.equal(cost.properties.unknown_runs.type, 'integer');
  }

  const data = loadFixture();
  const known = structuredClone(data);
  known.goals[0].objectives[0].cost = { usd: 0.42, known_runs: 1, unknown_runs: 0 };
  known.goals[0].quests[0].cost = { usd: null, known_runs: 0, unknown_runs: 2 };
  validateSnapshot(known);

  for (const bad of [
    { usd: '0.42', known_runs: 1, unknown_runs: 0 },
    { usd: -1, known_runs: 1, unknown_runs: 0 },
    { usd: 0.42, known_runs: 1.5, unknown_runs: 0 },
    '0.42',
  ]) {
    const wrong = structuredClone(known);
    wrong.goals[0].objectives[0].cost = bad;
    assert.throws(() => validateSnapshot(wrong), /cost/,
      `cost ${JSON.stringify(bad)} must be refused`);
  }
});

// ----------------------------------------------------------------
// 1c. OpenAPI board cost (NOT-1887 repair): the board response
// contract defines the cost aggregate on BoardObjective and on
// board quests (BoardQuest, mirroring BoardObjective vs the
// stored-row Objective/Quest schemas), in all three copies.
// ----------------------------------------------------------------
test('1c openapi: board cost aggregate defined on objectives and quests in all copies', () => {
  const copies = [
    'openapi/quest-service.openapi.json',
    'runtime/openapi/quest-service.openapi.json',
    'src/quest_service/data/quest-service.openapi.json',
  ];
  const bytes = copies.map((p) => readFileSync(path.join(REPO_ROOT, p)));
  assert.ok(bytes[1].equals(bytes[0]) && bytes[2].equals(bytes[0]),
    'all three OpenAPI copies are byte-identical');
  const doc = JSON.parse(bytes[0].toString('utf8'));
  const schemas = doc.components.schemas;
  const cost = schemas.CostAggregate;
  assert.ok(cost, 'OpenAPI defines a CostAggregate component');
  assert.deepEqual([...cost.required].sort(), ['known_runs', 'unknown_runs', 'usd']);
  assert.deepEqual([...cost.properties.usd.type].sort(), ['null', 'number']);
  assert.equal(cost.properties.usd.minimum, 0);
  assert.equal(cost.properties.known_runs.type, 'integer');
  assert.equal(cost.properties.unknown_runs.type, 'integer');
  assert.equal(cost.additionalProperties, false);

  const boardProps = (name) => schemas[name].allOf
    .find((s) => s.properties)?.properties ?? {};
  assert.equal(boardProps('BoardObjective').cost?.$ref,
    '#/components/schemas/CostAggregate',
    'BoardObjective.cost references CostAggregate');

  const questRef = schemas.BoardGoal.properties.quests.items.$ref;
  assert.equal(questRef, '#/components/schemas/BoardQuest',
    'BoardGoal.quests nests board quests under BoardQuest');
  assert.ok(schemas.BoardQuest.allOf.some((s) => s.$ref === '#/components/schemas/Quest'),
    'BoardQuest extends the stored Quest schema');
  assert.equal(boardProps('BoardQuest').cost?.$ref,
    '#/components/schemas/CostAggregate',
    'BoardQuest.cost references CostAggregate');
});

// ----------------------------------------------------------------
// 2. Rendering (ported RenderTest) + escaping and asset URLs
// ----------------------------------------------------------------
test('2 render: journal goals, quests, owner, escaping, asset URLs', () => {
  const data = loadFixture();
  const page = renderPage(data);
  for (const phrase of [
    'Ship the demo robot', 'Assemble the fixture chassis',
    'Choose the fixture paint colour', 'Label the first fixture page',
    data.owner.name,
    'Calibrate the fixture arm',
  ]) {
    assert.ok(page.includes(phrase), `page missing ${phrase}`);
  }
  assert.ok(page.includes('/assets/board.css'));
  assert.ok(page.includes('/assets/board.js'));
  // Journal mockup: the fixture's asks live on quests and no
  // objective waits on the owner with an ask, so NEEDS YOU is 0.
  assert.ok(page.includes('data-needs-count="0"'));
  assert.ok(page.includes('<button id=needs></button>') && page.includes('<div class=goals></div>'), 'top frame rendered');
  assert.ok(page.includes('Sessions'), 'session signals section rendered');
  const model = JSON.parse(/<script id="data" type="application\/json">([\s\S]*?)<\/script>/.exec(page)[1]);
  assert.equal(model.owner, data.owner.name, 'owner metadata preserved');

  const evil = structuredClone(data);
  evil.goals[0].quests[0].title = '<script>alert(1)</script>';
  evil.goals[0].quests[0].summary = 'Quote "this" & <that>';
  const escaped = renderPage(evil);
  assert.ok(!escaped.includes('<script>alert(1)</script>'));
  assert.ok(escaped.includes('\\u003cscript>alert(1)\\u003c/script>'));
  assert.ok(escaped.includes('Quote \\"this\\" & \\u003cthat>'));
});

// ----------------------------------------------------------------
// 3. adaptBoard vocabulary (snapshot.py port details)
// ----------------------------------------------------------------
test('3 adaptBoard: inactive->paused, unknown state dropped, owner fallback', () => {
  const board = {
    schema: 'quest-board-snapshot/1', generated_at: '2026-01-15T12:00:00Z',
    leader: LEADER, revision: 3,
    goals: [
      { id: 'mara/G1', title: 'One', state: 'inactive',
        quests: [{ id: 'mara/G1/Q1', title: 'Q', state: 'active' }] },
      { id: 'mara/G2', title: 'Two', state: 'weird',
        quests: [{ id: 'mara/G2/Q1', title: 'Q2', state: 'done', status: 'kept' }] },
    ],
  };
  const adapted = adaptBoard(board);
  assert.equal(adapted.goals[0].state, 'paused');
  assert.equal(adapted.goals[0].quests[0].status, 'active');
  assert.ok(!('state' in adapted.goals[1]));
  assert.equal(adapted.goals[1].quests[0].status, 'kept');
  assert.deepEqual(adapted.owner, { name: LEADER });
  // The input document is not mutated.
  assert.equal(board.goals[0].state, 'inactive');
  assert.ok(!('owner' in board));

  const withOwner = adaptBoard({ ...board, owner: { name: 'Someone Else' } });
  assert.deepEqual(withOwner.owner, { name: 'Someone Else' });
  validateSnapshot(adapted);
});

// ----------------------------------------------------------------
// 4. Legacy in-process server (ported ServerTest)
// ----------------------------------------------------------------
test('4 legacy server: page, snapshot.json, healthz, exact asset bytes, 404s', async () => {
  const server = createBoardServer({ snapshotCmd: SNAPSHOT_CMD, actionCmd: ACTION_CMD });
  const base = await listen(server);
  try {
    const page = await getText(`${base}/`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type'), /text\/html/);
    assert.ok(page.text.includes('Assemble the fixture chassis'));
    assert.ok(page.text.includes('/assets/board.css'));
    // Fixture snapshot carries no revision: no ETag is minted.
    assert.equal(page.headers.get('etag'), null);

    const snap = await getText(`${base}/snapshot.json`);
    assert.equal(snap.status, 200);
    const data = JSON.parse(snap.text);
    assert.equal(data.schema, 'quest-board-snapshot/1');
    assert.equal(data.owner.name, loadFixture().owner.name);

    const health = await getText(`${base}/healthz`);
    assert.equal(health.status, 200);
    assert.deepEqual(JSON.parse(health.text), { ok: true, version: BOARD_VERSION });

    for (const name of ['board.css', 'board.js', 'favicon.svg']) {
      const asset = await getText(`${base}/assets/${name}`);
      assert.equal(asset.status, 200);
      if (name === 'favicon.svg') {
        // Original board favicon from agent-box PR #183.
        assert.equal(createHash('sha256').update(asset.text).digest('hex'),
          '8ff370e0416fa721a8886d5ce56139aa02bf7a242f9e07866dbaf50345e59c62');
      }
      const expected = readFileSync(path.join(RUNTIME_ROOT, 'assets', name), 'utf8');
      assert.equal(asset.text, expected, `${name} must be the runtime journal asset`);
    }
    const css = await getText(`${base}/assets/board.css`);
    assert.match(css.headers.get('content-type'), /text\/css/);
    assert.ok(css.text.includes('.frame{'));

    assert.equal((await getText(`${base}/assets/nope.css`)).status, 404);
    assert.equal((await getText(`${base}/nope`)).status, 404);
  } finally {
    await close(server);
  }
});

// ----------------------------------------------------------------
// 5. Legacy action envelope and refusals (ported ServerTest)
// ----------------------------------------------------------------
test('5 actions: envelope roundtrip and refusal statuses', async () => {
  const server = createBoardServer({ snapshotCmd: SNAPSHOT_CMD, actionCmd: ACTION_CMD });
  const base = await listen(server);
  try {
    const ok = await getText(`${base}/actions/hold`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ goal_id: 'G1', quest_id: 'G1/Q1' }),
    });
    assert.equal(ok.status, 200);
    const payload = JSON.parse(ok.text);
    assert.equal(payload.ok, true);
    assert.equal(payload.stub, true);
    assert.equal(payload.action, 'hold');
    assert.equal(payload.echo.action, 'hold');
    assert.equal(payload.echo.snapshot_schema, 'quest-board-snapshot/1');
    assert.equal(payload.echo.payload.quest_id, 'G1/Q1');

    // Raw path: fetch/URL would normalize the dot segments client
    // side before sending (Python's urllib did not), so send the
    // exact bytes the Python test sent.
    const badName = await new Promise((resolveReq, rejectReq) => {
      const u = new URL(base);
      const req = httpRequest({
        host: u.hostname, port: u.port, path: '/actions/Hold/../x', method: 'POST',
      }, (res) => {
        let text = '';
        res.on('data', (d) => { text += d; });
        res.on('end', () => resolveReq({ status: res.statusCode, text }));
      });
      req.on('error', rejectReq);
      req.end('{}');
    });
    assert.equal(badName.status, 404);

    const badJson = await getText(`${base}/actions/hold`, { method: 'POST', body: '{no' });
    assert.equal(badJson.status, 400);
    // Action failures are structured JSON {ok:false, definitive,
    // error}; a bad body never ran the action, so it is definitive.
    const badJsonBody = JSON.parse(badJson.text);
    assert.equal(badJsonBody.ok, false);
    assert.equal(badJsonBody.definitive, true);
    assert.ok(badJsonBody.error.startsWith('bad action body:'));

    const arrayBody = await getText(`${base}/actions/hold`, { method: 'POST', body: '[1,2]' });
    assert.equal(arrayBody.status, 400);
    assert.ok(JSON.parse(arrayBody.text).error.includes('body must be a JSON object'));

    const noBody = await getText(`${base}/actions/hold`, { method: 'POST' });
    assert.equal(noBody.status, 200);
    assert.deepEqual(JSON.parse(noBody.text).echo.payload, {});
  } finally {
    await close(server);
  }

  const bare = createBoardServer({ snapshotCmd: SNAPSHOT_CMD });
  const bareBase = await listen(bare);
  try {
    const refused = await getText(`${bareBase}/actions/hold`, {
      method: 'POST', body: '{"goal_id":"G1"}',
    });
    assert.equal(refused.status, 501);
    const refusedBody = JSON.parse(refused.text);
    assert.equal(refusedBody.ok, false);
    assert.equal(refusedBody.definitive, true);
    assert.equal(refusedBody.error, 'no action command configured');
  } finally {
    await close(bare);
  }
});

// ----------------------------------------------------------------
// 6. Action command failures against Node stub scripts
// ----------------------------------------------------------------
test('6 actions: failing, non-JSON, and timed-out commands give explicit 502s', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'quest-board-view-'));
  const fail = writeScript(dir, 'fail.sh', 'echo "first line" >&2\necho "boom detail" >&2\nexit 3');
  const nonJson = writeScript(dir, 'nonjson.sh', 'printf "not json\\n"');
  const slow = writeScript(dir, 'slow.sh', 'exec sleep 3');

  const cases = [
    { actionCmd: `bash ${fail}`, expect: 'action command exited 3: boom detail' },
    { actionCmd: `bash ${nonJson}`, expect: 'action command did not print JSON' },
  ];
  for (const c of cases) {
    const server = createBoardServer({ snapshotCmd: SNAPSHOT_CMD, actionCmd: c.actionCmd });
    const base = await listen(server);
    try {
      const r = await getText(`${base}/actions/hold`, { method: 'POST', body: '{}' });
      assert.equal(r.status, 502);
      // Structured JSON: neither case carries a JSON verdict from
      // the command, so both stay definitive:false (unconfirmed).
      const body = JSON.parse(r.text);
      assert.equal(body.ok, false);
      assert.equal(body.definitive, false);
      assert.equal(body.error, c.expect);
    } finally {
      await close(server);
    }
  }

  const timed = createBoardServer({
    snapshotCmd: SNAPSHOT_CMD, actionCmd: `bash ${slow}`, actionTimeout: 0.25,
  });
  const timedBase = await listen(timed);
  try {
    const started = Date.now();
    const r = await getText(`${timedBase}/actions/hold`, { method: 'POST', body: '{}' });
    assert.equal(r.status, 502);
    const timedBody = JSON.parse(r.text);
    assert.equal(timedBody.ok, false);
    assert.equal(timedBody.definitive, false);
    assert.ok(timedBody.error.startsWith('action command failed:'), r.text);
    assert.ok(timedBody.error.includes('timed out'), r.text);
    assert.ok(Date.now() - started < 5000);
  } finally {
    await close(timed);
  }
});

// ----------------------------------------------------------------
// 7. Broken legacy snapshot command: 502, then recovery
//    (ported BrokenSnapshotServerTest, plus live-style recovery)
// ----------------------------------------------------------------
test('7 legacy broken snapshot cmd gives 502 without traceback, then recovers', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'quest-board-view-'));
  const snapFile = path.join(dir, 'snap.json');
  writeFileSync(snapFile, '{broken json');
  const cmd = `bash ${writeScript(dir, 'snap.sh', `cat "${snapFile}"`)}`;
  const server = createBoardServer({ snapshotCmd: cmd, actionCmd: ACTION_CMD });
  const base = await listen(server);
  try {
    let r = await getText(`${base}/`);
    assert.equal(r.status, 502);
    assert.ok(r.text.startsWith('snapshot unavailable:'));
    assert.ok(!r.text.includes('Traceback'));

    writeFileSync(snapFile, JSON.stringify(loadFixture()));
    r = await getText(`${base}/`);
    assert.equal(r.status, 200);
    assert.ok(r.text.includes('Assemble the fixture chassis'));

    // A command that exits nonzero fails the same closed way.
    const failing = createBoardServer({ snapshotCmd: 'false', actionCmd: ACTION_CMD });
    const failBase = await listen(failing);
    try {
      const fr = await getText(`${failBase}/`);
      assert.equal(fr.status, 502);
      assert.ok(fr.text.startsWith('snapshot unavailable: snapshot command exited 1'));
      assert.ok(!fr.text.includes('Traceback'));
    } finally {
      await close(failing);
    }
  } finally {
    await close(server);
  }
});

// ----------------------------------------------------------------
// Live stub upstream helpers (scenarios 8-9)
// ----------------------------------------------------------------
function stubBoard(marker, revision = 7) {
  return {
    schema: 'quest-board-snapshot/1',
    generated_at: '2026-01-15T12:00:00Z',
    title: 'Stub board',
    leader: LEADER,
    revision,
    goals: [{
      id: `${LEADER}/G1`, title: 'Stub goal', state: 'active',
      objectives: [{ id: `${LEADER}/O1`, title: `${marker} objective` }],
      quests: [{
        id: `${LEADER}/G1/Q1`, title: 'Stub quest', state: 'active',
        status: 'active', group: 'needs-you', waiting_on: 'human',
        ask: 'Stub ask?', latest_answer: marker, evidence: [`${marker} record`],
      }],
      done: [],
    }],
  };
}

async function startStub() {
  const stub = {
    mode: 'healthy',
    marker: 'StubHealthyMarker',
    nullField: 'objectives',
    revision: 7,
    requests: [],
    server: null,
    url: null,
  };
  stub.server = createHttpServer(async (req, res) => {
    res.on('error', () => {});
    stub.requests.push({ method: req.method, url: req.url, authorization: req.headers.authorization ?? null });
    const sendJson = (status, body) => {
      if (res.destroyed) return;
      const text = typeof body === 'string' ? body : JSON.stringify(body);
      res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) });
      res.end(text);
    };
    try {
      if (stub.mode === 'slow') {
        await new Promise((r) => setTimeout(r, 1500));
        sendJson(200, stubBoard(stub.marker, stub.revision));
      } else if (stub.mode === 'badjson') {
        sendJson(200, '{not json');
      } else if (stub.mode === 'partial') {
        const b = stubBoard(stub.marker, stub.revision);
        delete b.goals;
        sendJson(200, b);
      } else if (stub.mode === 'nullcollection') {
        const b = stubBoard(stub.marker, stub.revision);
        b.goals[0][stub.nullField] = null;
        sendJson(200, b);
      } else if (stub.mode === 'http503') {
        sendJson(503, { code: 'store_unavailable', message: 'down', field: null });
      } else if (stub.mode === 'created') {
        sendJson(201, stubBoard(stub.marker, stub.revision));
      } else if (stub.mode === 'redirect') {
        if (req.url.startsWith('/redirect-target')) {
          sendJson(200, stubBoard(stub.marker, stub.revision));
        } else {
          res.writeHead(302, { Location: '/redirect-target', 'Content-Length': 0 });
          res.end();
        }
      } else if (stub.mode === 'unauthorized') {
        sendJson(401, { code: 'unauthorized', message: 'missing or revoked token', field: 'Authorization' });
      } else {
        sendJson(200, stubBoard(stub.marker, stub.revision));
      }
    } catch { /* client timed out and went away */ }
  });
  stub.url = await listen(stub.server);
  return stub;
}

// ----------------------------------------------------------------
// 8. Live mode against a Node stub: exactly one scoped fetch per
//    load, changed response next load, token server-side only.
// ----------------------------------------------------------------
test('8 live stub: one scoped fetch per load, immediate change, token stays server-side', async () => {
  const stub = await startStub();
  const board = createBoardServer({
    questUrl: stub.url, leader: LEADER, questToken: SECRET, questTimeout: 3,
  });
  const base = await listen(board);
  try {
    let before = stub.requests.length;
    let r = await getText(`${base}/`);
    assert.equal(r.status, 200);
    assert.ok(r.text.includes('StubHealthyMarker'));
    assert.equal(r.headers.get('etag'), '"7"');
    assert.equal(r.headers.get('cache-control'), 'no-store');
    assert.equal(stub.requests.length - before, 1, 'GET / must fetch the board exactly once');
    assert.ok(!r.text.includes(SECRET), 'token must not appear in the page');

    before = stub.requests.length;
    const snap = await getText(`${base}/snapshot.json`);
    assert.equal(snap.status, 200);
    assert.equal(stub.requests.length - before, 1, 'GET /snapshot.json must fetch the board exactly once');
    const data = JSON.parse(snap.text);
    assert.equal(data.revision, 7);
    assert.equal(data.owner.name, LEADER);
    assert.ok(!snap.text.includes(SECRET), 'token must not appear in snapshot.json');

    // Every upstream call was the scoped board read carrying the
    // server-side bearer token -- nothing else, no other endpoint.
    for (const req of stub.requests) {
      assert.equal(req.method, 'GET');
      assert.equal(req.url, `/v1/leaders/${LEADER}/board`);
      assert.equal(req.authorization, `Bearer ${SECRET}`);
    }

    // A changed response appears on the next load: no files, no
    // build, no cache, no restart.
    stub.marker = 'StubChangedMarker';
    stub.revision = 8;
    r = await getText(`${base}/`);
    assert.equal(r.status, 200);
    assert.ok(r.text.includes('StubChangedMarker'));
    assert.ok(!r.text.includes('StubHealthyMarker'));
    assert.equal(r.headers.get('etag'), '"8"');

    // The fetch helper itself validates and adapts (inactive goal).
    const direct = await fetchBoardSnapshot(stub.url, LEADER, { token: SECRET, timeout: 3 });
    assert.equal(direct.goals[0].quests[0].latest_answer, 'StubChangedMarker');
  } finally {
    await close(board);
    await close(stub.server);
  }
});

// ----------------------------------------------------------------
// 9. Live failure modes: timeout, bad JSON, partial board, HTTP
//    errors all give explicit 502 unavailable and recover on
//    retry -- never a stale copy. (Ported LiveBoardUnavailableTest)
// ----------------------------------------------------------------
test('9 live stub failures: timeout/malformed/partial/HTTP errors give 502 and recover', async () => {
  const stub = await startStub();
  const board = createBoardServer({
    questUrl: stub.url, leader: LEADER, questToken: SECRET, questTimeout: 0.25,
  });
  const base = await listen(board);
  try {
    stub.mode = 'healthy';
    let r = await getText(`${base}/`);
    assert.equal(r.status, 200);
    assert.ok(r.text.includes('StubHealthyMarker'));

    stub.mode = 'slow';
    const started = Date.now();
    r = await getText(`${base}/`);
    assert.equal(r.status, 502);
    assert.ok(r.text.startsWith('quest board unavailable:'));
    assert.ok(r.text.includes('unavailable'));
    assert.ok(!r.text.includes('StubHealthyMarker'), 'no stale copy may be served');
    assert.ok(Date.now() - started < 5000);

    stub.mode = 'healthy';
    r = await getText(`${base}/`);
    assert.equal(r.status, 200);
    assert.ok(r.text.includes('StubHealthyMarker'));

    stub.mode = 'badjson';
    r = await getText(`${base}/`);
    assert.equal(r.status, 502);
    assert.ok(r.text.includes('unavailable'));
    assert.ok(!r.text.includes('StubHealthyMarker'));

    stub.mode = 'partial';
    r = await getText(`${base}/snapshot.json`);
    assert.equal(r.status, 502);
    assert.ok(r.text.includes('unavailable'));

    // Malformed HTTP 200 board: an explicit null goal collection
    // (objectives/quests/done) is not an absent field. Neither GET /
    // nor GET /snapshot.json may serve it as a successful board;
    // each answers the explicit 502 unavailable after exactly one
    // scoped fetch, and the next healthy load recovers.
    for (const field of ['objectives', 'quests', 'done']) {
      stub.mode = 'nullcollection';
      stub.nullField = field;

      let before = stub.requests.length;
      r = await getText(`${base}/`);
      assert.equal(r.status, 502, `null ${field}: GET / must not serve a successful page`);
      assert.ok(r.text.startsWith('quest board unavailable:'), r.text);
      assert.ok(r.text.includes(`${field} must be an array`), r.text);
      assert.ok(!r.text.includes('StubHealthyMarker'), 'no board may be served from null collections');
      assert.equal(stub.requests.length - before, 1, 'GET / must fetch the board exactly once');

      before = stub.requests.length;
      r = await getText(`${base}/snapshot.json`);
      assert.equal(r.status, 502, `null ${field}: GET /snapshot.json must not serve a successful snapshot`);
      assert.ok(r.text.includes(`${field} must be an array`), r.text);
      assert.ok(!r.text.includes('StubHealthyMarker'));
      assert.equal(stub.requests.length - before, 1, 'GET /snapshot.json must fetch the board exactly once');
    }

    stub.mode = 'healthy';
    r = await getText(`${base}/`);
    assert.equal(r.status, 200);
    assert.ok(r.text.includes('StubHealthyMarker'));

    stub.mode = 'http503';
    r = await getText(`${base}/`);
    assert.equal(r.status, 502);
    assert.ok(r.text.includes('HTTP 503: down'));

    stub.mode = 'unauthorized';
    r = await getText(`${base}/`);
    assert.equal(r.status, 502);
    assert.ok(r.text.includes('HTTP 401'));
    assert.ok(!r.text.includes(SECRET), 'refusals must not echo the token');

    stub.mode = 'healthy';
    r = await getText(`${base}/`);
    assert.equal(r.status, 200);
    assert.ok(r.text.includes('StubHealthyMarker'));
  } finally {
    await close(board);
    await close(stub.server);
  }

  // Unreachable upstream (closed port) is the same explicit 502.
  const deadPort = await freePort();
  const dead = createBoardServer({
    questUrl: `http://127.0.0.1:${deadPort}`, leader: LEADER,
    questToken: SECRET, questTimeout: 1,
  });
  const deadBase = await listen(dead);
  try {
    const r = await getText(`${deadBase}/`);
    assert.equal(r.status, 502);
    assert.ok(r.text.includes('unavailable'));
  } finally {
    await close(dead);
  }
});

// ----------------------------------------------------------------
// 11. Only HTTP 200 is a board: a 201 (resp.ok === true) must give
//     the explicit 502 unavailable and recover, and a redirect must
//     not turn into a second scoped fetch that serves the board.
// ----------------------------------------------------------------
test('11 live stub: non-200 board responses are rejected, redirects not followed', async () => {
  // Unit, no network: an injected 201 Response carrying a valid
  // board is still a failure (resp.ok accepts 201; status must be
  // exactly 200), and the fetch must opt out of redirect following.
  let capturedOpts = null;
  let injectedCalls = 0;
  const fetch201 = async (_url, opts) => {
    injectedCalls += 1;
    capturedOpts = opts;
    return new Response(JSON.stringify(stubBoard('Injected201Marker', 7)), {
      status: 201, headers: { 'Content-Type': 'application/json' },
    });
  };
  await assert.rejects(
    fetchBoardSnapshot('http://127.0.0.1:9', LEADER, { token: SECRET, timeout: 3, fetchImpl: fetch201 }),
    (err) => err instanceof SnapshotError && err.message.includes('HTTP 201'),
  );
  assert.equal(injectedCalls, 1);
  assert.equal(capturedOpts?.redirect, 'error', 'board fetch must not follow redirects');

  // Other non-200 statuses carrying a valid board are equally not
  // a board, and a response that arrived via a followed redirect
  // (redirected === true on a 200) must never be served either:
  // the one scoped fetch must not silently become a second fetch
  // to some other board.
  const boardJson = JSON.stringify(stubBoard('InjectedNon200Marker', 7));
  const fakeBoardResponse = (extra) => ({
    ok: true,
    status: 200,
    redirected: false,
    text: async () => boardJson,
    arrayBuffer: async () => new TextEncoder().encode(boardJson).buffer,
    ...extra,
  });
  for (const [label, fake, needle] of [
    ['204', fakeBoardResponse({ status: 204 }), 'HTTP 204'],
    ['302', fakeBoardResponse({ status: 302 }), 'HTTP 302'],
    ['redirected 200', fakeBoardResponse({ redirected: true }), 'redirect'],
  ]) {
    let calls = 0;
    const fakeFetch = async () => { calls += 1; return fake; };
    await assert.rejects(
      fetchBoardSnapshot('http://127.0.0.1:9', LEADER, { token: SECRET, timeout: 3, fetchImpl: fakeFetch }),
      (err) => err instanceof SnapshotError && err.message.includes(needle),
      `${label} board response must be rejected`,
    );
    assert.equal(calls, 1, `${label}: exactly one scoped fetch`);
  }

  const stub = await startStub();
  const board = createBoardServer({
    questUrl: stub.url, leader: LEADER, questToken: SECRET, questTimeout: 3,
  });
  const base = await listen(board);
  try {
    stub.mode = 'created';
    let before = stub.requests.length;
    let r = await getText(`${base}/`);
    assert.equal(r.status, 502, 'a 201 board must not become a successful page');
    assert.ok(r.text.startsWith('quest board unavailable:'));
    assert.ok(r.text.includes('HTTP 201'));
    assert.ok(!r.text.includes('StubHealthyMarker'), 'no board may be served from a 201');
    assert.equal(stub.requests.length - before, 1, 'GET / must fetch the board exactly once');

    before = stub.requests.length;
    r = await getText(`${base}/snapshot.json`);
    assert.equal(r.status, 502, 'a 201 board must not become a successful snapshot');
    assert.ok(r.text.includes('HTTP 201'));
    assert.equal(stub.requests.length - before, 1);

    stub.mode = 'redirect';
    before = stub.requests.length;
    r = await getText(`${base}/`);
    assert.equal(r.status, 502, 'a redirect must not be followed into a successful page');
    assert.ok(r.text.includes('unavailable'));
    assert.ok(!r.text.includes('StubHealthyMarker'), 'redirect target board must not be served');
    assert.equal(
      stub.requests.length - before, 1,
      'a redirect must not turn into an additional scoped fetch',
    );

    // Recovery on retry once the upstream answers 200 again.
    stub.mode = 'healthy';
    r = await getText(`${base}/`);
    assert.equal(r.status, 200);
    assert.ok(r.text.includes('StubHealthyMarker'));
  } finally {
    await close(board);
    await close(stub.server);
  }
});

// ----------------------------------------------------------------
// 10. Real Node service fake + spawned board bin, end to end.
//     (token supplied via --quest-token-file; fake request log
//     proves only scoped board reads, with redacted auth)
// ----------------------------------------------------------------
function fullObjective(n, goalN, questN) {
  return {
    id: `${LEADER}/O${n}`, leader: LEADER,
    title: `Objective record ${n}`, label: null, owner: `leader:${LEADER}`,
    session: 'claude:session-view-1', raised_in: 'claude:session-view-1',
    status: 'active', waiting_on: 'owner', check_by: '2026-02-01',
    goal_id: `${LEADER}/G${goalN}`, quest: `${LEADER}/G${goalN}/Q${questN}`,
    no_goal_reason: null, parent: null, depends_on: [], keys: [], skip: false,
    action_class: 'internal', done_tier: 'file', done_check: null,
    client: null, wake: false, handed_over: false, reported: false,
    ask: null, asked_at: null, proposal_ids: [], recommendations: null,
    dealer_issue: null, routine_id: null, routine_firing_id: null, version: 1,
  };
}

function fakeState(answer, record, extraObjectives = []) {
  const objective = fullObjective(1, 1, 1);
  objective.title = 'Calibrate the view fixture arm';
  objective.detail = 'Bench calibration only';
  return {
    tokens: [{
      id: 'tok-view-read', secret: SECRET, leader: LEADER,
      label: 'view fixture reader', scopes: [`read:${LEADER}`],
      session: null, run: null, revoked: false, version: 1,
    }],
    objectives: extraObjectives,
    boards: {
      [LEADER]: {
        schema: 'quest-board-snapshot/1',
        generated_at: '2026-01-15T12:00:00Z',
        title: 'View fixture board',
        leader: LEADER,
        goals: [{
          id: `${LEADER}/G1`, title: 'Ship the view fixture robot',
          state: 'active', why: 'Prove the view fixture workflow',
          done_when: 'The view fixture robot completes the course',
          objectives: [objective],
          quests: [{
            id: `${LEADER}/G1/Q1`, leader: LEADER, goal_id: `${LEADER}/G1`,
            title: 'Assemble the view fixture chassis',
            summary: answer, state: 'active', done_when: null,
            by: null, done: null, version: 1,
            status: 'active', group: 'needs-you', waiting_on: 'human',
            ask: 'Which view fixture colour?',
            latest_answer: answer, next: 'Apply the saved answer',
            updated: '2026-01-14', check_by: '2026-01-20',
            evidence: [record],
          }],
          done: [],
        }],
      },
    },
  };
}

async function httpJson(method, url, body, token) {
  const res = await fetch(url, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { /* keep null */ }
  return { status: res.status, body: parsed, text };
}

test('10 live bins: spawned fake + board serve changed revisions, scoped reads only', async () => {
  const fakePort = await freePort();
  const pagePort = await freePort();
  const fakeUrl = `http://127.0.0.1:${fakePort}`;
  const pageUrl = `http://127.0.0.1:${pagePort}`;
  const dir = mkdtempSync(path.join(tmpdir(), 'quest-board-view-'));
  const tokenFile = path.join(dir, 'token.txt');
  writeFileSync(tokenFile, `${SECRET}\n`);

  spawnBin('bin/quest-service.mjs', ['fake', '--host', '127.0.0.1', '--port', String(fakePort)]);
  await waitFor(`${fakeUrl}/__fake/requests`, 20000);
  spawnBin('bin/quest-board', [
    'serve', '--quest-url', fakeUrl, '--leader', LEADER,
    '--quest-token-file', tokenFile,
    '--action-cmd', ACTION_CMD,
    '--host', '127.0.0.1', '--port', String(pagePort),
  ]);
  await waitFor(`${pageUrl}/healthz`, 20000);

  try {
    let put = await httpJson('PUT', `${fakeUrl}/__fake/state`, fakeState('View answer one', 'View record one'));
    assert.equal(put.status, 200, put.text);
    let upstream = await httpJson('GET', `${fakeUrl}/v1/leaders/${LEADER}/board`, undefined, SECRET);
    assert.equal(upstream.status, 200, upstream.text);

    let page = await getText(`${pageUrl}/`);
    assert.equal(page.status, 200);
    assert.ok(page.text.includes('View answer one'));
    assert.ok(!page.text.includes('View record one'), 'evidence (run logs) never on the page');
    assert.equal(page.headers.get('etag'), `"${upstream.body.revision}"`);
    assert.ok(!page.text.includes(SECRET));

    const extra = [901, 902].map((n) => fullObjective(n, 1, 1));
    put = await httpJson('PUT', `${fakeUrl}/__fake/state`, fakeState('View answer two', 'View record two', extra));
    assert.equal(put.status, 200, put.text);
    upstream = await httpJson('GET', `${fakeUrl}/v1/leaders/${LEADER}/board`, undefined, SECRET);

    page = await getText(`${pageUrl}/`);
    assert.equal(page.status, 200);
    assert.ok(page.text.includes('View answer two'));
    assert.ok(!page.text.includes('View record two'), 'evidence (run logs) never on the page');
    assert.ok(!page.text.includes('View answer one'));
    assert.equal(page.headers.get('etag'), `"${upstream.body.revision}"`);

    const snap = await getText(`${pageUrl}/snapshot.json`);
    const data = JSON.parse(snap.text);
    assert.equal(data.revision, upstream.body.revision);
    assert.equal(data.goals[0].quests[0].latest_answer, 'View answer two');
    assert.deepEqual(data.goals[0].quests[0].evidence, ['View record two']);

    const action = await httpJson('POST', `${pageUrl}/actions/hold`, { goal_id: 'mara/G1', quest_id: 'mara/G1/Q1' });
    assert.equal(action.status, 200, action.text);
    assert.equal(action.body.ok, true);
    assert.equal(action.body.echo.payload.quest_id, 'mara/G1/Q1');

    // The fake saw only scoped board reads on /v1/* (plus the
    // action, which is local), and its record redacts the token.
    const recorded = await httpJson('GET', `${fakeUrl}/__fake/requests`);
    assert.equal(recorded.status, 200);
    const v1 = recorded.body.requests.filter((r) => r.path.startsWith('/v1/'));
    assert.ok(v1.length >= 2);
    for (const r of v1) {
      assert.equal(r.method, 'GET');
      assert.equal(r.path, `/v1/leaders/${LEADER}/board`);
      assert.equal(r.headers.authorization, 'Bearer <redacted>');
    }
    assert.ok(!JSON.stringify(recorded.body).includes(SECRET));

    // Python parity: a failed fake-control call records (the
    // dispatcher's error path), a successful one does not.
    const bogus = await httpJson('GET', `${fakeUrl}/__fake/bogus`);
    assert.equal(bogus.status, 404);
    const recorded2 = await httpJson('GET', `${fakeUrl}/__fake/requests`);
    assert.ok(recorded2.body.requests.some(
      (r) => r.path === '/__fake/bogus' && r.status === 404 && r.operation_id === null));
  } finally {
    // Children are killed by the after() hook; a fresh board bin
    // in scenario 11 uses a different port.
  }
});

// ----------------------------------------------------------------
// 11. CLI surface (ported CliTest + LiveBoardCliTest)
// ----------------------------------------------------------------
test('11 CLI: --version, validate, and serve source rules', async () => {
  for (const bin of ['bin/quest-board', 'bin/quest-board.mjs']) {
    const v = await runCli(bin, ['--version']);
    assert.equal(v.status, 0, `${bin} --version`);
    assert.equal(v.stdout.trim(), BOARD_VERSION);
  }

  const okFile = path.join(FIXTURES, 'snapshot.json');
  const ok = await runCli('bin/quest-board', ['validate', okFile]);
  assert.equal(ok.status, 0);
  assert.equal(ok.stdout, 'ok\n');

  const dir = mkdtempSync(path.join(tmpdir(), 'quest-board-view-'));
  const badFile = path.join(dir, 'bad.json');
  const badDoc = loadFixture();
  badDoc.schema = 'quest-board-snapshot/2';
  writeFileSync(badFile, JSON.stringify(badDoc));
  const bad = await runCli('bin/quest-board', ['validate', badFile]);
  assert.equal(bad.status, 1);
  assert.ok(bad.stderr.startsWith('invalid snapshot:'));

  const missing = await runCli('bin/quest-board', ['validate', path.join(dir, 'nope.json')]);
  assert.equal(missing.status, 1);
  assert.ok(missing.stderr.startsWith('invalid snapshot:'));

  const sourceCases = [
    { args: ['serve'], message: 'pass exactly one of --snapshot-cmd and --quest-url' },
    { args: ['serve', '--snapshot-cmd', 'x', '--quest-url', 'http://127.0.0.1:9', '--leader', LEADER],
      message: 'pass exactly one of --snapshot-cmd and --quest-url' },
    { args: ['serve', '--quest-url', 'http://127.0.0.1:9'],
      message: '--leader is required with --quest-url' },
    { args: ['serve', '--snapshot-cmd', 'x', '--leader', LEADER],
      message: '--leader requires --quest-url' },
    { args: ['serve', '--quest-url', 'http://127.0.0.1:9', '--leader', LEADER, '--quest-timeout', '0'],
      message: '--quest-timeout must be positive' },
  ];
  for (const c of sourceCases) {
    const r = await runCli('bin/quest-board', c.args);
    assert.equal(r.status, 2, c.args.join(' '));
    assert.ok(r.stderr.includes(`quest-board serve: ${c.message}`),
      `stderr ${JSON.stringify(r.stderr)} missing ${c.message}`);
  }

  const noArgs = await runCli('bin/quest-board', []);
  assert.equal(noArgs.status, 2);
});

// ----------------------------------------------------------------
// 12. CLI legacy serve bin end to end (spawned process)
// ----------------------------------------------------------------
test('12 CLI legacy serve bin: spawned server answers page and action', async () => {
  const pagePort = await freePort();
  const pageUrl = `http://127.0.0.1:${pagePort}`;
  spawnBin('bin/quest-board', [
    'serve',
    '--snapshot-cmd', `bash ${path.join(FIXTURES, 'snapshot-cmd.sh')}`,
    '--action-cmd', `bash ${path.join(FIXTURES, 'action-cmd.sh')}`,
    '--host', '127.0.0.1', '--port', String(pagePort),
  ]);
  await waitFor(`${pageUrl}/healthz`, 20000);

  const page = await getText(`${pageUrl}/`);
  assert.equal(page.status, 200);
  assert.ok(page.text.includes('Assemble the fixture chassis'));

  const snap = await getText(`${pageUrl}/snapshot.json`);
  assert.equal(JSON.parse(snap.text).schema, 'quest-board-snapshot/1');

  const action = await httpJson('POST', `${pageUrl}/actions/resume`, { goal_id: 'G1', quest_id: 'G1/Q2' });
  assert.equal(action.status, 200, action.text);
  assert.equal(action.body.action, 'resume');
  assert.equal(action.body.echo.payload.quest_id, 'G1/Q2');
});

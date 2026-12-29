// NOT-1659: Node `quest` client/CLI compatibility replay.
// Replays the test_quest_service.py CLI matrix (objectives accept
// refusal, result --check trio, transport exit 2) plus the client.py
// wire contract through a fixture transport that records argv-level
// requests (method, path, headers, body) and returns recorded
// responses. Run: node --test runtime/test/cli.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { runQuest } from '../src/cli.mjs';
import { OPENAPI_PATH, compareCliResult, runCli, seedTwoLeaders, startService } from '../src/harness.mjs';
import { loadOpenApi } from '../src/registry.mjs';

const SECRET = 'supersecret-token-value';

function fixtureTransport(responder) {
  const requests = [];
  const fetchImpl = async (url, init = {}) => {
    const rec = {
      url: String(url),
      method: init.method ?? 'GET',
      headers: { ...(init.headers ?? {}) },
      body: init.body ?? null,
    };
    requests.push(rec);
    const r = typeof responder === 'function' ? responder(rec, requests.length - 1) : responder;
    if (r instanceof Error) throw r;
    if (r && typeof r === 'object' && 'throw' in r) throw r.throw;
    const status = r?.status ?? 200;
    const text = r?.text !== undefined ? r.text : (r?.body == null ? '' : JSON.stringify(r.body));
    return new Response(status === 204 || status === 304 ? null : text, {
      status,
      headers: r?.headers ?? { 'Content-Type': 'application/json' },
    });
  };
  return { fetchImpl, requests };
}

async function runFixture(argv, responder, { stdinText = '', env = {} } = {}) {
  const cap = fixtureTransport(responder);
  let stdout = '';
  let stderr = '';
  const code = await runQuest(argv, {
    stdinText,
    fetchImpl: cap.fetchImpl,
    env,
    writeStdout: (s) => { stdout += s; },
    writeStderr: (s) => { stderr += s; },
  });
  return { code, stdout, stderr, requests: cap.requests };
}

function pathOf(req) {
  const u = new URL(req.url);
  return `${u.pathname}${u.search}`;
}

function bodyOf(req) {
  return req.body == null ? null : JSON.parse(req.body);
}

test('1 replay: objectives accept refusal carries argv, raw slash path, headers and exit 1', async () => {
  // test_quest_service.py::TestFakeServer.test_quest_command_against_fake
  const argv = ['--base-url', 'http://127.0.0.1:8765', '--token', 'qs-write', '--json',
    'objectives', 'accept', '--leader', 'mara', '--id', 'mara/O1',
    '--if-match', '1', '--idempotency-key', 'cli-accept-1'];
  const recorded = { status: 422, body: { code: 'not_handed_over', message: 'no', field: 'handed_over' } };
  const first = await runFixture(argv, recorded);
  assert.equal(first.code, 1);
  // Python cli.py prints json.dumps(result): ', ' / ': ' separators.
  assert.equal(first.stdout, '{"code": "not_handed_over", "message": "no", "field": "handed_over"}\n');
  assert.equal(first.stderr, '');
  assert.equal(first.requests.length, 1);
  assert.equal(first.requests[0].method, 'POST');
  // Python client interpolates ids raw: slashes are path separators, not %2F.
  assert.equal(pathOf(first.requests[0]), '/v1/leaders/mara/objectives/mara/O1/accept');
  assert.deepEqual(first.requests[0].headers, {
    'Content-Type': 'application/json',
    Authorization: 'Bearer qs-write',
    'Idempotency-Key': 'cli-accept-1',
    'If-Match': '1',
  });
  assert.deepEqual(bodyOf(first.requests[0]), {});
  // Retry with the same key: identical recorded request.
  const retry = await runFixture(argv, recorded);
  assert.deepEqual(retry.requests, first.requests);
});

test('2 result submission: stdin, --check fields, --input, --run override', async () => {
  const valid = { schema: 'agent-result/1', run: 'r1', status: 'complete', summary: 'ok' };
  const check = async (payload) => runFixture(
    ['result', 'submit', '--check'], { status: 200, body: {} },
    { stdinText: typeof payload === 'string' ? payload : JSON.stringify(payload) });
  assert.deepEqual(await check(valid), { code: 0, stdout: '', stderr: '', requests: [] });
  const missingRun = await check({ schema: 'agent-result/1', status: 'complete', summary: 'ok' });
  assert.equal(missingRun.code, 1);
  assert.equal(missingRun.stderr, 'invalid agent-result/1 at /run: required field missing\n');
  const badStatus = await check({ ...valid, status: 'banana' });
  assert.equal(badStatus.code, 1);
  assert.equal(badStatus.stderr, "invalid agent-result/1 at /status: 'banana' not in ['complete', 'failed', 'uncertain']\n");
  const badSchema = await check({ ...valid, schema: 'agent-result/9' });
  assert.equal(badSchema.code, 1);
  assert.equal(badSchema.stderr, "invalid agent-result/1 at /schema: must equal 'agent-result/1'\n");
  const nonObject = await check('123');
  assert.equal(nonObject.code, 1);
  assert.equal(nonObject.stderr, 'invalid agent-result/1 at /: expected type object, got int\n');
  // Python json.loads keeps 1.0 a float (not int 1) for diagnostics.
  const floatPayload = await check('1.0');
  assert.equal(floatPayload.code, 1);
  assert.equal(floatPayload.stderr, 'invalid agent-result/1 at /: expected type object, got float\n');
  const notJson = await check('not json');
  assert.equal(notJson.code, 2);
  assert.equal(notJson.stderr, 'invalid agent-result/1 at /: input is not valid JSON\n');
  const nested = await check({ ...valid, verified: [{ claim: 'did a thing' }] });
  assert.equal(nested.code, 1);
  assert.match(nested.stderr, /at \/verified\/0\/failed_first: required field missing/);
  assert.match(nested.stderr, /at \/verified\/0\/passes_now: required field missing/);

  // Submission from stdin records the exact payload body and retry key.
  const submitted = await runFixture(
    ['--token', 'qs-run', 'result', 'submit', '--idempotency-key', 'res-1'],
    { status: 201, body: { run: 'r1', status: 'complete' } },
    { stdinText: JSON.stringify(valid) });
  assert.equal(submitted.code, 0, submitted.stderr);
  assert.equal(submitted.stdout, '{"run": "r1", "status": "complete"}\n');
  assert.equal(submitted.requests[0].method, 'POST');
  assert.equal(pathOf(submitted.requests[0]), '/v1/runs/r1/result');
  assert.deepEqual(bodyOf(submitted.requests[0]), valid);
  // client.py sends json.dumps(body): default separators, ASCII-escaped.
  assert.equal(submitted.requests[0].body,
    '{"schema": "agent-result/1", "run": "r1", "status": "complete", "summary": "ok"}');
  assert.deepEqual(submitted.requests[0].headers, {
    'Content-Type': 'application/json',
    Authorization: 'Bearer qs-run',
    'Idempotency-Key': 'res-1',
  });
  // Stdin floats keep Python spelling on the wire: 1.0 stays 1.0, int 1 bare.
  const floatSubmitted = await runFixture(
    ['--token', 'qs-run', 'result', 'submit', '--idempotency-key', 'res-float'],
    { status: 201, body: { run: 'r1' } },
    { stdinText: '{"schema":"agent-result/1","run":"r1","status":"complete","summary":"ok","ratio":1.0,"count":1}' });
  assert.equal(floatSubmitted.code, 0, floatSubmitted.stderr);
  assert.equal(floatSubmitted.requests[0].body,
    '{"schema": "agent-result/1", "run": "r1", "status": "complete", "summary": "ok", "ratio": 1.0, "count": 1}');
  // --run overrides body.run for the path only.
  const overridden = await runFixture(
    ['--token', 'qs-run', 'result', 'submit', '--run', 'r-other'],
    { status: 201, body: { run: 'r-other' } },
    { stdinText: JSON.stringify(valid) });
  assert.equal(pathOf(overridden.requests[0]), '/v1/runs/r-other/result');
  assert.deepEqual(bodyOf(overridden.requests[0]), valid);
  // Missing run anywhere: exit 2, no request.
  const noRun = await runFixture(
    ['result', 'submit'], { status: 201, body: {} },
    { stdinText: '{"schema":"agent-result/1","status":"complete","summary":"ok"}' });
  assert.equal(noRun.code, 2);
  assert.equal(noRun.stderr, 'invalid agent-result/1 at /run: run required (--run or body.run)\n');
  assert.equal(noRun.requests.length, 0);
  // --input reads the payload from a file instead of stdin.
  const dir = mkdtempSync(join(tmpdir(), 'quest-cli-'));
  const inputPath = join(dir, 'result.json');
  writeFileSync(inputPath, JSON.stringify(valid));
  const fromFile = await runFixture(
    ['--token', 'qs-run', 'result', 'submit', '--input', inputPath],
    { status: 201, body: { run: 'r1' } });
  assert.equal(fromFile.code, 0, fromFile.stderr);
  assert.deepEqual(bodyOf(fromFile.requests[0]), valid);
  // A field refusal on submit is exit 1 with the error JSON on stdout.
  const refused = await runFixture(
    ['--token', 'qs-run', 'result', 'submit'],
    { status: 409, body: { code: 'result_locked', message: 'locked', field: 'run' } },
    { stdinText: JSON.stringify(valid) });
  assert.equal(refused.code, 1);
  assert.equal(refused.stdout, '{"code": "result_locked", "message": "locked", "field": "run"}\n');
  assert.equal(refused.stderr, '');
});

test('3 imports, events, claims and objective queries: methods, paths, encoding', async () => {
  const seq = [
    { status: 201, body: { id: 'imp-1' } },
    { status: 200, body: { id: 'imp-1' } },
    { status: 200, body: { id: 'imp-1' } },
    { status: 200, body: { id: 'imp-1', state: 'active' } },
    { status: 200, body: { id: 'imp-1', state: 'aborted' } },
    { status: 200, body: { items: [] } },
    { status: 200, body: { items: [] } },
    { status: 200, body: { items: [] } },
    { status: 200, body: { items: [] } },
  ];
  const results = [];
  const run = async (argv) => {
    const r = await runFixture(argv, () => seq[results.length]);
    results.push(r);
    return r;
  };
  const tok = ['--token', 'qs-admin'];
  await run([...tok, 'imports', 'create', '--set', 'leader=mara', '--set', 'source="long paste"', '--idempotency-key', 'imp-1']);
  await run([...tok, 'imports', 'get', '--id', 'imp-1']);
  await run([...tok, 'imports', 'update', '--id', 'imp-1', '--if-match', '2', '--set', 'state="paused"', '--idempotency-key', 'imp-2']);
  await run([...tok, 'imports', 'activate', '--id', 'imp-1', '--idempotency-key', 'imp-3']);
  await run([...tok, 'imports', 'abort', '--id', 'imp-1', '--idempotency-key', 'imp-4']);
  await run([...tok, 'events', 'list', '--after', '41']);
  await run([...tok, 'events', 'list']);
  await run([...tok, 'claims', 'list', '--key', 'a b/c&d']);
  await run([...tok, 'objectives', 'list', '--leader', 'mara', '--status', 'in progress', '--quest', 'q/x y']);

  const seen = results.map((r) => [r.requests[0].method, pathOf(r.requests[0])]);
  assert.deepEqual(seen, [
    ['POST', '/v1/imports'],
    ['GET', '/v1/imports/imp-1'],
    ['PUT', '/v1/imports/imp-1'],
    ['POST', '/v1/imports/imp-1/activate'],
    ['POST', '/v1/imports/imp-1/abort'],
    ['GET', '/v1/events?after=41'],
    ['GET', '/v1/events'],
    // Python urllib.parse.quote (safe='/'): space -> %20, slash kept.
    ['GET', '/v1/claims?key=a%20b/c%26d'],
    // Python urllib.parse.urlencode (quote_plus): space -> +, slash -> %2F.
    ['GET', '/v1/leaders/mara/objectives?status=in+progress&quest=q%2Fx+y'],
  ]);
  assert.deepEqual(bodyOf(results[0].requests[0]), { leader: 'mara', source: 'long paste' });
  assert.deepEqual(bodyOf(results[2].requests[0]), { state: 'paused' });
  assert.equal(results[2].requests[0].headers['If-Match'], '2');
  // GETs carry no Idempotency-Key even though they are recorded.
  for (const i of [1, 5, 6, 7, 8]) {
    assert.equal(results[i].requests[0].headers['Idempotency-Key'], undefined, `case ${i}`);
    assert.equal(results[i].requests[0].body, null, `case ${i}`);
  }
  for (const r of results) assert.equal(r.code, 0, r.stderr);
});

test('4 token sources: --token, env token, plain-text token file; file wins', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'quest-cli-'));
  const tokenPath = join(dir, 'token');
  writeFileSync(tokenPath, '  filetok\n');
  const authOf = async (argv, env) => {
    const r = await runFixture(argv, { status: 200, body: { items: [] } }, { env });
    assert.equal(r.code, 0, r.stderr);
    return r.requests[0].headers.Authorization;
  };
  const list = ['goals', 'list', '--leader', 'mara'];
  assert.equal(await authOf(['--token', 'flagtok', ...list], {}), 'Bearer flagtok');
  assert.equal(await authOf(list, { QUEST_SERVICE_TOKEN: 'envtok' }), 'Bearer envtok');
  assert.equal(await authOf(['--token', 'flagtok', ...list], { QUEST_SERVICE_TOKEN: 'envtok' }), 'Bearer flagtok');
  // client.py token_file: plain text, stripped — not JSON.
  assert.equal(await authOf(['--token-file', tokenPath, ...list], {}), 'Bearer filetok');
  assert.equal(await authOf(list, { QUEST_SERVICE_TOKEN_FILE: tokenPath }), 'Bearer filetok');
  // Python QuestClient overwrites token with the token-file content.
  assert.equal(
    await authOf(['--token', 'flagtok', '--token-file', tokenPath, ...list], { QUEST_SERVICE_TOKEN: 'envtok' }),
    'Bearer filetok',
  );
  // Env base URL with a path prefix lands before /v1 (client prefix).
  const prefixed = await runFixture(list, { status: 200, body: { items: [] } },
    { env: { QUEST_SERVICE_URL: 'http://127.0.0.1:9999/prefix/', QUEST_SERVICE_TOKEN: 'envtok' } });
  assert.equal(new URL(prefixed.requests[0].url).port, '9999');
  assert.equal(pathOf(prefixed.requests[0]), '/prefix/v1/leaders/mara/goals');
  // No credential material in command output on a refusal.
  const refused = await runFixture(
    ['--token', SECRET, ...list],
    { status: 401, body: { code: 'unauthorized', message: 'missing or revoked token', field: 'Authorization' } });
  assert.equal(refused.code, 1);
  assert.ok(!refused.stdout.includes(SECRET) && !refused.stderr.includes(SECRET));
  assert.ok(!`${refused.stdout}${refused.stderr}`.includes('Bearer'));
});

test('5 body collection: flag mapping, --set parsing, special bodies', async () => {
  const bodies = [];
  const run = async (argv) => {
    const r = await runFixture(argv, { status: 200, body: { ok: true } });
    assert.equal(r.code, 0, `${argv.join(' ')}: ${r.stderr}`);
    bodies.push(r);
    return r.requests[0];
  };
  const tok = ['--token', 'qs-write'];
  let req = await run([...tok, 'goals', 'create', '--leader', 'mara', '--title', 'T', '--body', 'b text',
    '--priority', '3', '--review-date', '2026-03-01',
    '--set', 'extra={"x":1}', '--set', 'flag=true', '--set', 'plain=mara', '--set', 'novalue']);
  assert.deepEqual(bodyOf(req), {
    title: 'T', body: 'b text', priority: 3, review_date: '2026-03-01',
    extra: { x: 1 }, flag: true, plain: 'mara', novalue: '',
  });
  // Raw wire bytes are Python json.dumps(body): ', ' / ': ' separators.
  assert.equal(req.body, '{"title": "T", "body": "b text", "priority": 3, '
    + '"review_date": "2026-03-01", "extra": {"x": 1}, "flag": true, '
    + '"plain": "mara", "novalue": ""}');
  req = await run([...tok, 'quests', 'create', '--leader', 'mara', '--goal', 'mara/G1',
    '--title', 'Q', '--done-when', 'when done', '--check-by', '2026-01-01']);
  assert.deepEqual(bodyOf(req), { goal_id: 'mara/G1', title: 'Q', done_when: 'when done', check_by: '2026-01-01' });
  req = await run([...tok, 'objectives', 'update', '--leader', 'mara', '--id', 'mara/O1',
    '--title', 'Orig', '--set', 'title=Override']);
  assert.deepEqual(bodyOf(req), { title: 'Override' });
  // cli.py run-end always stamps run/state keys (null when absent).
  req = await run([...tok, 'objectives', 'run-end', '--leader', 'mara', '--id', 'mara/O1']);
  assert.equal(pathOf(req), '/v1/leaders/mara/objectives/mara/O1/run-end');
  assert.deepEqual(bodyOf(req), { run: null, state: null });
  req = await run([...tok, 'objectives', 'run-end', '--leader', 'mara', '--id', 'mara/O1',
    '--run', 'r9', '--state', 'complete']);
  assert.deepEqual(bodyOf(req), { run: 'r9', state: 'complete' });
  req = await run([...tok, 'tokens', 'create', '--label', 'L', '--token-run', 'run-9',
    '--scope', 'read:mara', '--scope', 'write:mara', '--set', 'leader=mara', '--if-match', '7']);
  assert.deepEqual(bodyOf(req), { label: 'L', run: 'run-9', scopes: ['read:mara', 'write:mara'], leader: 'mara' });
  assert.equal(req.headers['If-Match'], undefined);
  req = await run([...tok, 'auto-start', 'put', '--leader', 'mara', '--enabled', '--if-match', '7']);
  assert.equal(req.method, 'PUT');
  assert.equal(pathOf(req), '/v1/auto-start');
  assert.deepEqual(bodyOf(req), { leader: 'mara', enabled: true });
  assert.equal(req.headers['If-Match'], undefined);
  req = await run([...tok, 'routines', 'create', '--leader', 'mara', '--id', 'nightly',
    '--schedule', '0 9 * * *', '--hosted-scheduler']);
  assert.deepEqual(bodyOf(req), { hosted_scheduler: true, schedule: '0 9 * * *', id: 'nightly' });
  req = await run([...tok, 'focus', 'set', '--leader', 'mara', '--focus', 'q1', '--focus', 'q2']);
  assert.equal(req.method, 'PUT');
  assert.deepEqual(bodyOf(req), { focus: ['q1', 'q2'] });
  // Python json.dumps defaults: ensure_ascii escapes non-ASCII as
  // \uXXXX (astral characters as surrogate pairs), and floats use
  // Python repr spelling (1e-07, not JS 1e-7).
  req = await run([...tok, 'goals', 'create', '--leader', 'mara',
    '--title', 'héllo 😀', '--set', 'note="café"', '--set', 'ratio=1.5', '--set', 'tiny=1e-07']);
  assert.equal(req.body, '{"title": "h\\u00e9llo \\ud83d\\ude00", "note": "caf\\u00e9", '
    + '"ratio": 1.5, "tiny": 1e-07}');
  assert.deepEqual(bodyOf(req), { title: 'héllo 😀', note: 'café', ratio: 1.5, tiny: 1e-7 });
  // Python distinguishes int 1 from float 1.0 through loads/dumps:
  // integral floats keep their `.0` Python spelling in request bytes
  // (1e2 -> 100.0), ints stay bare, nested and big values included.
  req = await run([...tok, 'goals', 'create', '--leader', 'mara',
    '--set', 'ratio=1.0', '--set', 'count=1', '--set', 'exp=1e2', '--set', 'zero=0.0',
    '--set', 'nested={"x":1.0,"y":[1.0,2]}', '--set', 'big=12345678901234567890']);
  assert.equal(req.body, '{"ratio": 1.0, "count": 1, "exp": 100.0, "zero": 0.0, '
    + '"nested": {"x": 1.0, "y": [1.0, 2]}, "big": 12345678901234567890}');
  // A recorded response containing 1.0 prints with Python spelling on stdout.
  const floatResp = await runFixture([...tok, 'goals', 'list', '--leader', 'mara'],
    { status: 200, text: '{"ratio": 1.0, "nested": {"x": 1.0}, "items": [1.0, 1]}' });
  assert.equal(floatResp.code, 0, floatResp.stderr);
  assert.equal(floatResp.stdout, '{"ratio": 1.0, "nested": {"x": 1.0}, "items": [1.0, 1]}\n');
});

test('5b large Python int flags stay exact in header, body and query; +1/01 accepted', async () => {
  const tok = ['--token', 'qs-write'];
  const big = await runFixture(
    [...tok, 'goals', 'create', '--leader', 'mara', '--title', 'T',
      '--priority', '9007199254740993', '--if-match', '9007199254740993'],
    { status: 200, body: { ok: true } });
  assert.equal(big.code, 0, big.stderr);
  assert.equal(big.requests[0].headers['If-Match'], '9007199254740993');
  assert.equal(big.requests[0].body, '{"title": "T", "priority": 9007199254740993}');
  // CPython int() spellings +1 / 01 normalize to 1 in header and body.
  const spelled = await runFixture(
    [...tok, 'goals', 'create', '--leader', 'mara', '--title', 'T',
      '--priority', '+1', '--if-match', '01'],
    { status: 200, body: { ok: true } });
  assert.equal(spelled.code, 0, spelled.stderr);
  assert.equal(spelled.requests[0].headers['If-Match'], '1');
  assert.equal(spelled.requests[0].body, '{"title": "T", "priority": 1}');
  const negBig = await runFixture(
    [...tok, 'goals', 'create', '--leader', 'mara', '--priority', '-9007199254740993'],
    { status: 200, body: { ok: true } });
  assert.equal(negBig.code, 0, negBig.stderr);
  assert.equal(negBig.requests[0].body, '{"priority": -9007199254740993}');
  // events --after is int-typed too: exact digits reach the query.
  const events = await runFixture(
    [...tok, 'events', 'list', '--after', '9007199254740993'],
    { status: 200, body: { ok: true } });
  assert.equal(events.code, 0, events.stderr);
  assert.equal(pathOf(events.requests[0]), '/v1/events?after=9007199254740993');
});

test('5c Python JSON object key order survives --set bodies, stdin results and stdout', async () => {
  const tok = ['--token', 'qs-write'];
  // JS enumerates integer-like keys numerically; Python keeps
  // insertion order: {"2": ..., "1": ...}, duplicates keep first slot.
  const req = await runFixture(
    [...tok, 'goals', 'create', '--leader', 'mara',
      '--set', '2="two"', '--set', '1="one"', '--set', '2="TWO"',
      '--set', 'nested={"2":"two","1":"one"}'],
    { status: 200, body: { ok: true } });
  assert.equal(req.code, 0, req.stderr);
  assert.equal(req.requests[0].body,
    '{"2": "TWO", "1": "one", "nested": {"2": "two", "1": "one"}}');
  // A recorded response with integer-like keys prints in wire order.
  const resp = await runFixture([...tok, 'goals', 'list', '--leader', 'mara'],
    { status: 200, text: '{"2": "two", "1": "one", "nested": {"10": "ten", "2": "two"}}' });
  assert.equal(resp.code, 0, resp.stderr);
  assert.equal(resp.stdout, '{"2": "two", "1": "one", "nested": {"10": "ten", "2": "two"}}\n');
  // stdin result payloads keep their key order on the wire too.
  const submitted = await runFixture(['result', 'submit'],
    { status: 200, body: { ok: true } },
    { stdinText: '{"2": "two", "schema": "agent-result/1", "run": "r1", "1": "one", "status": "complete", "summary": "ok"}' });
  assert.equal(submitted.code, 0, submitted.stderr);
  assert.equal(submitted.requests[0].body,
    '{"2": "two", "schema": "agent-result/1", "run": "r1", "1": "one", "status": "complete", "summary": "ok"}');
});

test('6 retry keys and If-Match: passthrough, auto-generation, GET/token suppression', async () => {
  const ok = { status: 200, body: { ok: true } };
  const create = ['--token', 'qs-write', 'quests', 'create', '--leader', 'mara', '--goal', 'mara/G1', '--title', 'Q'];
  const auto = await runFixture(create, ok);
  assert.match(auto.requests[0].headers['Idempotency-Key'], /^[0-9a-f]{32}$/);
  const a = await runFixture([...create, '--idempotency-key', 'retry-1'], ok);
  const b = await runFixture([...create, '--idempotency-key', 'retry-1'], ok);
  assert.equal(a.requests[0].headers['Idempotency-Key'], 'retry-1');
  assert.deepEqual(b.requests, a.requests);
  // GETs never carry Idempotency-Key/If-Match, even when flags are present.
  const get = await runFixture(
    ['--token', 'qs-read', 'goals', 'list', '--leader', 'mara', '--idempotency-key', 'k1', '--if-match', '3'], ok);
  assert.equal(get.requests[0].headers['Idempotency-Key'], undefined);
  assert.equal(get.requests[0].headers['If-Match'], undefined);
  // Token revoke: DELETE, no body bytes, no If-Match (client.deleteToken).
  const revoke = await runFixture(
    ['--token', 'qs-admin', 'tokens', 'revoke', '--id', 'tok-1', '--idempotency-key', 'del-1', '--if-match', '9'], ok);
  assert.equal(revoke.requests[0].method, 'DELETE');
  assert.equal(pathOf(revoke.requests[0]), '/v1/tokens/tok-1');
  assert.equal(revoke.requests[0].body, null);
  assert.equal(revoke.requests[0].headers['Idempotency-Key'], 'del-1');
  assert.equal(revoke.requests[0].headers['If-Match'], undefined);
  // Signals PUT passes body, key and If-Match through.
  const signal = await runFixture(
    ['--token', 'qs-write', 'signals', 'put', '--signal-kind', 'deploy', '--key', 'svc1',
      '--set', 'ready=true', '--if-match', '4', '--idempotency-key', 'sig-1'], ok);
  assert.equal(signal.requests[0].method, 'PUT');
  assert.equal(pathOf(signal.requests[0]), '/v1/signals/deploy/svc1');
  assert.deepEqual(bodyOf(signal.requests[0]), { key: 'svc1', ready: true });
  assert.equal(signal.requests[0].headers['If-Match'], '4');
});

// Exact Python argparse diagnostics (recorded from cli.py's parser):
// unrecognized arguments bubble to the top parser, value errors stay in
// the leaf parser, invalid choices name their own parser. Width 78
// (terminal fallback 80 minus 2), as in CPython HelpFormatter.
const TOP_USAGE = 'usage: quest [-h] [--base-url BASE_URL] [--token TOKEN]\n'
  + '             [--token-file TOKEN_FILE] [--json]\n'
  + '             {goals,quests,focus,objectives,work,asks,board,routines,claims,events,signals,auto-start,tokens,imports,runs,result} ...';
function leafUsage(prog, lines) {
  const indent = ' '.repeat(prog.length + 'usage: '.length + 1);
  return [`usage: ${prog} ${lines[0]}`, ...lines.slice(1).map((l) => indent + l)].join('\n');
}
const GOALS_LIST_USAGE = leafUsage('quest goals list', [
  '[-h] [--leader LEADER] [--id ID] [--aid AID]',
  '[--run RUN] [--if-match IF_MATCH]',
  '[--idempotency-key IDEMPOTENCY_KEY] [--set SET]',
  '[--form FORM] [--title TITLE] [--body BODY_TEXT]',
  '[--ask ASK] [--to TO] [--source SOURCE]',
  '[--state STATE] [--goal GOAL] [--summary SUMMARY]',
  '[--done-when DONE_WHEN] [--by BY] [--label LABEL]',
  '[--why WHY] [--priority PRIORITY]',
  '[--review-date REVIEW_DATE] [--banner BANNER]',
  '[--color COLOR] [--session SESSION] [--key KEY]',
  '[--kind KIND] [--quest QUEST] [--check-by CHECK_BY]',
  '[--status STATUS] [--schedule SCHEDULE]',
  '[--timezone TIMEZONE] [--instructions INSTRUCTIONS]',
  '[--hosted-scheduler]',
]);
const GOALS_CREATE_USAGE = leafUsage('quest goals create', [
  '[-h] [--leader LEADER] [--id ID] [--aid AID]',
  '[--run RUN] [--if-match IF_MATCH]',
  '[--idempotency-key IDEMPOTENCY_KEY] [--set SET]',
  '[--form FORM] [--title TITLE] [--body BODY_TEXT]',
  '[--ask ASK] [--to TO] [--source SOURCE]',
  '[--state STATE] [--goal GOAL] [--summary SUMMARY]',
  '[--done-when DONE_WHEN] [--by BY] [--label LABEL]',
  '[--why WHY] [--priority PRIORITY]',
  '[--review-date REVIEW_DATE] [--banner BANNER]',
  '[--color COLOR] [--session SESSION] [--key KEY]',
  '[--kind KIND] [--quest QUEST] [--check-by CHECK_BY]',
  '[--status STATUS] [--schedule SCHEDULE]',
  '[--timezone TIMEZONE] [--instructions INSTRUCTIONS]',
  '[--hosted-scheduler]',
]);
const EVENTS_LIST_USAGE = leafUsage('quest events list', [
  '[-h] [--leader LEADER] [--id ID] [--aid AID]',
  '[--run RUN] [--if-match IF_MATCH]',
  '[--idempotency-key IDEMPOTENCY_KEY] [--set SET]',
  '[--form FORM] [--title TITLE] [--body BODY_TEXT]',
  '[--ask ASK] [--to TO] [--source SOURCE]',
  '[--state STATE] [--goal GOAL] [--summary SUMMARY]',
  '[--done-when DONE_WHEN] [--by BY] [--label LABEL]',
  '[--why WHY] [--priority PRIORITY]',
  '[--review-date REVIEW_DATE] [--banner BANNER]',
  '[--color COLOR] [--session SESSION] [--key KEY]',
  '[--kind KIND] [--quest QUEST] [--check-by CHECK_BY]',
  '[--status STATUS] [--schedule SCHEDULE]',
  '[--timezone TIMEZONE] [--instructions INSTRUCTIONS]',
  '[--hosted-scheduler] [--after AFTER]',
]);

test('7 invalid flags and usage errors exit 2 with exact Python stderr and no request', async () => {
  const unrecognized = (args) => `${TOP_USAGE}\nquest: error: unrecognized arguments: ${args}\n`;
  const cases = [
    [[], `${TOP_USAGE}\n`],
    [['bogus', 'list'], `${TOP_USAGE}\nquest: error: argument group: invalid choice: 'bogus' (choose from 'goals', 'quests', 'focus', 'objectives', 'work', 'asks', 'board', 'routines', 'claims', 'events', 'signals', 'auto-start', 'tokens', 'imports', 'runs', 'result')\n`],
    [['goals', 'bogus'], `usage: quest goals [-h] {list,create,change} ...\nquest goals: error: argument action: invalid choice: 'bogus' (choose from 'list', 'create', 'change')\n`],
    [['objectives', 'bogus'], `usage: quest objectives [-h]\n                        {list,get,context,create,update,evidence,ask,answer,reported,hold,resume,handover,accept,claim,attempts,attempt-accept,attempt-uncertain,attempt-fail,attempt-complete,attempt-reconcile,run-end,record} ...\nquest objectives: error: argument action: invalid choice: 'bogus' (choose from 'list', 'get', 'context', 'create', 'update', 'evidence', 'ask', 'answer', 'reported', 'hold', 'resume', 'handover', 'accept', 'claim', 'attempts', 'attempt-accept', 'attempt-uncertain', 'attempt-fail', 'attempt-complete', 'attempt-reconcile', 'run-end', 'record')\n`],
    [['goals'], `usage: quest goals [-h] {list,create,change} ...\nquest goals: error: argument action: expected a command for goals (choose from 'list', 'create', 'change')\n`],
    [['--bogus'], unrecognized('--bogus')],
    [['goals', 'list', '--bogus', '--leader', 'mara'], unrecognized('--bogus')],
    // Credential values never reach diagnostics, even where Python's
    // argparse echoes an unrecognized --token at leaf/group level.
    [['goals', 'list', '--leader', 'mara', '--token', SECRET], unrecognized('--token <redacted>')],
    [['goals', 'list', '--leader', 'mara', `--token=${SECRET}`], unrecognized('--token=<redacted>')],
    [['goals', 'list', '--leader', 'mara', `--tok=${SECRET}`], unrecognized('--tok=<redacted>')],
    [['goals', 'list', '--leader', 'mara', '--token-file', '/tmp/token-path'], unrecognized('--token-file <redacted>')],
    [['goals', '--token', SECRET, 'list', '--leader', 'mara'],
      "usage: quest goals [-h] {list,create,change} ...\nquest goals: error: argument action: invalid choice: '<redacted>' (choose from 'list', 'create', 'change')\n"],
    // Case variants Python argparse also treats as unrecognized must
    // not leak the following credential value either.
    [['goals', 'list', '--leader', 'mara', '--TOKEN', SECRET], unrecognized('--TOKEN <redacted>')],
    [['goals', 'list', '--leader', 'mara', `--Token=${SECRET}`], unrecognized('--Token=<redacted>')],
    [['goals', '--TOKEN', SECRET, 'list', '--leader', 'mara'],
      "usage: quest goals [-h] {list,create,change} ...\nquest goals: error: argument action: invalid choice: '<redacted>' (choose from 'list', 'create', 'change')\n"],
    // An option-like credential value at leaf level is still a value.
    [['goals', 'list', '--leader', 'mara', '--token', `-${SECRET}`], unrecognized('--token <redacted>')],
    [['goals', 'create', '--leader', 'mara', '--priority', 'banana'], `${GOALS_CREATE_USAGE}\nquest goals create: error: argument --priority: invalid int value: 'banana'\n`],
    [['goals', 'create', '--leader', 'mara', '--if-match', '1.5'], `${GOALS_CREATE_USAGE}\nquest goals create: error: argument --if-match: invalid int value: '1.5'\n`],
    [['events', 'list', '--after', 'soon'], `${EVENTS_LIST_USAGE}\nquest events list: error: argument --after: invalid int value: 'soon'\n`],
    [['goals', 'list', '--leader'], `${GOALS_LIST_USAGE}\nquest goals list: error: argument --leader: expected one argument\n`],
    [['goals', 'list', '--l', 'mara'], `${GOALS_LIST_USAGE}\nquest goals list: error: ambiguous option: --l could match --leader, --label\n`],
    [['tokens', 'revoke', '--id', 'tok-1', '--scope', 'read:mara'], unrecognized('--scope read:mara')],
    [['goals', 'create', '--leader', 'mara', '--after', '3'], unrecognized('--after 3')],
    [['result', 'submit', '--leader', 'mara', '--check'], unrecognized('--leader mara')],
    [['goals', 'list', '--leader', 'mara', 'extra-positional'], unrecognized('extra-positional')],
    // CPython spells the help action `-h/--help` in error diagnostics
    // (the options listing keeps `-h, --help`).
    [['--help=1'], `${TOP_USAGE}\nquest: error: argument -h/--help: ignored explicit argument '1'\n`],
    [['goals', '--help=1'], `usage: quest goals [-h] {list,create,change} ...\nquest goals: error: argument -h/--help: ignored explicit argument '1'\n`],
    [['goals', 'list', '--help=1'], `${GOALS_LIST_USAGE}\nquest goals list: error: argument -h/--help: ignored explicit argument '1'\n`],
    [['result', 'submit', '--chec=1'], 'usage: quest result submit [-h] [--check] [--run RUN] [--input INPUT]\n'
      + '                           [--idempotency-key IDEMPOTENCY_KEY]\n'
      + "quest result submit: error: argument --check: ignored explicit argument '1'\n"],
    // Python int() accepts surrounding whitespace, single underscores
    // between digits, and non-ASCII decimal digits.
    [['goals', 'create', '--leader', 'mara', '--priority', ' 3 ', '--bogus'], unrecognized('--bogus')],
    [['goals', 'create', '--leader', 'mara', '--priority', '1_0', '--bogus'], unrecognized('--bogus')],
    [['goals', 'create', '--leader', 'mara', '--priority', '١٢', '--bogus'], unrecognized('--bogus')],
    [['goals', 'create', '--leader', 'mara', '--priority', '1__0'], `${GOALS_CREATE_USAGE}\nquest goals create: error: argument --priority: invalid int value: '1__0'\n`],
    [['goals', 'create', '--leader', 'mara', '--priority', '_10'], `${GOALS_CREATE_USAGE}\nquest goals create: error: argument --priority: invalid int value: '_10'\n`],
    [['goals', 'create', '--leader', 'mara', '--priority', '10_'], `${GOALS_CREATE_USAGE}\nquest goals create: error: argument --priority: invalid int value: '10_'\n`],
  ];
  for (const [argv, expectedStderr] of cases) {
    const r = await runFixture(argv, { status: 200, body: { ok: true } });
    assert.equal(r.code, 2, `${JSON.stringify(argv)} -> ${r.code} ${r.stdout} ${r.stderr}`);
    assert.equal(r.stdout, '', JSON.stringify(argv));
    assert.equal(r.stderr, expectedStderr, JSON.stringify(argv));
    assert.ok(!r.stdout.includes(SECRET) && !r.stderr.includes(SECRET), JSON.stringify(argv));
    assert.equal(r.requests.length, 0, JSON.stringify(argv));
  }
  // The --token cases above redact the credential value (Python echoes
  // it as an unrecognized argument); no credential material may appear
  // in command output.
  // Accepted Python int spellings normalize to the same wire value.
  const spaced = await runFixture(
    ['--token', 'qs-write', 'goals', 'create', '--leader', 'mara', '--priority', ' 1_0 '],
    { status: 200, body: { ok: true } });
  assert.equal(spaced.code, 0, spaced.stderr);
  assert.deepEqual(bodyOf(spaced.requests[0]), { priority: 10 });
  // An unreadable token file is a runtime error, not usage: clean stderr.
  const noFile = await runFixture(
    ['--token-file', '/tmp/definitely-no-token-file-quest', 'goals', 'list', '--leader', 'mara'],
    { status: 200, body: { ok: true } });
  assert.equal(noFile.code, 2);
  assert.equal(noFile.stdout, '');
  assert.ok(noFile.stderr.includes('--token-file'), noFile.stderr);
  assert.equal(noFile.requests.length, 0);
});

test('8 unavailable service exits 2 without credentials; refusal exits 1', async () => {
  const down = await runFixture(
    ['--base-url', 'http://127.0.0.1:1', '--token', SECRET, 'goals', 'list', '--leader', 'mara'],
    { throw: new Error('connect ECONNREFUSED 127.0.0.1:1') });
  assert.equal(down.code, 2);
  assert.equal(down.stdout, '');
  assert.match(down.stderr, /^quest: .*ECONNREFUSED/);
  assert.ok(!down.stderr.includes(SECRET));
  // A transport error whose message happens to carry the credential
  // (e.g. a proxy/transport echo) must not reach stderr either.
  const leakyTransport = await runFixture(
    ['--token', SECRET, 'goals', 'list', '--leader', 'mara'],
    { throw: new Error(`dial failed for Bearer ${SECRET}`) });
  assert.equal(leakyTransport.code, 2);
  assert.equal(leakyTransport.stdout, '');
  assert.ok(!leakyTransport.stderr.includes(SECRET), leakyTransport.stderr);
  assert.ok(leakyTransport.stderr.includes('<redacted>'), leakyTransport.stderr);
  // Likewise a service refusal message echoing the credential is
  // scrubbed on stdout, keeping the documented error shape and exit 1.
  const leakyRefusal = await runFixture(
    ['--token', SECRET, 'goals', 'list', '--leader', 'mara'],
    { status: 401, body: { code: 'unauthorized', message: `bad credential ${SECRET}`, field: 'Authorization' } });
  assert.equal(leakyRefusal.code, 1);
  assert.equal(leakyRefusal.stderr, '');
  assert.ok(!leakyRefusal.stdout.includes(SECRET), leakyRefusal.stdout);
  assert.equal(leakyRefusal.stdout,
    '{"code": "unauthorized", "message": "bad credential <redacted>", "field": "Authorization"}\n');
  // Real bin against a dead port (test_cli_error_exit_2 replay).
  const proc = await runCli('bin/quest.mjs',
    ['--base-url', 'http://127.0.0.1:1', '--token', 'qs-nope', 'goals', 'list', '--leader', 'mara']);
  assert.equal(proc.status, 2, proc.stdout + proc.stderr);
  assert.equal(proc.stdout, '');
  // Python surfaces str(OSError) from the failed connect; match it exactly.
  const refusedErrno = process.platform === 'darwin' ? 61 : 111;
  assert.equal(proc.stderr, `quest: [Errno ${refusedErrno}] Connection refused\n`);
  assert.ok(!proc.stderr.includes('qs-nope'));
  assert.ok(!/ExperimentalWarning|sqlite/i.test(proc.stderr), proc.stderr);
});

test('9 bin subprocess against the Node fake service: success and field refusals', async () => {
  const svc = await startService();
  seedTwoLeaders(svc.repo);
  try {
    for (const bin of ['bin/quest.mjs', 'bin/quest']) {
      const ok = await runCli(bin,
        ['--base-url', svc.baseUrl, '--token', 'qs-fixture-mara-read', 'goals', 'list', '--leader', 'mara']);
      assert.equal(ok.status, 0, `${bin}: ${ok.stdout} ${ok.stderr}`);
      assert.equal(ok.stderr, '');
      compareCliResult(`${bin} goals-list`, ok, {
        exit: 0, stderr: '',
        stdoutJsonPick: { 'items[].id': ['mara/G1', 'mara/G2'], leader: 'mara' },
      });
      const ctx = await runCli(bin,
        ['--base-url', svc.baseUrl, '--token', 'qs-fixture-mara-read',
          'objectives', 'context', '--leader', 'mara', '--id', 'mara/O1']);
      assert.equal(ctx.status, 0, `${bin}: ${ctx.stdout} ${ctx.stderr}`);
      assert.ok(ctx.stdout.includes('"id": "mara/O1"'), ctx.stdout);
    }
    // Field refusal: objective create without a title parses as a
    // documented 422 and lands on stdout with exit 1, stderr empty.
    const refused = await runCli('bin/quest.mjs',
      ['--base-url', svc.baseUrl, '--token', 'qs-fixture-mara-write',
        'objectives', 'create', '--leader', 'mara', '--form', 'new', '--idempotency-key', 'cli-field-1']);
    assert.equal(refused.status, 1, refused.stdout + refused.stderr);
    assert.equal(refused.stderr, '');
    assert.ok(refused.stdout.includes('"validation_failed"'), refused.stdout);
    assert.ok(refused.stdout.includes('"/title"'), refused.stdout);
    assert.ok(!/ExperimentalWarning|sqlite/i.test(refused.stdout + refused.stderr));
    // Stale version refusal keeps the 412 wire shape on stdout.
    const stale = await runCli('bin/quest.mjs',
      ['--base-url', svc.baseUrl, '--token', 'qs-fixture-mara-write',
        'objectives', 'update', '--leader', 'mara', '--id', 'mara/O1',
        '--title', 'Stale', '--if-match', '99', '--idempotency-key', 'cli-stale-1']);
    assert.equal(stale.status, 1, stale.stdout + stale.stderr);
    assert.ok(stale.stdout.includes('"version_conflict"'), stale.stdout);
  } finally {
    await svc.close();
  }
});

test('10 QuestClient drift: one method per OpenAPI operation, Python wire defaults', async () => {
  const { QuestClient, QuestApiError } = await import('../src/client.mjs');
  const doc = loadOpenApi(OPENAPI_PATH);
  const ops = [];
  for (const methods of Object.values(doc.paths)) {
    for (const op of Object.values(methods)) ops.push(op.operationId);
  }
  const cap = fixtureTransport({ status: 200, body: { ok: true } });
  const client = new QuestClient('http://127.0.0.1', { fetchImpl: cap.fetchImpl });
  for (const op of ops) assert.equal(typeof client[op], 'function', op);
  assert.equal(typeof client.list_goals, 'function');
  assert.equal(typeof client.submit_result, 'function');
  // Python: urlparse port absent -> 8765.
  await client.listGoals('mara');
  assert.equal(cap.requests[0].url, 'http://127.0.0.1:8765/v1/leaders/mara/goals');
  // Python: base path prefix preserved, trailing slash stripped.
  const prefixed = new QuestClient('http://127.0.0.1:9999/api/', { fetchImpl: cap.fetchImpl });
  await prefixed.listClaims();
  assert.equal(pathOf(cap.requests[1]), '/api/v1/claims');
  // Board conditional read: If-None-Match passthrough, 304 -> null.
  const boardCap = fixtureTransport(() => ({ status: 304, text: '' }));
  const boardClient = new QuestClient('http://127.0.0.1:8765', { fetchImpl: boardCap.fetchImpl });
  assert.equal(await boardClient.getBoard('mara', '"29"'), null);
  assert.equal(boardCap.requests[0].headers['If-None-Match'], '"29"');
  assert.equal(boardCap.requests[0].headers['Idempotency-Key'], undefined);
  // Non-JSON error body: code falls back to 'unknown', message is raw text.
  const errCap = fixtureTransport({ status: 500, text: 'boom' });
  const errClient = new QuestClient('http://127.0.0.1:8765', { fetchImpl: errCap.fetchImpl });
  await assert.rejects(
    errClient.listGoals('mara'),
    (err) => err instanceof QuestApiError && err.status === 500 && err.code === 'unknown' && err.message === 'boom',
  );
  // The packaged schema used by --check is the canonical one.
  const schema = JSON.parse(readFileSync(new URL('../../schema/agent-result-1.schema.json', import.meta.url), 'utf8'));
  assert.deepEqual(schema.required, ['schema', 'run', 'status', 'summary']);
});

test('11 help at top, group and leaf levels exits 0 on stdout with Python text', async () => {
  const topHelp = `${TOP_USAGE}\n\nQuest service client\n\npositional arguments:\n  {goals,quests,focus,objectives,work,asks,board,routines,claims,events,signals,auto-start,tokens,imports,runs,result}\n\noptions:\n  -h, --help            show this help message and exit\n  --base-url BASE_URL\n  --token TOKEN\n  --token-file TOKEN_FILE\n  --json                emit JSON (the default)\n`;
  const goalsGroupHelp = 'usage: quest goals [-h] {list,create,change} ...\n\npositional arguments:\n  {list,create,change}\n\noptions:\n  -h, --help            show this help message and exit\n';
  const resultGroupHelp = 'usage: quest result [-h] {submit} ...\n\npositional arguments:\n  {submit}\n\noptions:\n  -h, --help  show this help message and exit\n';
  const submitLeafHelp = 'usage: quest result submit [-h] [--check] [--run RUN] [--input INPUT]\n'
    + '                           [--idempotency-key IDEMPOTENCY_KEY]\n'
    + '\noptions:\n'
    + '  -h, --help            show this help message and exit\n'
    + '  --check               validate offline against agent-result/1\n'
    + '  --run RUN\n'
    + '  --input INPUT         file to read the agent-result/1 object from (default\n'
    + '                        stdin)\n'
    + '  --idempotency-key IDEMPOTENCY_KEY\n';
  const goalsListHelp = `${GOALS_LIST_USAGE}\n\noptions:\n`
    + '  -h, --help            show this help message and exit\n'
    + '  --leader LEADER\n  --id ID\n  --aid AID\n  --run RUN\n  --if-match IF_MATCH\n'
    + '  --idempotency-key IDEMPOTENCY_KEY\n'
    + '  --set SET             KEY=JSONVALUE, repeatable\n'
    + '  --form FORM\n  --title TITLE\n  --body BODY_TEXT\n  --ask ASK\n  --to TO\n'
    + '  --source SOURCE\n  --state STATE\n  --goal GOAL\n  --summary SUMMARY\n'
    + '  --done-when DONE_WHEN\n  --by BY\n  --label LABEL\n  --why WHY\n'
    + '  --priority PRIORITY\n  --review-date REVIEW_DATE\n  --banner BANNER\n'
    + '  --color COLOR\n  --session SESSION\n  --key KEY\n  --kind KIND\n'
    + '  --quest QUEST\n  --check-by CHECK_BY\n  --status STATUS\n'
    + '  --schedule SCHEDULE\n  --timezone TIMEZONE\n  --instructions INSTRUCTIONS\n'
    + '  --hosted-scheduler    routine is owned by the hosted scheduler (local\n'
    + '                        service never fires it)\n';
  const cases = [
    [['--help'], topHelp],
    [['-h'], topHelp],
    [['goals', '--help'], goalsGroupHelp],
    [['goals', '-h'], goalsGroupHelp],
    [['result', '--help'], resultGroupHelp],
    [['result', 'submit', '--help'], submitLeafHelp],
    [['goals', 'list', '--help'], goalsListHelp],
    [['goals', 'list', '-h'], goalsListHelp],
  ];
  for (const [argv, expected] of cases) {
    const r = await runFixture(argv, { status: 200, body: { ok: true } });
    assert.equal(r.code, 0, JSON.stringify(argv));
    assert.equal(r.stderr, '', JSON.stringify(argv));
    assert.equal(r.stdout, expected, JSON.stringify(argv));
    assert.equal(r.requests.length, 0, JSON.stringify(argv));
  }
});

// Spawn a bin with stdin held open (never EOF): a correct CLI must exit
// without reading stdin for --help and --input forms.
function runCliOpenStdin(binRelativePath, args, timeoutMs = 4000) {
  return new Promise((resolvePromise) => {
    const proc = spawn(process.execPath, [new URL(`../${binRelativePath}`, import.meta.url).pathname, ...args]);
    let stdout = '';
    let stderr = '';
    let done = false;
    const finish = (status, timedOut) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolvePromise({ status, stdout, stderr, timedOut });
    };
    const timer = setTimeout(() => { proc.kill('SIGKILL'); finish(null, true); }, timeoutMs);
    proc.stdout.on('data', (d) => { stdout += d; });
    proc.stderr.on('data', (d) => { stderr += d; });
    proc.on('error', () => finish(null, false));
    proc.on('close', (status) => finish(status, false));
  });
}

test('12 stdin is decided by parsing argv first: abbreviations, --input, --help', async () => {
  const { shouldReadStdin } = await import('../src/cli.mjs');
  assert.equal(typeof shouldReadStdin, 'function');
  const valid = JSON.stringify({ schema: 'agent-result/1', run: 'r1', status: 'complete', summary: 'ok' });
  // Abbreviated global flag: --base consumes the URL, result/submit are
  // the positionals, so stdin must be read.
  assert.equal(shouldReadStdin(['--base', 'http://127.0.0.1:8765', 'result', 'submit']), true);
  assert.equal(shouldReadStdin(['result', 'submit']), true);
  assert.equal(shouldReadStdin(['result', 'submit', '--check']), true);
  // Abbreviated --input resolves to --input: no stdin read.
  assert.equal(shouldReadStdin(['result', 'submit', '--inp', 'file.json']), false);
  assert.equal(shouldReadStdin(['result', 'submit', '--input=file.json']), false);
  assert.equal(shouldReadStdin(['result', 'submit', '--input']), false);
  assert.equal(shouldReadStdin(['--base=http://127.0.0.1:8765', 'result', 'submit']), true);
  // Empty --input is falsy in cli.py (`if args.input`), so stdin is read.
  assert.equal(shouldReadStdin(['result', 'submit', '--input=']), true);
  // Help and usage errors never read stdin.
  assert.equal(shouldReadStdin(['result', 'submit', '--help']), false);
  assert.equal(shouldReadStdin(['result', '--help']), false);
  assert.equal(shouldReadStdin(['result', 'submit', '--bogus']), false);
  assert.equal(shouldReadStdin(['goals', 'list', '--leader', 'mara']), false);
  assert.equal(shouldReadStdin([]), false);

  // End to end through the bin: --base (abbreviation) + stdin payload.
  const checked = await runCli('bin/quest.mjs',
    ['--base', 'http://127.0.0.1:1', 'result', 'submit', '--check'], { input: valid });
  assert.equal(checked.status, 0, checked.stdout + checked.stderr);
  assert.equal(checked.stdout, '');
  assert.equal(checked.stderr, '');

  // --help and --inp with stdin held open must not block on stdin.
  const help = await runCliOpenStdin('bin/quest.mjs', ['result', 'submit', '--help']);
  assert.equal(help.timedOut, false, 'result submit --help waited on stdin');
  assert.equal(help.status, 0, help.stdout + help.stderr);
  assert.ok(help.stdout.startsWith('usage: quest result submit'), help.stdout);
  assert.equal(help.stderr, '');

  const dir = mkdtempSync(join(tmpdir(), 'quest-cli-'));
  const inputPath = join(dir, 'result.json');
  writeFileSync(inputPath, valid);
  const fromFile = await runCliOpenStdin('bin/quest.mjs',
    ['result', 'submit', '--inp', inputPath, '--check']);
  assert.equal(fromFile.timedOut, false, 'result submit --inp waited on stdin');
  assert.equal(fromFile.status, 0, fromFile.stdout + fromFile.stderr);
  assert.equal(fromFile.stderr, '');

  // Abbreviated global + abbreviated --input together still skip stdin,
  // and a missing --input value is a usage error before any stdin read.
  const prefixed = await runCliOpenStdin('bin/quest.mjs',
    ['--base', 'http://127.0.0.1:1', 'result', 'submit', '--inp', inputPath, '--check']);
  assert.equal(prefixed.timedOut, false, '--base result submit --inp waited on stdin');
  assert.equal(prefixed.status, 0, prefixed.stdout + prefixed.stderr);
  assert.equal(prefixed.stderr, '');
  const missingValue = await runCliOpenStdin('bin/quest.mjs', ['result', 'submit', '--input']);
  assert.equal(missingValue.timedOut, false, 'result submit --input waited on stdin');
  assert.equal(missingValue.status, 2, missingValue.stdout + missingValue.stderr);
  assert.equal(missingValue.stdout, '');
  assert.ok(missingValue.stderr.endsWith('quest result submit: error: argument --input: expected one argument\n'), missingValue.stderr);
});

test('13 leaf -- terminator consumed once; refusal code and field scrubbed', async () => {
  // A trailing leaf `--` is consumed (once) and option parsing stops:
  // the request is made exactly as without it, on any leaf command.
  const ok = await runFixture(
    ['--token', SECRET, 'goals', 'list', '--leader', 'mara', '--'],
    { status: 200, body: { items: [], leader: 'mara' } });
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(ok.stdout, '{"items": [], "leader": "mara"}\n');
  assert.equal(ok.stderr, '');
  assert.ok(!ok.stdout.includes(SECRET) && !ok.stderr.includes(SECRET));
  assert.equal(ok.requests.length, 1);
  assert.equal(ok.requests[0].method, 'GET');
  assert.equal(pathOf(ok.requests[0]), '/v1/leaders/mara/goals');
  assert.equal(ok.requests[0].headers.Authorization, `Bearer ${SECRET}`);
  const bare = await runFixture(
    ['goals', 'list', '--leader', 'mara', '--'],
    { status: 200, body: { items: [], leader: 'mara' } });
  assert.equal(bare.code, 0, bare.stderr);
  assert.equal(bare.stdout, ok.stdout);
  assert.deepEqual(bare.requests.map(pathOf), [pathOf(ok.requests[0])]);
  const events = await runFixture(
    ['events', 'list', '--after', '2', '--'],
    { status: 200, body: { items: [] } });
  assert.equal(events.code, 0, events.stderr);
  assert.equal(events.stdout, '{"items": []}\n');
  assert.equal(events.requests.length, 1);
  assert.equal(pathOf(events.requests[0]), '/v1/events?after=2');
  // Operands after `--` are still validated as unrecognized positionals
  // (the consumed `--` itself is not echoed, and later `--`/flags are
  // plain operands, never parsed as options or help).
  const unrecognized = (args) => `${TOP_USAGE}\nquest: error: unrecognized arguments: ${args}\n`;
  const trailingCases = [
    [['goals', 'list', '--leader', 'mara', '--', 'extra'], unrecognized('extra')],
    [['goals', 'list', '--', '--leader', 'mara'], unrecognized('--leader mara')],
    [['goals', 'list', '--leader', 'mara', '--', 'extra', '--'], unrecognized('extra --')],
    [['goals', 'list', '--', '--help'], unrecognized('--help')],
    [['goals', 'list', '--bogus', '--'], unrecognized('--bogus')],
  ];
  for (const [argv, expectedStderr] of trailingCases) {
    const r = await runFixture(argv, { status: 200, body: { ok: true } });
    assert.equal(r.code, 2, `${JSON.stringify(argv)} -> ${r.code} ${r.stdout} ${r.stderr}`);
    assert.equal(r.stdout, '', JSON.stringify(argv));
    assert.equal(r.stderr, expectedStderr, JSON.stringify(argv));
    assert.equal(r.requests.length, 0, JSON.stringify(argv));
  }
  // A value flag directly before `--` still expects its argument.
  const missingValue = await runFixture(
    ['goals', 'list', '--leader', '--'], { status: 200, body: { ok: true } });
  assert.equal(missingValue.code, 2);
  assert.equal(missingValue.stdout, '');
  assert.equal(missingValue.stderr,
    `${GOALS_LIST_USAGE}\nquest goals list: error: argument --leader: expected one argument\n`);
  assert.equal(missingValue.requests.length, 0);
  // Every printable refusal field is scrubbed: a recorded response
  // echoing the active credential in code, message or field must not
  // leak it on stdout (or stderr), keeping exit 1 and the error shape.
  const leaky = await runFixture(
    ['--token', SECRET, 'goals', 'list', '--leader', 'mara'],
    { status: 401, body: { code: `bad-${SECRET}`, message: `bad credential ${SECRET}`, field: `Authorization ${SECRET}` } });
  assert.equal(leaky.code, 1);
  assert.equal(leaky.stderr, '');
  assert.ok(!leaky.stdout.includes(SECRET), leaky.stdout);
  assert.ok(!leaky.stderr.includes(SECRET), leaky.stderr);
  assert.equal(leaky.stdout,
    '{"code": "bad-<redacted>", "message": "bad credential <redacted>", "field": "Authorization <redacted>"}\n');
  assert.equal(leaky.requests.length, 1);
  // Same scrubbing when the active credential comes from the env.
  const leakyEnv = await runFixture(
    ['goals', 'list', '--leader', 'mara'],
    { status: 401, body: { code: SECRET, message: 'no', field: SECRET } },
    { env: { QUEST_SERVICE_TOKEN: SECRET } });
  assert.equal(leakyEnv.code, 1);
  assert.equal(leakyEnv.stderr, '');
  assert.ok(!leakyEnv.stdout.includes(SECRET), leakyEnv.stdout);
  assert.equal(leakyEnv.stdout,
    '{"code": "<redacted>", "message": "no", "field": "<redacted>"}\n');
});

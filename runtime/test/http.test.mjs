// NOT-1652: HTTP dispatcher + fake service on Node.
// Replays the transport cases of tests/test_quest_service.py
// (TestFakeServer / TestHttpLayer) on loopback against the Node
// dispatcher: fake scripts, pagination/filtering, unknown routes,
// malformed bodies, scopes, revoked access, production (serve)
// rejection of fake controls, and idempotency/If-Match semantics.
// Status, headers and error fields are matched to the Python wire
// shape. Run: node --test runtime/test/http.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runCli, seedTwoLeaders, startService, TWO_LEADERS_PATH } from '../src/harness.mjs';
import { runQuest } from '../src/cli.mjs';

const WRITE = 'qs-fixture-mara-write';
const WRITE_NOSESSION = 'qs-fixture-mara-write-nosession';
const READ = 'qs-fixture-mara-read';
const REQUEST = 'qs-fixture-mara-request';
const ROUTINE = 'qs-fixture-mara-routine';
const ADMIN = 'qs-fixture-jin-admin';
const RUNTOK = 'qs-fixture-run-1';

async function fakeSeeded(t) {
  const svc = await startService({ mode: 'fake' });
  t.after(() => svc.close());
  return svc;
}

test('1 fake state PUT loads two-leaders; invalid state is 400 with schema path and leaves repo unchanged', async (t) => {
  const svc = await fakeSeeded(t);
  const state = JSON.parse(readFileSync(TWO_LEADERS_PATH, 'utf8'));
  const put = await svc.request('PUT', '/__fake/state', { body: state });
  assert.equal(put.status, 200, JSON.stringify(put.body));
  assert.deepEqual(put.body, { ok: true });
  const goals = await svc.request('GET', '/v1/leaders/mara/goals', { token: READ });
  assert.equal(goals.status, 200);
  assert.deepEqual(goals.body.items.map((g) => g.id), ['mara/G1', 'mara/G2']);

  const revision = svc.repo.revision;
  const bad = await svc.request('PUT', '/__fake/state', { body: { goals: 'nope' } });
  assert.equal(bad.status, 400, JSON.stringify(bad.body));
  assert.equal(bad.body.code, 'validation_failed');
  assert.equal(bad.body.field, '/goals');
  assert.match(bad.body.message, /^invalid state at \/goals: /);
  assert.equal(svc.repo.revision, revision, 'schema-invalid state must not clear or load anything');

  const noSecret = await svc.request('PUT', '/__fake/state', { body: { tokens: [{ id: 'tok-x' }] } });
  assert.equal(noSecret.status, 400, JSON.stringify(noSecret.body));
  assert.equal(noSecret.body.code, 'validation_failed');
  assert.equal(noSecret.body.field, '/tokens');
  assert.match(noSecret.body.message, /token needs id and secret/);
  assert.equal(svc.repo.revision, revision, 'token-invalid state must not clear previously loaded state');
  const goalsAfter = await svc.request('GET', '/v1/leaders/mara/goals', { token: READ });
  assert.equal(goalsAfter.status, 200, JSON.stringify(goalsAfter.body));
  assert.deepEqual(goalsAfter.body.items.map((g) => g.id), ['mara/G1', 'mara/G2']);
});

test('2 fake scripts replay three route kinds (template, concrete GET, result POST) and are consumed once', async (t) => {
  const svc = await fakeSeeded(t);
  seedTwoLeaders(svc.repo);
  const created = await svc.request('POST', '/v1/leaders/mara/objectives', {
    body: { form: 'new', title: 'Scripted create' }, token: WRITE,
    headers: { 'Idempotency-Key': 'script-create-1' },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.form, 'new');

  let queued = await svc.request('POST', '/__fake/script', {
    body: {
      route: 'POST /v1/leaders/{l}/objectives',
      respond: { status: 422, body: { code: 'title_required', message: 'title required', field: 'title' } },
    },
  });
  assert.equal(queued.status, 200, JSON.stringify(queued.body));
  assert.deepEqual(queued.body, { ok: true, queued: 1 });
  const countBefore = svc.repo.listObjectives('mara').length;
  const refused = await svc.request('POST', '/v1/leaders/mara/objectives', {
    body: { form: 'new', title: 'Second' }, token: WRITE,
    headers: { 'Idempotency-Key': 'script-create-2' },
  });
  assert.equal(refused.status, 422);
  assert.equal(refused.body.code, 'title_required');
  assert.equal(refused.body.field, 'title');
  assert.equal(svc.repo.listObjectives('mara').length, countBefore, 'scripted refusal must not create');
  // Consumed once: the same create now succeeds.
  const afterScript = await svc.request('POST', '/v1/leaders/mara/objectives', {
    body: { form: 'new', title: 'Second' }, token: WRITE,
    headers: { 'Idempotency-Key': 'script-create-3' },
  });
  assert.equal(afterScript.status, 201, JSON.stringify(afterScript.body));

  queued = await svc.request('POST', '/__fake/script', {
    body: {
      method: 'GET', path: '/v1/leaders/mara/board',
      respond: { status: 503, body: { code: 'store_unavailable', message: 'down', field: null } },
    },
  });
  assert.equal(queued.status, 200, JSON.stringify(queued.body));
  const board = await svc.request('GET', '/v1/leaders/mara/board', { token: READ });
  assert.equal(board.status, 503);
  assert.equal(board.body.code, 'store_unavailable');
  assert.equal(board.body.field, null);

  queued = await svc.request('POST', '/__fake/script', {
    body: {
      route: 'POST /v1/runs/{run}/result',
      respond: { status: 409, body: { code: 'result_locked', message: 'locked', field: 'run' } },
    },
  });
  assert.equal(queued.status, 200, JSON.stringify(queued.body));
  const result = { schema: 'agent-result/1', run: 'run-scripted', status: 'complete', summary: 'done' };
  const scriptedResult = await svc.request('POST', '/v1/runs/run-scripted/result', {
    body: result, token: RUNTOK, headers: { 'Idempotency-Key': 'script-result-1' },
  });
  assert.equal(scriptedResult.status, 409, JSON.stringify(scriptedResult.body));
  assert.equal(scriptedResult.body.code, 'result_locked');
  assert.equal(scriptedResult.body.field, 'run');
  assert.equal(svc.server.fakeScripts.length, 0, 'all scripts consumed');

  // Objective sub-action route kind (Python test_quest_command_against_fake):
  // a scripted refusal bypasses the handler and leaves the entity unchanged.
  queued = await svc.request('POST', '/__fake/script', {
    body: {
      route: 'POST /v1/leaders/{l}/objectives/{id}/accept',
      respond: { status: 422, body: { code: 'not_handed_over', message: 'no', field: 'handed_over' } },
    },
  });
  assert.equal(queued.status, 200, JSON.stringify(queued.body));
  const acceptRefused = await svc.request('POST', '/v1/leaders/mara/objectives/mara/O1/accept', {
    body: {}, token: WRITE, headers: { 'Idempotency-Key': 'script-accept-1', 'If-Match': '1' },
  });
  assert.equal(acceptRefused.status, 422, JSON.stringify(acceptRefused.body));
  assert.equal(acceptRefused.body.code, 'not_handed_over');
  assert.equal(acceptRefused.body.field, 'handed_over');
  assert.equal(svc.repo.getObjective('mara/O1').version, 1);

  // A scripted success is stored for idempotency: the replay returns
  // it without consuming a second script or creating anything.
  const scriptedObjective = { ...created.body, id: 'mara/O99', title: 'Scripted success' };
  queued = await svc.request('POST', '/__fake/script', {
    body: {
      route: 'POST /v1/leaders/{l}/objectives',
      respond: { status: 201, body: scriptedObjective },
    },
  });
  assert.equal(queued.status, 200, JSON.stringify(queued.body));
  const scriptPayload = { form: 'new', title: 'Scripted success create' };
  const scriptedCreate = await svc.request('POST', '/v1/leaders/mara/objectives', {
    body: scriptPayload, token: WRITE, headers: { 'Idempotency-Key': 'script-success-1' },
  });
  assert.equal(scriptedCreate.status, 201, JSON.stringify(scriptedCreate.body));
  assert.deepEqual(scriptedCreate.body, scriptedObjective);
  assert.equal(svc.repo.getObjective('mara/O99'), null, 'scripted success bypasses the handler');
  const scriptReplay = await svc.request('POST', '/v1/leaders/mara/objectives', {
    body: scriptPayload, token: WRITE, headers: { 'Idempotency-Key': 'script-success-1' },
  });
  assert.equal(scriptReplay.status, 201, JSON.stringify(scriptReplay.body));
  assert.deepEqual(scriptReplay.body, scriptedObjective);
  assert.equal(svc.server.fakeScripts.length, 0);
});

test('3 script queue validation: bad response, missing match, unknown route, undocumented status', async (t) => {
  const svc = await fakeSeeded(t);
  seedTwoLeaders(svc.repo);
  const badResponse = await svc.request('POST', '/__fake/script', {
    body: { route: 'POST /v1/leaders/{l}/objectives', respond: { status: 201, body: { id: 42 } } },
  });
  assert.equal(badResponse.status, 400, JSON.stringify(badResponse.body));
  assert.equal(badResponse.body.code, 'validation_failed');
  assert.match(badResponse.body.message, /invalid scripted response at \//);
  assert.ok(badResponse.body.field.startsWith('/'), badResponse.body.field);

  const missing = await svc.request('POST', '/__fake/script', {
    body: { respond: { status: 200, body: {} } },
  });
  assert.equal(missing.status, 400, JSON.stringify(missing.body));
  assert.equal(missing.body.code, 'validation_failed');
  assert.equal(missing.body.field, '/match');

  const unknown = await svc.request('POST', '/__fake/script', {
    body: { method: 'GET', path: '/v1/nope', respond: { status: 200, body: {} } },
  });
  assert.equal(unknown.status, 400, JSON.stringify(unknown.body));
  assert.equal(unknown.body.field, '/match/path');
  assert.match(unknown.body.message, /no such route GET \/v1\/nope/);

  const undocumented = await svc.request('POST', '/__fake/script', {
    body: {
      route: 'POST /v1/leaders/{l}/objectives',
      respond: { status: 418, body: { code: 'title_required', message: 'x', field: 'title' } },
    },
  });
  assert.equal(undocumented.status, 400, JSON.stringify(undocumented.body));
  assert.equal(undocumented.body.field, '/respond/status');
  assert.match(undocumented.body.message, /undocumented status 418 for createObjective/);
  assert.equal(svc.server.fakeScripts.length, 0, 'invalid scripts are never queued');

  // The {match:{...}} alias form queues and fires.
  const viaMatch = await svc.request('POST', '/__fake/script', {
    body: {
      match: { method: 'GET', path: '/v1/leaders/mara/board' },
      respond: { status: 503, body: { code: 'store_unavailable', message: 'down', field: null } },
    },
  });
  assert.equal(viaMatch.status, 200, JSON.stringify(viaMatch.body));
  assert.deepEqual(viaMatch.body, { ok: true, queued: 1 });
  const board = await svc.request('GET', '/v1/leaders/mara/board', { token: READ });
  assert.equal(board.status, 503);
});

test('4 request recording: redacted auth, query/headers/body/status/operation; control calls unrecorded; DELETE clears', async (t) => {
  const svc = await fakeSeeded(t);
  const state = JSON.parse(readFileSync(TWO_LEADERS_PATH, 'utf8'));
  await svc.request('PUT', '/__fake/state', { body: state });
  const list = await svc.request('GET', '/v1/leaders/mara/objectives?status=waiting', { token: READ });
  assert.equal(list.status, 200);
  const goals = await svc.request('GET', '/v1/leaders/mara/goals', { token: READ });
  assert.equal(goals.status, 200, JSON.stringify(goals.body));
  assert.deepEqual(goals.body.items.map((g) => g.id), ['mara/G1', 'mara/G2']);
  const payload = { form: 'new', title: 'Recorded create' };
  const created = await svc.request('POST', '/v1/leaders/mara/objectives', {
    body: payload, token: WRITE, headers: { 'Idempotency-Key': 'rec-1' },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const unknown = await svc.request('GET', '/v1/nope?x=1');
  assert.equal(unknown.status, 404);

  const recorded = await svc.request('GET', '/__fake/requests');
  assert.equal(recorded.status, 200);
  const requests = recorded.body.requests;
  assert.ok(requests.every((r) => !r.path.startsWith('/__fake/')), 'fake control calls are not recorded');
  const createRec = requests.find((r) => r.operation_id === 'createObjective');
  assert.ok(createRec, 'create recorded');
  assert.equal(createRec.method, 'POST');
  assert.equal(createRec.path, '/v1/leaders/mara/objectives');
  assert.deepEqual(createRec.query, {});
  assert.equal(createRec.headers.authorization, 'Bearer <redacted>');
  assert.equal(createRec.headers['idempotency-key'], 'rec-1');
  assert.equal(createRec.headers['if-match'], null);
  assert.deepEqual(createRec.body, payload);
  assert.equal(createRec.status, 201);
  // The cited case: a successful GET /v1/leaders/mara/goals (no
  // request body) records the response body, not the parsed
  // request body {} — Python _dispatch with command == "GET".
  const goalsRec = requests.find((r) => r.operation_id === 'listGoals');
  assert.ok(goalsRec, 'goals GET recorded');
  assert.equal(goalsRec.method, 'GET');
  assert.equal(goalsRec.path, '/v1/leaders/mara/goals');
  assert.deepEqual(goalsRec.query, {});
  assert.equal(goalsRec.status, 200);
  assert.deepEqual(goalsRec.body, goals.body);
  assert.deepEqual(goalsRec.body.items.map((g) => g.id), ['mara/G1', 'mara/G2']);
  const listRec = requests.find((r) => r.operation_id === 'listObjectives');
  assert.deepEqual(listRec.query, { status: 'waiting' });
  assert.equal(listRec.status, 200);
  // Python _dispatch records the response body for a successful GET
  // (http_api.py: `body if command == "GET" else _last_body`), not
  // the parsed request body ({} here).
  assert.deepEqual(listRec.body, list.body);
  const unknownRec = requests.find((r) => r.path === '/v1/nope');
  assert.equal(unknownRec.operation_id, null);
  assert.equal(unknownRec.status, 404);
  assert.deepEqual(unknownRec.body, {}, 'refused GETs still record the request body');
  assert.deepEqual(unknownRec.query, { x: '1' });
  assert.equal(unknownRec.headers.authorization, null);
  assert.ok(!JSON.stringify(requests).includes(WRITE), 'secrets are never recorded');

  await svc.request('POST', '/__fake/script', {
    body: {
      method: 'GET', path: '/v1/leaders/mara/board',
      respond: { status: 503, body: { code: 'store_unavailable', message: 'down', field: null } },
    },
  });
  const cleared = await svc.request('DELETE', '/__fake/state');
  assert.equal(cleared.status, 200);
  assert.deepEqual(cleared.body, { ok: true });
  const after = await svc.request('GET', '/__fake/requests');
  assert.deepEqual(after.body, { requests: [] });
  assert.equal(svc.server.fakeScripts.length, 0, 'DELETE state clears queued scripts');
});

test('5 unknown routes: normal and fake-control 404 shapes with field path', async (t) => {
  const svc = await fakeSeeded(t);
  seedTwoLeaders(svc.repo);
  const res = await svc.request('GET', '/v1/nope');
  assert.equal(res.status, 404);
  assert.deepEqual(res.body, { code: 'not_found', message: 'no route GET /v1/nope', field: 'path' });
  assert.equal(res.headers['content-type'], 'application/json');

  const post = await svc.request('POST', '/v1/leaders/mara/objectives/mara/O1/nope', {
    body: {}, token: WRITE, headers: { 'Idempotency-Key': 'unk-1' },
  });
  assert.equal(post.status, 404, JSON.stringify(post.body));
  assert.deepEqual(post.body, {
    code: 'not_found', message: 'no route POST /v1/leaders/mara/objectives/mara/O1/nope', field: 'path',
  });

  const fakeUnknown = await svc.request('GET', '/__fake/nope');
  assert.equal(fakeUnknown.status, 404);
  assert.deepEqual(fakeUnknown.body, { code: 'not_found', message: 'no fake control route /__fake/nope', field: 'path' });

  const wrongMethod = await svc.request('POST', '/__fake/state', { body: {} });
  assert.equal(wrongMethod.status, 404, JSON.stringify(wrongMethod.body));
  assert.deepEqual(wrongMethod.body, { code: 'not_found', message: 'no fake control route /__fake/state', field: 'path' });

  // In fake mode the body is parsed (after the mode check), so a
  // malformed fake-control body is still 422 validation_failed.
  const malformedFake = await svc.request('PUT', '/__fake/state', { rawBody: '{not json' });
  assert.equal(malformedFake.status, 422, JSON.stringify(malformedFake.body));
  assert.deepEqual(malformedFake.body, { code: 'validation_failed', message: 'request body is not valid JSON', field: '/' });
});

test('6 malformed bodies: invalid JSON 422 field /, non-object wraps as _value; state unchanged', async (t) => {
  const svc = await fakeSeeded(t);
  seedTwoLeaders(svc.repo);
  const revision = svc.repo.revision;
  const raw = await fetch(`${svc.baseUrl}/v1/leaders/mara/objectives`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json', Authorization: `Bearer ${WRITE}`,
      'Idempotency-Key': 'bad-json-1',
    },
    body: '{not json',
  });
  const rawBody = await raw.json();
  assert.equal(raw.status, 422, JSON.stringify(rawBody));
  assert.deepEqual(rawBody, { code: 'validation_failed', message: 'request body is not valid JSON', field: '/' });
  assert.equal(svc.repo.revision, revision);
  assert.equal(svc.repo.listObjectives('mara').length, 2);

  const arrayBody = await fetch(`${svc.baseUrl}/v1/leaders/mara/objectives`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json', Authorization: `Bearer ${WRITE}`,
      'Idempotency-Key': 'bad-json-2',
    },
    body: '[1,2]',
  });
  const arrayParsed = await arrayBody.json();
  assert.equal(arrayBody.status, 422, JSON.stringify(arrayParsed));
  assert.equal(arrayParsed.code, 'validation_failed');
  assert.equal(svc.repo.revision, revision, 'refusals leave state unchanged');

  const recorded = await svc.request('GET', '/__fake/requests');
  const badEntry = recorded.body.requests.find((r) => r.status === 422 && r.operation_id === null);
  assert.ok(badEntry, 'malformed request recorded with null operation');
  assert.deepEqual(badEntry.body, {});
});

test('7 pagination and filtering: objectives status/quest, events after cursor, board ETag/304', async (t) => {
  const svc = await fakeSeeded(t);
  seedTwoLeaders(svc.repo);
  const waiting = await svc.request('GET', '/v1/leaders/mara/objectives?status=waiting', { token: READ });
  assert.equal(waiting.status, 200);
  assert.deepEqual(waiting.body.items.map((o) => o.id), ['mara/O2']);
  const active = await svc.request('GET', '/v1/leaders/mara/objectives?status=active', { token: READ });
  assert.deepEqual(active.body.items.map((o) => o.id), ['mara/O1']);
  const misc = await svc.request('GET', '/v1/leaders/mara/objectives?quest=mara/G1/Q1', { token: READ });
  assert.deepEqual(misc.body.items.map((o) => o.id), ['mara/O1']);

  const seqs = [];
  for (const type of ['objective.created', 'objective.updated', 'objective.asked']) {
    seqs.push(svc.repo.appendEvent({ type, leader: 'mara', entity_id: 'mara/O1', at: '2026-01-15T12:00:00-08:00', body: {} }).seq);
  }
  const all = await svc.request('GET', '/v1/events?after=0', { token: READ });
  assert.equal(all.status, 200, JSON.stringify(all.body));
  assert.deepEqual(all.body.items.map((e) => e.seq), seqs);
  const rest = await svc.request('GET', `/v1/events?after=${seqs[0]}`, { token: READ });
  assert.deepEqual(rest.body.items.map((e) => e.seq), seqs.slice(1));
  const none = await svc.request('GET', `/v1/events?after=${seqs.at(-1)}`, { token: READ });
  assert.deepEqual(none.body.items, []);
  const badAfter = await svc.request('GET', '/v1/events?after=abc', { token: READ });
  assert.equal(badAfter.status, 422, JSON.stringify(badAfter.body));
  assert.equal(badAfter.body.code, 'validation_failed');
  assert.equal(badAfter.body.field, 'after');

  const board = await svc.request('GET', '/v1/leaders/mara/board', { token: READ });
  assert.equal(board.status, 200);
  assert.equal(board.headers['content-type'], 'application/json');
  const etag = board.headers.etag;
  assert.equal(etag, `"${svc.repo.revision}"`);
  const cached = await svc.request('GET', '/v1/leaders/mara/board', {
    token: READ, headers: { 'If-None-Match': etag },
  });
  assert.equal(cached.status, 304);
  assert.equal(cached.headers.etag, etag);
  assert.equal(cached.text, '');
});

test('8 scopes: missing/wrong token, request/routine form limits, leader binding', async (t) => {
  const svc = await fakeSeeded(t);
  seedTwoLeaders(svc.repo);
  const noToken = await svc.request('GET', '/v1/leaders/mara/goals');
  assert.equal(noToken.status, 401);
  assert.deepEqual(noToken.body, { code: 'unauthorized', message: 'missing or revoked token', field: 'Authorization' });
  const bogus = await svc.request('GET', '/v1/leaders/mara/goals', { token: 'qs-nope' });
  assert.equal(bogus.status, 401);

  const wrongScope = await svc.request('POST', '/v1/leaders/mara/objectives', {
    body: { form: 'new', title: 'x' }, token: READ, headers: { 'Idempotency-Key': 'ws-1' },
  });
  assert.equal(wrongScope.status, 403, JSON.stringify(wrongScope.body));
  assert.deepEqual(wrongScope.body, {
    code: 'forbidden',
    message: "token lacks required scope ['write:<leader>', 'request:<leader>', 'routine:<leader>']",
    field: 'Authorization',
  });

  const reqBad = await svc.request('POST', '/v1/leaders/mara/objectives', {
    body: { form: 'new', title: 'x' }, token: REQUEST, headers: { 'Idempotency-Key': 'req-1' },
  });
  assert.equal(reqBad.status, 403, JSON.stringify(reqBad.body));
  assert.deepEqual(reqBad.body, {
    code: 'forbidden',
    message: 'request tokens may not create objectives',
    field: 'form',
  });
  // NOT-1928: form=request is retired — an explicit unsupported
  // refusal, never a stored objective or a delivery acknowledgement.
  const revReq = svc.repo.revision;
  const reqRetired = await svc.request('POST', '/v1/leaders/mara/objectives', {
    body: { form: 'request', title: 'Please do x' }, token: REQUEST, headers: { 'Idempotency-Key': 'req-2' },
  });
  assert.equal(reqRetired.status, 422, JSON.stringify(reqRetired.body));
  assert.deepEqual(reqRetired.body, {
    code: 'unsupported_form',
    message: 'form=request is unsupported and retired: nothing was stored; deliver cross-leader messages through the host wake/inbox instead',
    field: 'form',
  });
  assert.equal(svc.repo.revision, revReq, 'retired form=request must store nothing');
  const rouBad = await svc.request('POST', '/v1/leaders/mara/objectives', {
    body: { form: 'request', title: 'x' }, token: ROUTINE, headers: { 'Idempotency-Key': 'rou-1' },
  });
  assert.equal(rouBad.status, 422, JSON.stringify(rouBad.body));
  assert.equal(rouBad.body.code, 'unsupported_form');
  assert.equal(rouBad.body.field, 'form');
  assert.equal(svc.repo.revision, revReq);
  const rouOk = await svc.request('POST', '/v1/leaders/mara/objectives', {
    body: { form: 'routine', title: 'Nightly fixture' }, token: ROUTINE, headers: { 'Idempotency-Key': 'rou-2' },
  });
  assert.equal(rouOk.status, 201, JSON.stringify(rouOk.body));

  // Scope satisfied for jin, but the token is bound to mara: leader binding.
  svc.repo.putToken({
    id: 'tok-bound-mara', leader: 'mara', label: 'bound', scopes: ['read:mara', 'read:jin'],
    session: null, run: null, revoked: false, _secret: 'qs-probe-bound-mara', created_at: null, version: 1,
  });
  const cross = await svc.request('GET', '/v1/leaders/jin/goals', { token: 'qs-probe-bound-mara' });
  assert.equal(cross.status, 403, JSON.stringify(cross.body));
  assert.equal(cross.body.code, 'forbidden');
  assert.equal(cross.body.field, 'leader');
});

test('8b retired form=request (NOT-1928): request and ordinary tokens store nothing on submit or replay; pre-existing request rows stay readable', async (t) => {
  const svc = await startService({ mode: 'serve' });
  t.after(() => svc.close());
  seedTwoLeaders(svc.repo);

  // A pre-existing cross-leader request row stays readable, untouched.
  const legacy = structuredClone(svc.repo.getObjective('mara/O1'));
  legacy.id = 'mara/R-OLD';
  legacy.form = 'request';
  legacy.quest = 'misc';
  legacy.goal_id = null;
  legacy.title = 'Pre-retirement cross-leader request';
  svc.repo.upsertObjective(legacy);
  const workBefore = await svc.request('GET', '/v1/leaders/mara/work', { token: READ });
  assert.equal(workBefore.status, 200, JSON.stringify(workBefore.body));
  const workTextBefore = JSON.stringify(workBefore.body);
  assert.ok(workTextBefore.includes('mara/R-OLD'), 'pre-existing request row is in the work view');

  const revision = svc.repo.revision;
  const eventsBefore = svc.repo.listEvents(0).length;
  const body = { form: 'request', id: 'mara/R-NEW', title: 'Cross-leader request body must not persist', quest: 'misc' };
  for (const [token, key] of [[REQUEST, 'retired-req-1'], [WRITE, 'retired-write-1']]) {
    const first = await svc.request('POST', '/v1/leaders/mara/objectives', {
      body, token, headers: { 'Idempotency-Key': key },
    });
    assert.equal(first.status, 422, JSON.stringify(first.body));
    assert.deepEqual(first.body, {
      code: 'unsupported_form',
      message: 'form=request is unsupported and retired: nothing was stored; deliver cross-leader messages through the host wake/inbox instead',
      field: 'form',
    });
    assert.ok(!JSON.stringify(first.body).includes('R-NEW'), 'refusal never acknowledges a created id');
    // Replay under the same key and body: same explicit refusal.
    const replay = await svc.request('POST', '/v1/leaders/mara/objectives', {
      body, token, headers: { 'Idempotency-Key': key },
    });
    assert.equal(replay.status, 422, JSON.stringify(replay.body));
    assert.deepEqual(replay.body, first.body);
  }
  assert.equal(svc.repo.revision, revision, 'no revision move: nothing stored');
  assert.equal(svc.repo.listEvents(0).length, eventsBefore, 'no event implying delivery');
  assert.equal(svc.repo.getObjective('mara/R-NEW'), null, 'no misc entry persists');
  assert.ok(!svc.repo.listObjectives('mara').some((o) => o.title === body.title));

  // Request-only credentials still cannot create normal work.
  for (const form of ['new', 'routine', 'child', 'leftover']) {
    const refused = await svc.request('POST', '/v1/leaders/mara/objectives', {
      body: { form, id: `mara/R-BAD-${form}`, title: 'Normal work via request token', quest: 'misc' },
      token: REQUEST, headers: { 'Idempotency-Key': `retired-req-bad-${form}` },
    });
    assert.equal(refused.status, 403, `${form}: ${JSON.stringify(refused.body)}`);
    assert.equal(refused.body.code, 'forbidden');
    assert.equal(refused.body.field, 'form');
  }
  assert.equal(svc.repo.revision, revision);

  // Ordinary authorized objectives and routines still work.
  const ordinary = await svc.request('POST', '/v1/leaders/mara/objectives', {
    body: { form: 'new', title: 'Ordinary authorized objective', goal_id: 'mara/G1', quest: 'mara/G1/Q1' },
    token: WRITE, headers: { 'Idempotency-Key': 'retired-ordinary-1' },
  });
  assert.equal(ordinary.status, 201, JSON.stringify(ordinary.body));
  const routine = await svc.request('POST', '/v1/leaders/mara/objectives', {
    body: { form: 'routine', id: 'mara/ROU-1', title: 'Routine still works', quest: 'misc' },
    token: ROUTINE, headers: { 'Idempotency-Key': 'retired-routine-1' },
  });
  assert.equal(routine.status, 201, JSON.stringify(routine.body));

  // The legacy row is still directly readable and in the work view.
  const got = await svc.request('GET', '/v1/leaders/mara/objectives/mara/R-OLD', { token: READ });
  assert.equal(got.status, 200, JSON.stringify(got.body));
  assert.equal(got.body.form, 'request');
  const workAfter = await svc.request('GET', '/v1/leaders/mara/work', { token: READ });
  assert.equal(workAfter.status, 200, JSON.stringify(workAfter.body));
  assert.ok(JSON.stringify(workAfter.body).includes('mara/R-OLD'), 'legacy request row remains in the work view');
});

test('9 revoked access: created token works, revocation is 401 thereafter; pre-revoked seed is 401', async (t) => {
  const svc = await fakeSeeded(t);
  seedTwoLeaders(svc.repo);
  svc.repo.putToken({
    id: 'tok-pre-revoked', leader: 'mara', label: 'old', scopes: ['read:mara'],
    session: null, run: null, revoked: true, _secret: 'qs-probe-prerevoked', created_at: null, version: 1,
  });
  const pre = await svc.request('GET', '/v1/leaders/mara/goals', { token: 'qs-probe-prerevoked' });
  assert.equal(pre.status, 401);
  assert.equal(pre.body.code, 'unauthorized');

  const created = await svc.request('POST', '/v1/tokens', {
    body: { leader: 'mara', label: 'ephemeral', scopes: ['read:mara'] }, token: ADMIN,
    headers: { 'Idempotency-Key': 'tok-create-1652' },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const secret = created.body.secret;
  const tid = created.body.token.id;
  const usable = await svc.request('GET', '/v1/leaders/mara/goals', { token: secret });
  assert.equal(usable.status, 200);
  const deleted = await svc.request('DELETE', `/v1/tokens/${tid}`, {
    token: ADMIN, headers: { 'Idempotency-Key': 'tok-del-1652' },
  });
  assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
  assert.deepEqual(deleted.body, { id: tid, revoked: true });
  const refused = await svc.request('GET', '/v1/leaders/mara/goals', { token: secret });
  assert.equal(refused.status, 401, JSON.stringify(refused.body));
  assert.deepEqual(refused.body, { code: 'unauthorized', message: 'missing or revoked token', field: 'Authorization' });
});

test('10 HF-1 session label, immutable raised_in and stale If-Match refusals leave state unchanged', async (t) => {
  const svc = await fakeSeeded(t);
  seedTwoLeaders(svc.repo);
  const revision = svc.repo.revision;
  const before = svc.repo.getObjective('mara/O1');

  // HF-1 (NOT-1695): leader scope alone authenticates — a write token
  // bound to no session no longer gets session_required. In fake mode
  // acceptObjective remains the enumerated stub, reached only after
  // the session gate, and writes nothing.
  const noSession = await svc.request('POST', '/v1/leaders/mara/objectives/mara/O1/accept', {
    body: {}, token: WRITE_NOSESSION, headers: { 'Idempotency-Key': 'sess-1', 'If-Match': '1' },
  });
  assert.equal(noSession.status, 501, JSON.stringify(noSession.body));
  assert.equal(noSession.body.code, 'not_implemented');
  assert.equal(svc.repo.revision, revision, 'stub wrote nothing');

  // An explicit session label is accepted and restamps the chat;
  // raised_in (stamped once on create) never moves.
  const labelled = await svc.request('POST', '/v1/leaders/mara/objectives/mara/O1/update', {
    body: { session: 'claude:chat-b', title: 'Labelled update' }, token: WRITE,
    headers: { 'Idempotency-Key': 'bodysess-session', 'If-Match': '1' },
  });
  assert.equal(labelled.status, 200, JSON.stringify(labelled.body));
  assert.equal(labelled.body.session, 'claude:chat-b');
  assert.equal(labelled.body.raised_in, 'claude:session-mara-1');
  assert.equal(labelled.body.version, 2);

  // Absent label on update preserves the stored chat, even for a
  // token bound to no session.
  const unlabelled = await svc.request('POST', '/v1/leaders/mara/objectives/mara/O1/update', {
    body: { title: 'Unlabelled update' }, token: WRITE_NOSESSION,
    headers: { 'Idempotency-Key': 'bodysess-absent', 'If-Match': '2' },
  });
  assert.equal(unlabelled.status, 200, JSON.stringify(unlabelled.body));
  assert.equal(unlabelled.body.session, 'claude:chat-b', 'absent label preserves the chat');
  assert.equal(unlabelled.body.version, 3);

  const revAfterLabel = svc.repo.revision;
  const badRaised = await svc.request('POST', '/v1/leaders/mara/objectives/mara/O1/update', {
    body: { raised_in: 'claude:evil', title: 'Hijack' }, token: WRITE,
    headers: { 'Idempotency-Key': 'bodysess-raised_in', 'If-Match': '3' },
  });
  assert.equal(badRaised.status, 422, JSON.stringify(badRaised.body));
  assert.equal(badRaised.body.code, 'immutable_field');
  assert.equal(badRaised.body.field, 'raised_in');
  assert.equal(svc.repo.revision, revAfterLabel, 'raised_in refusal writes nothing');

  const stale = await svc.request('POST', '/v1/leaders/mara/objectives/mara/O1/update', {
    body: { title: 'Stale' }, token: WRITE, headers: { 'Idempotency-Key': 'stale-1', 'If-Match': '99' },
  });
  assert.equal(stale.status, 412, JSON.stringify(stale.body));
  assert.equal(stale.body.code, 'version_conflict');
  assert.equal(stale.body.field, 'If-Match');
  assert.equal(stale.body.message, 'expected If-Match 3');

  const missing = await svc.request('POST', '/v1/leaders/mara/objectives/mara/O1/update', {
    body: { title: 'No version' }, token: WRITE, headers: { 'Idempotency-Key': 'stale-2' },
  });
  assert.equal(missing.status, 412, JSON.stringify(missing.body));
  assert.equal(missing.body.code, 'version_conflict');

  assert.equal(svc.repo.revision, revAfterLabel, 'every refusal leaves revision unchanged');
  const after = svc.repo.getObjective('mara/O1');
  assert.equal(after.title, 'Unlabelled update');
  assert.equal(after.session, 'claude:chat-b');
  assert.equal(after.raised_in, before.raised_in);
});

test('11 idempotency: same key+payload replays once, changed payload conflicts, independent entities commit', async (t) => {
  const svc = await fakeSeeded(t);
  seedTwoLeaders(svc.repo);
  const payload = { form: 'new', title: 'Idempotent once' };
  const first = await svc.request('POST', '/v1/leaders/mara/objectives', {
    body: payload, token: WRITE, headers: { 'Idempotency-Key': 'idem-1' },
  });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const replay = await svc.request('POST', '/v1/leaders/mara/objectives', {
    body: payload, token: WRITE, headers: { 'Idempotency-Key': 'idem-1' },
  });
  assert.equal(replay.status, 201);
  assert.equal(replay.body.id, first.body.id);
  assert.equal(svc.repo.listObjectives('mara').length, 3, 'replay creates no second objective');

  const conflict = await svc.request('POST', '/v1/leaders/mara/objectives', {
    body: { form: 'new', title: 'Different' }, token: WRITE, headers: { 'Idempotency-Key': 'idem-1' },
  });
  assert.equal(conflict.status, 409, JSON.stringify(conflict.body));
  assert.equal(conflict.body.code, 'payload_conflict');
  assert.equal(conflict.body.field, 'Idempotency-Key');
  assert.equal(svc.repo.listObjectives('mara').length, 3, 'conflict leaves state unchanged');

  const noKey = await svc.request('POST', '/v1/leaders/mara/objectives', { body: payload, token: WRITE });
  assert.equal(noKey.status, 422, JSON.stringify(noKey.body));
  assert.equal(noKey.body.code, 'idempotency_required');
  assert.equal(noKey.body.field, 'Idempotency-Key');

  // Replay of a committed update returns the stored body instead of
  // re-running against the bumped version (no 412, no version 3).
  const upd = await svc.request('POST', '/v1/leaders/mara/objectives/mara/O1/update', {
    body: { title: 'Writer one O1' }, token: WRITE,
    headers: { 'Idempotency-Key': 'upd-1', 'If-Match': '1' },
  });
  assert.equal(upd.status, 200, JSON.stringify(upd.body));
  assert.equal(upd.body.version, 2);
  const updReplay = await svc.request('POST', '/v1/leaders/mara/objectives/mara/O1/update', {
    body: { title: 'Writer one O1' }, token: WRITE,
    headers: { 'Idempotency-Key': 'upd-1', 'If-Match': '1' },
  });
  assert.equal(updReplay.status, 200, JSON.stringify(updReplay.body));
  assert.deepEqual(updReplay.body, upd.body);
  assert.equal(svc.repo.getObjective('mara/O1').version, 2);

  // An independent entity still commits at its own version.
  const other = await svc.request('POST', '/v1/leaders/mara/objectives/mara/O2/update', {
    body: { title: 'Writer two O2' }, token: WRITE,
    headers: { 'Idempotency-Key': 'upd-2', 'If-Match': '1' },
  });
  assert.equal(other.status, 200, JSON.stringify(other.body));
  assert.equal(other.body.version, 2);

  const staleAfter = await svc.request('POST', '/v1/leaders/mara/objectives/mara/O2/update', {
    body: { title: 'Too late' }, token: WRITE,
    headers: { 'Idempotency-Key': 'upd-3', 'If-Match': '1' },
  });
  assert.equal(staleAfter.status, 412);
  assert.equal(svc.repo.getObjective('mara/O2').title, 'Writer two O2');
  assert.equal(svc.repo.getObjective('mara/O2').version, 2);
});

test('12 serve mode rejects every fake control and records nothing', async (t) => {
  const svc = await startService({ mode: 'serve' });
  t.after(() => svc.close());
  seedTwoLeaders(svc.repo);

  for (const [method, path, body] of [
    ['PUT', '/__fake/state', {}],
    ['DELETE', '/__fake/state', null],
    ['POST', '/__fake/script', { method: 'GET', path: '/v1/leaders/mara/board', respond: { status: 503, body: { code: 'store_unavailable', message: 'down', field: null } } }],
    ['GET', '/__fake/requests', null],
  ]) {
    const res = await svc.request(method, path, { body });
    assert.equal(res.status, 404, `${method} ${path}: ${JSON.stringify(res.body)}`);
    assert.deepEqual(res.body, { code: 'not_found', message: 'fake control API is disabled', field: 'path' });
  }
  assert.deepEqual(svc.server.fakeRequests, []);
  assert.deepEqual(svc.server.fakeScripts, []);

  // Serve mode is rejected before the body is parsed: malformed JSON
  // on a fake control is 404 'fake control API is disabled', not 422.
  for (const [method, path] of [
    ['PUT', '/__fake/state'],
    ['POST', '/__fake/script'],
    ['DELETE', '/__fake/state'],
  ]) {
    const res = await svc.request(method, path, { rawBody: '{not json' });
    assert.equal(res.status, 404, `${method} ${path} malformed: ${JSON.stringify(res.body)}`);
    assert.deepEqual(res.body, { code: 'not_found', message: 'fake control API is disabled', field: 'path' });
  }
  assert.deepEqual(svc.server.fakeRequests, []);
  assert.deepEqual(svc.server.fakeScripts, []);

  // Normal serve traffic is unaffected and the repo was not cleared.
  const goals = await svc.request('GET', '/v1/leaders/mara/goals', { token: READ });
  assert.equal(goals.status, 200, JSON.stringify(goals.body));
  assert.equal(goals.body.items.length, 2);
  assert.deepEqual(svc.server.fakeRequests, [], 'serve mode never records');
});

test('13 raw duplicate keys and unsafe integers keep wire identity through the harness (serve + fake)', async (t) => {
  // Reviewer surface: raw JSON text sent through the harness
  // request() rawBody option. Python json.loads is last-wins for
  // duplicate keys and keeps integers exact at any magnitude, so a
  // float-created objective must conflict (409 payload_conflict) —
  // by create hash under a fresh key and by cached response under
  // the same key — when the final duplicate value is the int 1,
  // and neighbour integers ...92/...93 must never replay as one.
  const dup = (id, title) => `"id":"${id}","form":"routine","title":"${title}","quest":"misc"`;
  const raw = (svc, text, key) => svc.request('POST', '/v1/leaders/mara/objectives', {
    token: ROUTINE, rawBody: text, headers: { 'Idempotency-Key': key },
  });

  const svc = await startService({ mode: 'serve' });
  t.after(() => svc.close());
  seedTwoLeaders(svc.repo);

  const created = await raw(svc, `{${dup('mara/RH1', 'Harness dup request')},"effort":1.0}`, 'rh1');
  assert.equal(created.status, 201, created.text);
  const rev = svc.repo.revision;
  const dupFresh = await raw(svc, `{${dup('mara/RH1', 'Harness dup request')},"effort":1.0,"effort":1}`, 'rh1-dup');
  assert.equal(dupFresh.status, 409, dupFresh.text);
  assert.equal(dupFresh.body.code, 'payload_conflict');
  assert.equal(dupFresh.body.field, 'id');
  assert.equal(svc.repo.revision, rev, 'duplicate-key conflict must not write');
  const dupSameKey = await raw(svc, `{${dup('mara/RH1', 'Harness dup request')},"effort":1.0,"effort":1}`, 'rh1');
  assert.equal(dupSameKey.status, 409, dupSameKey.text);
  assert.equal(dupSameKey.body.code, 'payload_conflict');
  assert.equal(dupSameKey.body.field, 'Idempotency-Key');
  assert.equal(svc.repo.revision, rev);
  const floatReplay = await raw(svc, `{${dup('mara/RH1', 'Harness dup request')},"effort":1.0}`, 'rh1-replay');
  assert.equal(floatReplay.status, 200, floatReplay.text);

  const big92 = await raw(svc, `{${dup('mara/RH2', 'Harness big request')},"effort":9007199254740992}`, 'rh2');
  assert.equal(big92.status, 201, big92.text);
  const revBig = svc.repo.revision;
  const big93Fresh = await raw(svc, `{${dup('mara/RH2', 'Harness big request')},"effort":9007199254740993}`, 'rh2-next');
  assert.equal(big93Fresh.status, 409, big93Fresh.text);
  assert.equal(big93Fresh.body.field, 'id');
  const big93SameKey = await raw(svc, `{${dup('mara/RH2', 'Harness big request')},"effort":9007199254740993}`, 'rh2');
  assert.equal(big93SameKey.status, 409, big93SameKey.text);
  assert.equal(big93SameKey.body.field, 'Idempotency-Key');
  assert.equal(svc.repo.revision, revBig);
  assert.equal((await raw(svc, `{${dup('mara/RH2', 'Harness big request')},"effort":9007199254740992}`, 'rh2-replay')).status, 200);

  // The exact digits are the persisted value, not only the hash,
  // whether the digits arrive as raw text or as a BigInt body the
  // harness serializes.
  const big93 = await raw(svc, `{${dup('mara/RH3', 'Harness big exact request')},"effort":9007199254740993}`, 'rh3');
  assert.equal(big93.status, 201, big93.text);
  assert.ok(big93.text.includes('"effort":9007199254740993'), big93.text);
  assert.equal(svc.repo.getObjective('mara/RH3').extra.effort, 9007199254740993n);
  const viaBody = await svc.request('POST', '/v1/leaders/mara/objectives', {
    token: ROUTINE,
    body: { id: 'mara/RH4', form: 'routine', title: 'Harness bigint body', quest: 'misc', effort: 9007199254740993n },
    headers: { 'Idempotency-Key': 'rh4' },
  });
  assert.equal(viaBody.status, 201, viaBody.text);
  assert.ok(viaBody.text.includes('"effort":9007199254740993'), viaBody.text);
  const neighbour = await raw(svc, `{${dup('mara/RH4', 'Harness bigint body')},"effort":9007199254740992}`, 'rh4-next');
  assert.equal(neighbour.status, 409, neighbour.text);
  assert.equal(neighbour.body.field, 'id');

  // Fake mode shares the HTTP idempotency layer: the same key with
  // a duplicate-key/neighbour body conflicts instead of replaying
  // the cached response (Python hashes the parsed body). A fresh
  // key creates a new objective, as in Python's FakeHandlers.
  const fake = await startService({ mode: 'fake' });
  t.after(() => fake.close());
  seedTwoLeaders(fake.repo);
  assert.equal((await raw(fake, `{${dup('mara/RH1', 'Harness dup request')},"effort":1.0}`, 'fh1')).status, 201);
  const fakeDup = await raw(fake, `{${dup('mara/RH1', 'Harness dup request')},"effort":1.0,"effort":1}`, 'fh1');
  assert.equal(fakeDup.status, 409, fakeDup.text);
  assert.equal(fakeDup.body.code, 'payload_conflict');
  assert.equal(fakeDup.body.field, 'Idempotency-Key');
  assert.equal((await raw(fake, `{${dup('mara/RH2', 'Harness big request')},"effort":9007199254740992}`, 'fh2')).status, 201);
  const fakeBig = await raw(fake, `{${dup('mara/RH2', 'Harness big request')},"effort":9007199254740993}`, 'fh2');
  assert.equal(fakeBig.status, 409, fakeBig.text);
  assert.equal(fakeBig.body.field, 'Idempotency-Key');
});

test('14 CLI --set preserves wire float and unsafe integer identity on create replay', async (t) => {
  // Python's CLI parses --set values with json.loads and dumps
  // them back, so effort=1.0 stays a float on the wire and a
  // duplicate --set effort=1 wins as the int. Through the Node
  // CLI the float creation must therefore conflict with the
  // duplicate-key-shaped submission, and unsafe integers must
  // keep their exact digits.
  const svc = await startService({ mode: 'serve' });
  t.after(() => svc.close());
  seedTwoLeaders(svc.repo);
  const cli = (args) => runCli('bin/quest.mjs', [
    '--base-url', svc.baseUrl, '--token', ROUTINE, 'objectives', 'create', '--leader', 'mara',
    ...args,
  ]);
  const refuse = (res, field) => {
    assert.equal(res.status, 1, `stdout: ${res.stdout} stderr: ${res.stderr}`);
    assert.ok(res.stdout.includes('"code": "payload_conflict"'), res.stdout);
    assert.ok(res.stdout.includes(`"field": "${field}"`), res.stdout);
  };

  const created = await cli([
    '--form', 'routine', '--title', 'CLI dup request',
    '--set', 'id="mara/RC1"', '--set', 'quest="misc"', '--set', 'effort=1.0',
    '--idempotency-key', 'rc1',
  ]);
  assert.equal(created.status, 0, `stdout: ${created.stdout} stderr: ${created.stderr}`);
  const rev = svc.repo.revision;
  refuse(await cli([
    '--form', 'routine', '--title', 'CLI dup request',
    '--set', 'id="mara/RC1"', '--set', 'quest="misc"', '--set', 'effort=1.0', '--set', 'effort=1',
    '--idempotency-key', 'rc1-dup',
  ]), 'id');
  assert.equal(svc.repo.revision, rev);
  refuse(await cli([
    '--form', 'routine', '--title', 'CLI dup request',
    '--set', 'id="mara/RC1"', '--set', 'quest="misc"', '--set', 'effort=1.0', '--set', 'effort=1',
    '--idempotency-key', 'rc1',
  ]), 'Idempotency-Key');
  assert.equal(svc.repo.revision, rev);
  const replay = await cli([
    '--form', 'routine', '--title', 'CLI dup request',
    '--set', 'id="mara/RC1"', '--set', 'quest="misc"', '--set', 'effort=1.0',
    '--idempotency-key', 'rc1-replay',
  ]);
  assert.equal(replay.status, 0, `stdout: ${replay.stdout} stderr: ${replay.stderr}`);

  const big = await cli([
    '--form', 'routine', '--title', 'CLI big request',
    '--set', 'id="mara/RC2"', '--set', 'quest="misc"', '--set', 'effort=9007199254740993',
    '--idempotency-key', 'rc2',
  ]);
  assert.equal(big.status, 0, `stdout: ${big.stdout} stderr: ${big.stderr}`);
  assert.ok(big.stdout.includes('"effort": 9007199254740993'), big.stdout);
  assert.equal(svc.repo.getObjective('mara/RC2').extra.effort, 9007199254740993n);
  const revBig = svc.repo.revision;
  refuse(await cli([
    '--form', 'routine', '--title', 'CLI big request',
    '--set', 'id="mara/RC2"', '--set', 'quest="misc"', '--set', 'effort=9007199254740992',
    '--idempotency-key', 'rc2-next',
  ]), 'id');
  assert.equal(svc.repo.revision, revBig);
});

test('15 CLI --set inherited-property keys stay valid JSON and Python int spellings normalize', async (t) => {
  // --set toString=hello alongside a raw float segment: the raw
  // segment map must not read Object.prototype.toString back as a
  // segment (that emitted the function's source as the value,
  // which no JSON parser accepts). Python's CLI emits the string.
  const svc = await startService({ mode: 'serve' });
  t.after(() => svc.close());
  seedTwoLeaders(svc.repo);
  const created = await runCli('bin/quest.mjs', [
    '--base-url', svc.baseUrl, '--token', ROUTINE, 'objectives', 'create', '--leader', 'mara',
    '--form', 'routine', '--title', 'CLI inherited key request',
    '--set', 'id="mara/RC3"', '--set', 'quest="misc"', '--set', 'effort=1.0',
    '--set', 'toString=hello', '--set', 'constructor=world',
    '--idempotency-key', 'rc3',
  ]);
  assert.equal(created.status, 0, `stdout: ${created.stdout} stderr: ${created.stderr}`);
  assert.equal(svc.repo.getObjective('mara/RC3').extra.toString, 'hello');
  assert.equal(svc.repo.getObjective('mara/RC3').extra.constructor, 'world');

  // Python argparse int() accepts +1, 01 and 1_0 for --priority /
  // --if-match / --after; the Node CLI must accept and normalize
  // them (canonical digits, unsafe magnitudes exact) instead of
  // exiting 2.
  let captured = null;
  const fetchImpl = async (url, opts) => {
    captured = { url, ...opts };
    return { status: 200, text: async () => '{}' };
  };
  const quiet = { fetchImpl, writeStdout: () => {}, writeStderr: () => {} };
  const priorityBody = async (v) => {
    captured = null;
    const code = await runQuest([
      '--base-url', 'http://127.0.0.1:1', '--token', 't', 'objectives', 'create', '--leader', 'mara',
      '--form', 'request', '--title', 'T', '--priority', v, '--set', 'id="mara/RCX"',
      '--idempotency-key', 'kx',
    ], quiet);
    assert.equal(code, 0, `priority ${v}`);
    return captured.body;
  };
  assert.equal(JSON.parse(await priorityBody('+1')).priority, 1);
  assert.equal(JSON.parse(await priorityBody('01')).priority, 1);
  assert.equal(JSON.parse(await priorityBody('1_0')).priority, 10);
  assert.ok((await priorityBody('+9007199254740993')).includes('"priority": 9007199254740993'));
  assert.ok((await priorityBody('09007199254740993')).includes('"priority": 9007199254740993'));
  assert.equal(await runQuest([
    '--base-url', 'http://127.0.0.1:1', '--token', 't', 'objectives', 'create', '--leader', 'mara',
    '--priority', '1__0',
  ], quiet), 2);

  for (const v of ['+1', '01']) {
    captured = null;
    assert.equal(await runQuest([
      '--base-url', 'http://127.0.0.1:1', '--token', 't', 'events', 'list', '--after', v,
    ], quiet), 0);
    assert.ok(captured.url.endsWith('/v1/events?after=1'), captured.url);
  }
  captured = null;
  assert.equal(await runQuest([
    '--base-url', 'http://127.0.0.1:1', '--token', 't', 'objectives', 'create', '--leader', 'mara',
    '--form', 'request', '--title', 'T', '--if-match', '+9007199254740993', '--idempotency-key', 'kx',
  ], quiet), 0);
  assert.equal(captured.headers['If-Match'], '9007199254740993');
});

test('16 CLI equals-form flags, Python int spellings, inherited --set keys through spread bodies', async () => {
  // Python argparse accepts --flag=value for every long option, so
  // --priority=+1 / --priority=01 / --after=+01 / --if-match=01 and
  // --set=key=value must work exactly like the space form (exit 0,
  // canonical digits). A --set key naming an Object.prototype member
  // (toString) must emit a valid JSON string on every command shape,
  // including auto-start whose body is rebuilt by spreading the
  // collected body (raw float segments must survive that spread).
  let captured = null;
  const fetchImpl = async (url, opts) => {
    captured = { url, ...opts };
    return { status: 200, text: async () => '{}' };
  };
  const quiet = { fetchImpl, writeStdout: () => {}, writeStderr: () => {} };
  const base = ['--base-url', 'http://127.0.0.1:1', '--token', 't'];

  assert.equal(await runQuest([...base, 'goals', 'create', '--leader=mara', '--priority=+1'], quiet), 0);
  assert.ok(captured.body.includes('"priority": 1'), captured.body);
  assert.equal(await runQuest([...base, 'goals', 'create', '--leader', 'mara', '--priority=01'], quiet), 0);
  assert.ok(captured.body.includes('"priority": 1'), captured.body);

  assert.equal(await runQuest([...base, 'events', 'list', '--after=+01'], quiet), 0);
  assert.ok(captured.url.endsWith('/v1/events?after=1'), captured.url);

  assert.equal(await runQuest([...base, 'objectives', 'update', '--leader', 'mara', '--id', 'mara/O1', '--if-match=01', '--title', 'x'], quiet), 0);
  assert.equal(captured.headers['If-Match'], '1');

  // Unicode Nd digits: Python int() accepts them for --priority.
  assert.equal(await runQuest([...base, 'goals', 'create', '--leader', 'mara', '--priority', '١٢'], quiet), 0);
  assert.ok(captured.body.includes('"priority": 12'), captured.body);

  // Equals-form --set with an inherited-property key: valid JSON
  // string value, raw float segment spliced verbatim.
  assert.equal(await runQuest([...base, 'objectives', 'create', '--leader', 'mara', '--set=effort=1.0', '--set=toString=hello'], quiet), 0);
  assert.ok(captured.body.includes('"effort": 1.0'), captured.body);
  assert.equal(JSON.parse(captured.body).toString, 'hello');

  // Auto-start rebuilds its body by spreading the collected body;
  // the raw segment (1.0, not 1) and the toString string must both
  // survive, and the emitted body must be parseable JSON.
  assert.equal(await runQuest([...base, 'auto-start', 'put', '--leader', 'mara', '--set', 'effort=1.0', '--set', 'toString=hello'], quiet), 0);
  assert.ok(captured.body.includes('"effort": 1.0'), captured.body);
  assert.equal(JSON.parse(captured.body).toString, 'hello');
});

// NOT-1932 over the wire (fake mode shares the settle close and the
// quest clarification writers): why/finish line/date and the owner
// yes round-trip on create/update, pause/resume carry and clear
// their reason, and a dropped close reads back its own outcome.
test('17 NOT-1932 quest clarification fields, pause/resume and dropped close over HTTP', async (t) => {
  const svc = await fakeSeeded(t);
  seedTwoLeaders(svc.repo);
  let k = 0;
  const call = async (method, path, body = null, version = null) => {
    k += 1;
    const headers = { 'Idempotency-Key': `not1932-http-${k}` };
    if (version != null) headers['If-Match'] = String(version);
    return svc.request(method, path, { body, token: WRITE, headers });
  };
  const created = await call('POST', '/v1/leaders/mara/quests', {
    goal_id: 'mara/G1', title: 'HTTP quest', why: 'wire round-trip',
    done_when: 'read back over HTTP', by: '2026-03-01',
    owner_yes: { answer: 'Yes, over HTTP', source: 'owner chat' },
    stances: [{ link: 'knowledge:stances/http', position: 'wire facts decide' }],
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const qid = created.body.id;
  assert.equal(created.body.why, 'wire round-trip');
  assert.equal(created.body.owner_yes.answer, 'Yes, over HTTP');
  assert.deepEqual(created.body.stances, [{ link: 'knowledge:stances/http', position: 'wire facts decide' }]);

  const paused = await call('POST', `/v1/leaders/mara/quests/${qid}/update`,
    { state: 'paused', pause_reason: 'parked over HTTP' }, created.body.version);
  assert.equal(paused.status, 200, JSON.stringify(paused.body));
  assert.equal(paused.body.state, 'paused');
  assert.equal(paused.body.pause_reason, 'parked over HTTP');

  const resumed = await call('POST', `/v1/leaders/mara/quests/${qid}/update`,
    { state: 'active' }, paused.body.version);
  assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
  assert.equal(resumed.body.pause_reason, null);

  const dropped = await call('POST', `/v1/leaders/mara/quests/${qid}/close`, {
    outcome: 'dropped', reason: 'owner agreed over HTTP',
    owner_quote: 'drop it', source: 'owner chat',
  }, resumed.body.version);
  assert.equal(dropped.status, 200, JSON.stringify(dropped.body));
  assert.equal(dropped.body.state, 'dropped');
  assert.equal(dropped.body.outcome, 'dropped');
  assert.equal(dropped.body.drop_reason, 'owner agreed over HTTP');
});

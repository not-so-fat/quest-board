// NOT-1650 focused contract scenarios (budget: 10) plus the
// ported regressions they reference. Run:
//   node --test runtime/test/contract.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  OPENAPI_PATH, REPO_ROOT, RUNTIME_ROOT, TWO_LEADERS_PATH,
  compareCliResult, compareHttpStep, makeService,
  runCli, seedTwoLeaders, startService,
} from '../src/harness.mjs';
import { HandlerRegistry, loadOpenApi } from '../src/registry.mjs';
import { FAKE_STUB_OPERATIONS, STUB_OPERATIONS, createHandlers } from '../src/handlers.mjs';
import { FixedClock } from '../src/clock.mjs';
import { MemoryRepository, mergeObjectiveFields, OBJECTIVE_FIELDS, REPOSITORY_METHODS } from '../src/repository.mjs';

const cases = JSON.parse(readFileSync(resolve(RUNTIME_ROOT, 'test/contract-cases.json'), 'utf8'));
const suiteMap = JSON.parse(readFileSync(resolve(RUNTIME_ROOT, 'test/suite-map.json'), 'utf8'));
const doc = loadOpenApi(OPENAPI_PATH);

test('1 registry enumerates every OpenAPI operation and rejects duplicates', () => {
  const registry = new HandlerRegistry(doc);
  const ids = registry.operationIds();
  assert.equal(ids.length, 52);
  assert.equal(new Set(ids).size, ids.length, 'operationIds must be unique in the document');
  for (const required of ['listGoals', 'createObjective', 'getBoard', 'submitResult', 'tickRoutines', 'fireRoutine']) {
    assert.ok(ids.includes(required), required);
  }
  // Duplicate registration is rejected.
  const full = makeService().registry;
  assert.throws(() => full.register('listGoals', () => {}), /duplicate handler for operationId: listGoals/);
  // Unknown operation registration is rejected.
  const fresh = new HandlerRegistry(doc);
  assert.throws(() => fresh.register('noSuchOperation', () => {}), /unknown operationId: noSuchOperation/);
  assert.throws(() => fresh.register('listGoals', 'not-a-function'), /must be a function/);
  // Missing operation fails completeness.
  fresh.register('listGoals', () => {});
  assert.throws(() => fresh.assertComplete(), /missing: \[abortImport, /);
});

test('2 two-leader fixture seeds memory with per-leader isolation at revision 29', () => {
  const repo = new MemoryRepository();
  seedTwoLeaders(repo);
  assert.equal(repo.revision, 29);
  assert.deepEqual(repo.listGoals('mara').map((g) => g.id), ['mara/G1', 'mara/G2']);
  assert.deepEqual(repo.listGoals('jin').map((g) => g.id), ['jin/G1']);
  assert.deepEqual(repo.listQuests('mara').map((q) => q.id), ['mara/G1/Q1', 'mara/G1/Q2']);
  assert.deepEqual(repo.listQuests('jin').map((q) => q.id), ['jin/G1/Q1']);
  assert.deepEqual(repo.listObjectives('mara').map((o) => o.id), ['mara/O1', 'mara/O2']);
  assert.deepEqual(repo.listObjectives('jin').map((o) => o.id), ['jin/O1']);
  assert.deepEqual(repo.getFocus('mara').focus, ['mara/G1/Q1']);
  assert.deepEqual(repo.getFocus('jin').focus, []);
  assert.equal(repo.getTokenBySecret('qs-fixture-mara-write').leader, 'mara');
  assert.equal(repo.getTokenBySecret('qs-fixture-jin-write').leader, 'jin');
  assert.equal(repo.getResult('run-fixture-1').result.status, 'complete');
  assert.equal(repo.getSetting('auto_start', 'mara').enabled, true);
  assert.equal(repo.getSetting('auto_start', 'jin').enabled, false);
  // Fixture file identity: the packaged copy must match canonical.
  const packaged = JSON.parse(readFileSync(
    resolve(REPO_ROOT, 'src/quest_service/data/fake-fixtures/two-leaders.json'), 'utf8'));
  const canonical = JSON.parse(readFileSync(TWO_LEADERS_PATH, 'utf8'));
  assert.deepEqual(packaged, canonical);
});

test('3 atomic commit exposes its revision and ordered events', () => {
  const repo = new MemoryRepository();
  seedTwoLeaders(repo);
  const before = repo.revision;
  // One commit, one write: exactly one new revision.
  repo.atomic(() => {
    repo.upsertGoal({ id: 'mara/G9', leader: 'mara', title: 'Tx goal', state: 'active' });
  });
  assert.equal(repo.revision, before + 1);
  assert.equal(repo.getGoal('mara/G9').revision, before + 1);
  assert.equal(repo.getGoal('mara/G9').version, 1);
  // Events inside a commit are ordered by seq == revision.
  const returned = repo.atomic(() => [
    repo.appendEvent({ type: 'objective.created', leader: 'mara', entity_id: 'mara/O1', at: '2026-01-15T12:00:00-08:00', body: {} }),
    repo.appendEvent({ type: 'objective.updated', leader: 'mara', entity_id: 'mara/O1', at: '2026-01-15T12:01:00-08:00', body: {} }),
  ]);
  assert.ok(returned[0].seq < returned[1].seq);
  assert.equal(returned[0].seq, returned[0].revision);
  const listed = repo.listEvents(returned[0].seq - 1);
  assert.deepEqual(listed.map((e) => e.seq), [returned[0].seq, returned[1].seq]);
  assert.deepEqual(repo.listEvents(returned[0].seq).map((e) => e.seq), [returned[1].seq]);
  // Nested transactions join the outer commit.
  repo.atomic(() => repo.atomic(() => repo.setFocus('mara', [])));
  assert.deepEqual(repo.getFocus('mara').focus, []);
});

test('4 injected commit failure exposes neither writes, events, nor revision', () => {
  const repo = new MemoryRepository();
  seedTwoLeaders(repo);
  const before = repo.revision;
  const eventsBefore = repo.listEvents(0).length;
  repo.failNextCommit = true;
  assert.throws(
    () => repo.atomic(() => {
      repo.upsertObjective({
        id: 'mara/O9', leader: 'mara', title: 'Doomed', owner: 'leader:mara',
        session: 'claude:s1', raised_in: 'claude:s1', status: 'active',
        waiting_on: 'none', quest: 'misc', keys: [], depends_on: [],
      });
      repo.appendEvent({ type: 'objective.created', leader: 'mara', entity_id: 'mara/O9', at: '2026-01-15T12:00:00-08:00', body: {} });
    }),
    /injected commit failure/,
  );
  assert.equal(repo.revision, before);
  assert.equal(repo.getObjective('mara/O9'), null);
  assert.equal(repo.listEvents(0).length, eventsBefore);
  assert.equal(repo.failNextCommit, false);
  // A mid-transaction exception rolls back the same way.
  assert.throws(
    () => repo.atomic(() => {
      repo.upsertGoal({ id: 'mara/G8', leader: 'mara', title: 'Doomed goal', state: 'active' });
      throw new Error('boom');
    }),
    /boom/,
  );
  assert.equal(repo.revision, before);
  assert.equal(repo.getGoal('mara/G8'), null);
});

test('5 OpenAPI walk regression: scopes, error codes, success and 401/403 per operation', () => {
  const requiredCodes = [
    'title_required', 'invalid_quest', 'closed_quest', 'invalid_parent',
    'canceled_anchor', 'session_required', 'direct_close', 'immutable_field',
    'check_by_required', 'ask_required', 'proposal_ids_invalid',
    'merged_check_unresolvable', 'owner_quote_required', 'not_handed_over',
    'payload_conflict', 'key_conflict', 'blocked_dependency', 'on_hold',
    'other_session', 'attempt_unresolved', 'attempt_expired',
    'auto_start_stopped', 'not_auto_startable', 'result_invalid',
    'result_missing', 'result_locked', 'not_latest_run', 'open_objectives',
    'done_when_missing', 'not_implemented',
    'unauthorized', 'forbidden', 'not_found', 'validation_failed',
    'version_conflict', 'idempotency_required', 'store_unavailable', 'scheduler_conflict',
  ];
  for (const code of requiredCodes) {
    assert.ok(doc.info['x-error-codes'].includes(code), `x-error-codes ${code}`);
    assert.ok(doc.components.schemas.Error.properties.code.enum.includes(code), `enum ${code}`);
  }
  for (const scope of ['read:<leader>', 'write:<leader>', 'request:<leader>', 'routine:<leader>', 'result:<run>', 'signals', 'admin']) {
    assert.ok(doc.info['x-scopes'].includes(scope), scope);
  }
  let count = 0;
  for (const [path, methods] of Object.entries(doc.paths)) {
    for (const [method, operation] of Object.entries(methods)) {
      count += 1;
      assert.ok(operation.operationId, path);
      assert.ok(['200', '201', '204'].some((c) => c in operation.responses), `${method} ${path} success`);
      assert.ok(operation['x-scopes']?.length, `${method} ${path} scopes`);
      assert.ok('401' in operation.responses && '403' in operation.responses, `${method} ${path} 401/403`);
      assert.notEqual(method.toUpperCase(), 'PATCH', path);
      assert.ok(!path.includes('release'), path);
      if (method.toUpperCase() === 'PUT') {
        assert.ok(!/\/objectives(\/\{id\})?$/.test(path), path);
        assert.ok(!/\/(quests|goals)(\/\{id\})?$/.test(path), path);
      }
    }
  }
  assert.ok(count >= 40);
  // Drift: objective field set matches the OpenAPI Objective schema.
  const schemaFields = new Set(Object.keys(doc.components.schemas.Objective.properties));
  for (const f of schemaFields) assert.ok(OBJECTIVE_FIELDS.has(f), `Objective schema field ${f}`);
  for (const f of OBJECTIVE_FIELDS) assert.ok(schemaFields.has(f), `domain field ${f}`);
  // Repository interface is the frozen method list.
  assert.ok(REPOSITORY_METHODS.length >= 40);
  const merged = mergeObjectiveFields(
    { id: 'mara/O1', leader: 'mara', session: 'claude:s1', extra: { keep: 1 } },
    { title: 'New', mystery: 7, session: 'claude:evil', version: 99 },
  );
  assert.equal(merged.title, 'New');
  assert.deepEqual(merged.extra, { keep: 1, mystery: 7 });
  assert.equal(merged.session, 'claude:s1');
  assert.equal(merged.version, undefined);
});

test('6 HTTP contract cases match the frozen Python baseline exactly', async () => {
  assert.ok(cases.http.length >= 10);
  const runCase = async (c) => {
    const svc = await startService({ mode: c.mode ?? 'fake' });
    try {
      if (c.seed === 'two-leaders') seedTwoLeaders(svc.repo);
      if (c.seed === 'two-leaders-revoked') {
        seedTwoLeaders(svc.repo);
        const tok = svc.repo.getToken('tok-mara-read');
        svc.repo.putToken({ ...tok, revoked: true });
      }
      for (const [i, step] of c.steps.entries()) {
        const observed = await svc.request(step.request.method, step.request.path, {
          body: step.request.body ?? null,
          token: step.request.token ?? null,
          headers: step.request.headers ?? {},
        });
        compareHttpStep(c.name, `step${i} ${step.request.method} ${step.request.path}`, observed, step.expect);
      }
    } finally {
      await svc.close();
    }
  };
  for (const c of cases.http) await runCase(c);
  // Node-only boundary expectations (stubbed lifecycle ports) are
  // kept separate from the Python baseline cases above.
  for (const c of cases.nodeOnly ?? []) await runCase(c);
});

test('7 CLI contract cases match streams and exit codes', async () => {
  const svc = await startService();
  seedTwoLeaders(svc.repo);
  try {
    for (const c of cases.cli) {
      const argv = c.argv.map((a) => (c.server ? a.replaceAll('{{baseUrl}}', svc.baseUrl) : a));
      const observed = await runCli('bin/quest.mjs', argv, { input: c.stdin ?? '' });
      assert.equal(observed.error, null, `${c.name}: spawn error ${observed.error}`);
      compareCliResult(c.name, observed, c.expect);
    }
  } finally {
    await svc.close();
  }
});

test('8 comparator fails on a mutated status and on a missing operation', () => {
  assert.throws(
    () => compareHttpStep('probe', 'step0', { status: 200, body: { code: 'x' }, headers: {}, text: '' }, { status: 201 }),
    /status mutated — actual 200, expected 201/,
  );
  assert.throws(
    () => compareCliResult('probe', { status: 0, stdout: '', stderr: '' }, { exit: 1 }),
    /exit mutated/,
  );
  const registry = new HandlerRegistry(doc);
  registry.registerAll(createHandlers(new MemoryRepository(), new FixedClock('2026-01-15T12:00:00-08:00')));
  registry.assertComplete();
  // Removing one operation from coverage must fail completeness:
  const partial = new HandlerRegistry(doc);
  for (const id of registry.operationIds()) {
    if (id !== 'getBoard') partial.register(id, () => {});
  }
  assert.throws(() => partial.assertComplete(), /missing: \[getBoard\]/);
});

test('9 every operation has a callable handler; lifecycle stubs keep the 501 shape', async () => {
  const svc = await startService();
  try {
    for (const op of svc.registry.operations()) {
      assert.equal(typeof svc.server.serveHandler(op.operationId), 'function', op.operationId);
    }
    assert.deepEqual(svc.registry.handlerIds(), svc.registry.operationIds().slice().sort());
    seedTwoLeaders(svc.repo);
    for (const opid of FAKE_STUB_OPERATIONS) {
      const handler = svc.registry.handler(opid);
      assert.throws(
        () => handler({ params: {}, query: {}, body: {}, token: {}, headers: {} }),
        (err) => err.apiStatus === 501 && err.apiCode === 'not_implemented' && err.message === `${opid} is not implemented yet`,
        opid,
      );
    }
    // Serve mode stubs the full lifecycle list, including the two
    // objective writes that fake mode implements.
    const serveSvc = makeService({ mode: 'serve' });
    for (const opid of STUB_OPERATIONS) {
      assert.throws(
        () => serveSvc.registry.handler(opid)({ params: {}, query: {}, body: {}, token: {}, headers: {} }),
        (err) => err.apiStatus === 501 && err.message === `${opid} is not implemented yet`,
        `serve ${opid}`,
      );
    }
    // Over HTTP a stubbed lifecycle op passes boundary checks first:
    // stale If-Match is still 412, not 501 (order frozen from Python).
    const stale = await svc.request('POST', '/v1/leaders/mara/objectives/mara/O1/update', {
      body: { title: 'Stale' }, token: 'qs-fixture-mara-write',
      headers: { 'Idempotency-Key': 'stub-order-1', 'If-Match': '99' },
    });
    assert.equal(stale.status, 412);
  } finally {
    await svc.close();
  }
});

test('10 suite map and bin layout: every Python suite maps to an existing Node entry', () => {
  assert.ok(suiteMap.suites.length >= 5);
  for (const row of suiteMap.suites) {
    assert.ok(['ported', 'boundary', 'oracle'].includes(row.status), row.python);
    assert.ok(existsSync(resolve(REPO_ROOT, row.python.split(' ')[0])), `python suite exists: ${row.python}`);
    assert.ok(existsSync(resolve(REPO_ROOT, row.node)), `node entry exists: ${row.node}`);
    assert.ok(row.covers?.length > 10, row.python);
  }
  const pkg = JSON.parse(readFileSync(resolve(RUNTIME_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.type, 'module');
  assert.ok(pkg.engines.node.includes('22'));
  for (const rel of Object.values(pkg.bin)) {
    assert.ok(existsSync(resolve(RUNTIME_ROOT, rel)), `bin exists: ${rel}`);
  }
  assert.ok(!existsSync(resolve(RUNTIME_ROOT, 'node_modules')), 'no installed dependencies');
  // Independent entry point: the root npm wrapper is untouched.
  assert.ok(!existsSync(resolve(REPO_ROOT, 'runtime/node_modules')));
});

test('11 ported regressions: revoked-token flow and leader-bound admin claims', async () => {
  const svc = await startService();
  seedTwoLeaders(svc.repo);
  try {
    // Python test_revoked_token_401: create -> use -> revoke -> 401.
    const created = await svc.request('POST', '/v1/tokens', {
      body: { leader: 'mara', label: 'ephemeral', scopes: ['read:mara'] },
      token: 'qs-fixture-jin-admin',
      headers: { 'Idempotency-Key': 'tok-create-1' },
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const secret = created.body.secret;
    const tid = created.body.token.id;
    assert.equal(tid, 'tok-1');
    const usable = await svc.request('GET', '/v1/leaders/mara/goals', { token: secret });
    assert.equal(usable.status, 200);
    const deleted = await svc.request('DELETE', `/v1/tokens/${tid}`, {
      token: 'qs-fixture-jin-admin',
      headers: { 'Idempotency-Key': 'tok-del-1' },
    });
    assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
    assert.deepEqual(deleted.body, { id: 'tok-1', revoked: true });
    const refused = await svc.request('GET', '/v1/leaders/mara/goals', { token: secret });
    assert.equal(refused.status, 401);
    assert.deepEqual(refused.body, {
      code: 'unauthorized', message: 'missing or revoked token', field: 'Authorization',
    });
    // A leader-bound admin token sees the full claim list (Python
    // listClaims: admin scope lifts the leader filter entirely).
    svc.repo.putToken({
      id: 'tok-jin-bound-admin', leader: 'jin', label: 'bound admin',
      scopes: ['admin', 'read:jin'], session: null, run: null, revoked: false,
      _secret: 'qs-probe-bound-admin', created_at: '2026-01-15T12:00:00-08:00', version: 1,
    });
    const claims = await svc.request('GET', '/v1/claims?key=fixture-key-1', {
      token: 'qs-probe-bound-admin',
    });
    assert.equal(claims.status, 200, JSON.stringify(claims.body));
    assert.deepEqual(claims.body.items.map((c) => [c.key, c.leader, c.objective_id]), [
      ['fixture-key-1', 'mara', 'mara/O1'],
    ]);
  } finally {
    await svc.close();
  }
});

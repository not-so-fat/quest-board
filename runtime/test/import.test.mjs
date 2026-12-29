// NOT-1654: scoped tokens and staged quest imports (serve-mode port
// of service.py against the memory repository).
//
// Replays the token and import scenarios from
// tests/test_quest_service_store.py (TestTokens, TestImports,
// including the NOT-1615 action_class cases) over real loopback
// HTTP, plus the mixed-legacy-fixture criterion: a staged batch
// carrying legacy spellings, an active-attempt/claim seed from the
// two-leaders fixture, and an unsupported action class must report
// its fixes and rejected rows, leave every read unchanged on abort,
// and expose the valid batch atomically on activation.
//
// Budget: 9 focused scenarios, plus 4 repair-round regressions
// (tests 10-13: a `__proto__` leader key, Python float formatting
// in original_bytes, integral-valued float preservation through
// the HTTP parser, and the same preservation through typed-object
// harness bodies and the CLI client), plus 2 repair-round-5
// regressions (tests 14-15: staged/activated values keep big ints
// and integral floats exact beyond original_bytes, and the
// idempotency hash distinguishes 1 from 1.0 and 0 from -0.0), plus
// repair-round-4 regressions (tests 16-17: a big int in a *known*
// integer field (goal priority) stays exact and readable on memory
// and SQLite (no 503), and the CLI stdout / fake-mode import paths
// keep the same wire types), plus repair-round-5 follow-ups
// (tests 18-19: the idempotency hash is Python's canonical
// json.dumps(sort_keys=True) hash, so Python-written records
// replay and float twins still conflict; fake-state and fixture
// seeding keep staged-import big ints and integral floats exact), plus
// a repair-round-6 regression (test 20: an imported big-int goal
// priority keeps its Python work ordering instead of collapsing to
// the invalid-priority fallback), plus a repair-round-7 regression
// (test 21: the same BigInt priority is accepted by board-snapshot
// validation, as Python isinstance(int) accepts it), plus a
// repair-round-8 regression (test 22: the live board fetch parses
// the raw wire response losslessly, so the BigInt priority
// round-trips through fetchBoardSnapshot exactly and still
// work-orders after the 10000-priority goal). Run:
//   node --test runtime/test/import.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteRepository } from '../src/sqlite_repository.mjs';
import { MemoryRepository } from '../src/repository.mjs';
import {
  OPENAPI_PATH, TWO_LEADERS_PATH, loadFixtureFile, runCli, seedTwoLeaders, startService,
} from '../src/harness.mjs';
import { pythonJsonDumpsSorted } from '../src/import-staging.mjs';
import { parsePythonJson } from '../src/python-json.mjs';
import { adaptBoard, fetchBoardSnapshot, validateSnapshot } from '../src/board-snapshot.mjs';
import { pyJsonDumps } from '../src/board-server.mjs';
import { loadOpenApi } from '../src/registry.mjs';

const ADMIN = 'qs-fixture-jin-admin';
const READ = 'qs-fixture-mara-read';
const WRITE = 'qs-fixture-mara-write';
const JINREAD = 'qs-fixture-jin-read';
const doc = loadOpenApi(OPENAPI_PATH);

let keySeq = 0;
function call(svc, method, path, { body = null, token = null, version = null } = {}) {
  const headers = {};
  if (method !== 'GET') headers['Idempotency-Key'] = `imp-test-${++keySeq}`;
  if (version != null) headers['If-Match'] = String(version);
  return svc.request(method, path, { body, token, headers });
}

async function serveSeeded() {
  const svc = await startService({ mode: 'serve' });
  seedTwoLeaders(svc.repo);
  return svc;
}

// Python manifest from TestImports._manifest (legacy spellings on
// the mara objective; canonical spellings on the jin objective).
function manifest() {
  return {
    leaders: {
      mara: {
        goals: [{ id: 'mara/G5', title: 'Imported goal', state: 'active' }],
        quests: [{ id: 'mara/G5/Q1', leader: 'mara', goal_id: 'mara/G5', title: 'Imported quest', state: 'active' }],
        objectives: [{
          id: 'mara/O50', leader: 'mara', title: 'Imported objective', owner: 'leader:mara',
          goal: 'mara/G5', quest_id: 'mara/G5/Q1', waitingOn: 'none', status: 'in-progress',
        }],
      },
      jin: {
        goals: [{ id: 'jin/G5', title: 'Jin imported goal', state: 'active' }],
        quests: [{ id: 'jin/G5/Q1', leader: 'jin', goal_id: 'jin/G5', title: 'Jin imported quest', state: 'active' }],
        objectives: [{
          id: 'jin/O50', leader: 'jin', title: 'Jin imported objective', owner: 'leader:jin',
          goal_id: 'jin/G5', quest: 'jin/G5/Q1',
        }],
      },
    },
  };
}

function actionClassManifest(objectives) {
  return {
    leaders: {
      mara: {
        goals: [{ id: 'mara/G5', title: 'Imported goal', state: 'active' }],
        quests: [{ id: 'mara/G5/Q1', leader: 'mara', goal_id: 'mara/G5', title: 'Imported quest', state: 'active' }],
        objectives,
      },
    },
  };
}

function actionClassObj(oid, over = {}) {
  return {
    id: oid, leader: 'mara', title: `Title for ${oid}`, owner: 'leader:mara',
    goal_id: 'mara/G5', quest: 'mara/G5/Q1', session: 'claude:s1', ...over,
  };
}

// Python json.dumps(payload, sort_keys=True) for ASCII payloads:
// sorted keys, ", " / ": " separators.
function pyDumps(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(pyDumps).join(', ')}]`;
  const parts = Object.keys(value).sort().map((k) => `${JSON.stringify(k)}: ${pyDumps(value[k])}`);
  return `{${parts.join(', ')}}`;
}

test('1 token creation returns the secret once, cleaned token object, and refuses wrong scope', async () => {
  const svc = await serveSeeded();
  try {
    // Wrong scope: a read token and a write token cannot mint tokens.
    for (const tok of [READ, WRITE]) {
      const refused = await call(svc, 'POST', '/v1/tokens', {
        body: { leader: 'mara', label: 'nope', scopes: ['read:mara'] }, token: tok,
      });
      assert.equal(refused.status, 403, JSON.stringify(refused.body));
      assert.deepEqual(refused.body, {
        code: 'forbidden', message: "token lacks required scope ['admin']", field: 'Authorization',
      });
    }
    const noToken = await call(svc, 'POST', '/v1/tokens', {
      body: { leader: 'mara', label: 'nope', scopes: ['read:mara'] },
    });
    assert.equal(noToken.status, 401);

    const created = await call(svc, 'POST', '/v1/tokens', {
      body: { leader: 'mara', label: 'bound', scopes: ['write:mara'], session: 'claude:s9' },
      token: ADMIN,
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const { secret, token } = created.body;
    assert.match(secret, /^qs_[0-9a-f]{32}$/);
    assert.equal(token.label, 'bound');
    assert.deepEqual(token.scopes, ['write:mara']);
    assert.equal(token.session, 'claude:s9');
    assert.equal(token.revoked, false);
    // Secrecy: the token object carries no secret material, and the
    // secret appears exactly once in the whole response text.
    assert.equal('_secret' in token, false);
    assert.equal('secret' in token, false);
    assert.equal(created.text.split(secret).length - 1, 1);
    // Stored record keeps the secret only under _secret.
    const stored = svc.repo.getToken(token.id);
    assert.equal(stored._secret, secret);
    assert.equal('secret' in stored, false);
    // The new token works with its own scopes only.
    const goals = await call(svc, 'GET', '/v1/leaders/mara/goals', { token: secret });
    assert.equal(goals.status, 403, JSON.stringify(goals.body)); // write-only cannot read
    const crossLeader = await call(svc, 'GET', '/v1/leaders/jin/goals', { token: WRITE });
    assert.equal(crossLeader.status, 403, JSON.stringify(crossLeader.body));
    assert.equal(crossLeader.body.code, 'forbidden');
  } finally {
    await svc.close();
  }
});

test('2 token revocation kills the secret everywhere, including captured logs', async () => {
  const svc = await serveSeeded();
  const logs = [];
  const origError = console.error;
  const origLog = console.log;
  console.error = (...args) => logs.push(args.map(String).join(' '));
  console.log = (...args) => logs.push(args.map(String).join(' '));
  try {
    const created = await call(svc, 'POST', '/v1/tokens', {
      body: { leader: 'mara', label: 'ephemeral', scopes: ['read:mara'] }, token: ADMIN,
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const secret = created.body.secret;
    const tid = created.body.token.id;

    const usable = await call(svc, 'GET', '/v1/leaders/mara/goals', { token: secret });
    assert.equal(usable.status, 200);
    assert.equal(usable.text.includes(secret), false);

    // Wrong scope cannot revoke.
    const refused = await call(svc, 'DELETE', `/v1/tokens/${tid}`, { token: secret });
    assert.equal(refused.status, 403, JSON.stringify(refused.body));

    const missing = await call(svc, 'DELETE', '/v1/tokens/tok-nope', { token: ADMIN });
    assert.equal(missing.status, 404);
    assert.deepEqual(missing.body, { code: 'not_found', message: 'token not found', field: 'id' });

    const deleted = await call(svc, 'DELETE', `/v1/tokens/${tid}`, { token: ADMIN });
    assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
    assert.deepEqual(deleted.body, { id: tid, revoked: true });
    assert.equal(deleted.text.includes(secret), false);

    const refusedAfter = await call(svc, 'GET', '/v1/leaders/mara/goals', { token: secret });
    assert.equal(refusedAfter.status, 401);
    assert.deepEqual(refusedAfter.body, {
      code: 'unauthorized', message: 'missing or revoked token', field: 'Authorization',
    });
    assert.equal(refusedAfter.text.includes(secret), false);

    // Events and every later response stay secret-free.
    const events = await call(svc, 'GET', '/v1/events', { token: ADMIN });
    assert.equal(events.status, 200);
    assert.equal(events.text.includes(secret), false);
    assert.equal(JSON.stringify(svc.repo.listEvents(0)).includes(secret), false);
    // Re-revoking is a clean 200 (Python deleteToken parity), still clean.
    const again = await call(svc, 'DELETE', `/v1/tokens/${tid}`, { token: ADMIN });
    assert.equal(again.status, 200);
    assert.equal(again.text.includes(secret), false);
  } finally {
    console.error = origError;
    console.log = origLog;
    await svc.close();
  }
  assert.equal(logs.join('\n').includes('qs_'), false, `secret leaked to logs: ${logs.join('\n')}`);
});

test('3 session-bound, request and routine tokens stamp and restrict objective creation (fake-mode replay)', async () => {
  // Serve objective lifecycle lands with its own port ticket; the
  // fake-mode createObjective port is the frozen surface that
  // stamps the token session (NOT-1650), so the TestTokens stamp /
  // form-restriction replay runs there.
  const svc = await startService({ mode: 'fake' });
  seedTwoLeaders(svc.repo);
  try {
    const created = await call(svc, 'POST', '/v1/tokens', {
      body: { leader: 'mara', label: 'bound', scopes: ['write:mara'], session: 'claude:s9' },
      token: ADMIN,
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const secret = created.body.secret;
    const obj = await call(svc, 'POST', '/v1/leaders/mara/objectives', {
      body: { form: 'new', title: 'Stamped by bound token' }, token: secret,
    });
    assert.equal(obj.status, 201, JSON.stringify(obj.body));
    assert.equal(obj.body.session, 'claude:s9');
    assert.equal(obj.body.raised_in, 'claude:s9');
    assert.equal(obj.text.includes(secret), false);

    const wrongForm = await call(svc, 'POST', '/v1/leaders/mara/objectives', {
      body: { form: 'new', title: 'Wrong form title' }, token: 'qs-fixture-mara-request',
    });
    assert.equal(wrongForm.status, 403, JSON.stringify(wrongForm.body));
    assert.equal(wrongForm.body.message, 'request tokens may only create form=request');

    const request = await call(svc, 'POST', '/v1/leaders/mara/objectives', {
      body: { form: 'request', title: 'A request' }, token: 'qs-fixture-mara-request',
    });
    assert.equal(request.status, 201, JSON.stringify(request.body));
    assert.equal(request.body.session, 'claude:session-mara-2');

    const wrongRoutine = await call(svc, 'POST', '/v1/leaders/mara/objectives', {
      body: { form: 'request', title: 'Wrong routine' }, token: 'qs-fixture-mara-routine',
    });
    assert.equal(wrongRoutine.status, 403, JSON.stringify(wrongRoutine.body));
    assert.equal(wrongRoutine.body.message, 'routine tokens may only create form=routine');
  } finally {
    await svc.close();
  }
});

test('4 staging normalizes legacy spellings, reports every fix, keeps original bytes and stays invisible', async () => {
  const svc = await serveSeeded();
  try {
    const payload = manifest();
    const created = await call(svc, 'POST', '/v1/imports', {
      body: { leader: 'mara', payload }, token: ADMIN,
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const imp = created.body;
    assert.equal(imp.state, 'draft');
    assert.deepEqual(imp.counts, {
      mara: { goals: 1, quests: 1, objectives: 1 },
      jin: { goals: 1, quests: 1, objectives: 1 },
    });
    assert.equal(imp.extra.original_bytes, pyDumps(payload));
    assert.deepEqual(imp.extra.leaders, ['jin', 'mara']);
    assert.deepEqual(imp.extra.invalid_ids, []);
    assert.deepEqual(imp.extra.history.map((h) => h.event), ['created']);
    assert.equal(imp.extra.history[0].at, '2026-01-15T12:00:00-08:00');

    const report = imp.extra.report;
    const fixes = new Set(report.map((r) => `${r.field}->${r.to}`));
    for (const fix of ['goal->goal_id', 'quest_id->quest', 'waitingOn->waiting_on', 'status->status']) {
      assert.ok(fixes.has(fix), `missing report fix ${fix}: ${JSON.stringify(report)}`);
    }
    const statusFix = report.find((r) => r.field === 'status');
    assert.equal(statusFix.id, 'mara/O50');
    assert.equal(statusFix.from, 'in-progress');
    assert.equal(statusFix.to_value, 'active');
    // Normalized payload carries canonical keys only for those fields.
    const staged = imp.payload.leaders.mara.objectives[0];
    assert.equal(staged.goal_id, 'mara/G5');
    assert.equal(staged.quest, 'mara/G5/Q1');
    assert.equal(staged.waiting_on, 'none');
    assert.equal(staged.status, 'active');
    assert.equal('goal' in staged, false);
    assert.equal('quest_id' in staged, false);

    // Invisible before activation on every read surface.
    for (const [path, token] of [
      ['/v1/leaders/mara/objectives', READ],
      ['/v1/leaders/jin/objectives', JINREAD],
      ['/v1/leaders/mara/goals', READ],
      ['/v1/leaders/mara/board', READ],
    ]) {
      const res = await call(svc, 'GET', path, { token });
      assert.equal(res.status, 200, `${path}: ${JSON.stringify(res.body)}`);
      assert.equal(res.text.includes('mara/O50'), false, path);
      assert.equal(res.text.includes('jin/O50'), false, path);
    }
    assert.equal(svc.repo.getObjective('mara/O50'), null);
    assert.equal(svc.repo.getGoal('mara/G5'), null);
    // The import.created event is recorded with leaders + invalid ids.
    const createdEvent = svc.repo.listEvents(0).at(-1);
    assert.equal(createdEvent.type, 'import.created');
    assert.deepEqual(createdEvent.body.leaders, ['jin', 'mara']);
    assert.deepEqual(createdEvent.body.invalid_ids, []);
  } finally {
    await svc.close();
  }
});

test('5 unsupported action_class is reported, blocks activation atomically, and the camelCase-alias fix promotes as deploy', async () => {
  const svc = await serveSeeded();
  try {
    const payload = actionClassManifest([
      actionClassObj('mara/O51', { action_class: 'internal' }),
      actionClassObj('mara/O52', { action_class: 'legacy-x' }),
    ]);
    const created = await call(svc, 'POST', '/v1/imports', {
      body: { leader: 'mara', payload }, token: ADMIN,
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.deepEqual(created.body.extra.invalid_ids, ['mara/O52']);

    const rev = svc.repo.revision;
    const blocked = await call(svc, 'POST', `/v1/imports/${created.body.id}/activate`, {
      body: {}, token: ADMIN, version: created.body.version,
    });
    assert.equal(blocked.status, 422, JSON.stringify(blocked.body));
    assert.equal(blocked.body.code, 'validation_failed');
    assert.equal(blocked.body.field, 'invalid_ids');
    assert.ok(blocked.body.message.includes('mara/O52'));
    assert.equal(svc.repo.revision, rev);
    assert.equal(svc.repo.getObjective('mara/O51'), null);
    assert.equal(svc.repo.getObjective('mara/O52'), null);

    // Replacement payload via the camelCase alias gets the same check.
    const badAlias = actionClassManifest([
      actionClassObj('mara/O51', { action_class: 'internal' }),
      actionClassObj('mara/O52', { actionClass: 'legacy-x' }),
    ]);
    const updated = await call(svc, 'PUT', `/v1/imports/${created.body.id}`, {
      body: { payload: badAlias }, token: ADMIN, version: created.body.version,
    });
    assert.equal(updated.status, 200, JSON.stringify(updated.body));
    assert.deepEqual(updated.body.extra.invalid_ids, ['mara/O52']);
    assert.ok(updated.body.extra.report.some(
      (r) => r.id === 'mara/O52' && r.field === 'actionClass' && r.to === 'action_class' && r.to_value === 'legacy-x',
    ), JSON.stringify(updated.body.extra.report));

    // Correcting the alias to the documented deploy class promotes.
    const fixed = actionClassManifest([
      actionClassObj('mara/O51', { action_class: 'internal' }),
      actionClassObj('mara/O52', { actionClass: 'deploy' }),
    ]);
    const corrected = await call(svc, 'PUT', `/v1/imports/${created.body.id}`, {
      body: { payload: fixed }, token: ADMIN, version: updated.body.version,
    });
    assert.equal(corrected.status, 200, JSON.stringify(corrected.body));
    assert.deepEqual(corrected.body.extra.invalid_ids, []);

    const activated = await call(svc, 'POST', `/v1/imports/${created.body.id}/activate`, {
      body: {}, token: ADMIN, version: corrected.body.version,
    });
    assert.equal(activated.status, 200, JSON.stringify(activated.body));
    assert.equal(activated.body.state, 'active');
    assert.equal(svc.repo.getObjective('mara/O52').action_class, 'deploy');
    // Reads stay schema-valid (an unsupported class would 503 them).
    const board = await call(svc, 'GET', '/v1/leaders/mara/board', { token: READ });
    assert.equal(board.status, 200, JSON.stringify(board.body));
    const boardObjs = board.body.goals.flatMap((g) => g.objectives ?? []);
    assert.equal(boardObjs.find((o) => o.id === 'mara/O52')?.action_class, 'deploy');
  } finally {
    await svc.close();
  }
});

test('6 action_class absent, null and every documented enum value stage and activate', async () => {
  const svc = await serveSeeded();
  try {
    const enumValues = doc.components.schemas.Objective.properties.action_class.enum.filter((v) => v !== null);
    assert.ok(enumValues.includes('deploy'));
    const objectives = [
      actionClassObj('mara/OC-absent'),
      actionClassObj('mara/OC-null', { action_class: null }),
    ];
    const expected = { 'mara/OC-absent': null, 'mara/OC-null': null };
    enumValues.forEach((value, i) => {
      const oid = `mara/OC${i}`;
      objectives.push(actionClassObj(oid, { action_class: value }));
      expected[oid] = value;
    });
    const created = await call(svc, 'POST', '/v1/imports', {
      body: { leader: 'mara', payload: actionClassManifest(objectives) }, token: ADMIN,
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.deepEqual(created.body.extra.invalid_ids, []);
    const activated = await call(svc, 'POST', `/v1/imports/${created.body.id}/activate`, {
      body: {}, token: ADMIN, version: created.body.version,
    });
    assert.equal(activated.status, 200, JSON.stringify(activated.body));
    for (const [oid, value] of Object.entries(expected)) {
      const stored = svc.repo.getObjective(oid);
      assert.ok(stored, oid);
      assert.equal(stored.action_class, value, oid);
    }
  } finally {
    await svc.close();
  }
});

test('7 partial, duplicate and empty manifests are refused; an invalid row is listed and blocks activation', async () => {
  const svc = await serveSeeded();
  try {
    const partial = manifest();
    partial.counts = { objectives: 99 };
    const partialRes = await call(svc, 'POST', '/v1/imports', {
      body: { leader: 'mara', payload: partial }, token: ADMIN,
    });
    assert.equal(partialRes.status, 422, JSON.stringify(partialRes.body));
    assert.equal(partialRes.body.field, 'counts');

    const dup = manifest();
    dup.leaders.mara.objectives.push({ ...dup.leaders.mara.objectives[0] });
    const dupRes = await call(svc, 'POST', '/v1/imports', {
      body: { leader: 'mara', payload: dup }, token: ADMIN,
    });
    assert.equal(dupRes.status, 409, JSON.stringify(dupRes.body));
    assert.equal(dupRes.body.code, 'payload_conflict');
    assert.equal(dupRes.body.field, 'id');

    const emptyRes = await call(svc, 'POST', '/v1/imports', {
      body: { leader: 'mara', payload: {} }, token: ADMIN,
    });
    assert.equal(emptyRes.status, 422, JSON.stringify(emptyRes.body));
    assert.equal(emptyRes.body.field, 'payload');

    const invalidPayload = manifest();
    invalidPayload.leaders.mara.objectives = [{
      id: 'mara/O99', leader: 'mara', owner: 'leader:mara',
      goal_id: 'mara/G5', quest: 'mara/G5/Q1',
    }]; // no title/label
    const created = await call(svc, 'POST', '/v1/imports', {
      body: { leader: 'mara', payload: invalidPayload }, token: ADMIN,
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.deepEqual(created.body.extra.invalid_ids, ['mara/O99']);
    const rev = svc.repo.revision;
    const blocked = await call(svc, 'POST', `/v1/imports/${created.body.id}/activate`, {
      body: {}, token: ADMIN, version: created.body.version,
    });
    assert.equal(blocked.status, 422, JSON.stringify(blocked.body));
    assert.ok(blocked.body.message.includes('mara/O99'));
    assert.equal(svc.repo.revision, rev);
    assert.equal(svc.repo.getObjective('mara/O99'), null);
    assert.equal(svc.repo.getGoal('mara/G5'), null);
  } finally {
    await svc.close();
  }
});

test('8 abort leaves every read unchanged; state guards refuse update/activate/abort out of order', async () => {
  const svc = await serveSeeded();
  try {
    // Snapshot every read the staged batch could touch, including
    // the seeded active attempt and claim on mara/O1.
    const snapshot = async () => {
      const reads = {};
      for (const [name, method, path, token] of [
        ['maraObjectives', 'GET', '/v1/leaders/mara/objectives', READ],
        ['jinObjectives', 'GET', '/v1/leaders/jin/objectives', JINREAD],
        ['maraGoals', 'GET', '/v1/leaders/mara/goals', READ],
        ['maraBoard', 'GET', '/v1/leaders/mara/board', READ],
        ['maraClaims', 'GET', '/v1/claims', READ],
        ['maraContext', 'GET', '/v1/leaders/mara/objectives/mara/O1/context', READ],
      ]) {
        const res = await call(svc, method, path, { token });
        assert.equal(res.status, 200, `${name}: ${JSON.stringify(res.body)}`);
        // The envelope revision is the global commit counter: the
        // import record + its event legitimately move it. Every
        // record read must otherwise be identical.
        const body = structuredClone(res.body);
        delete body.revision;
        reads[name] = body;
      }
      reads.attempts = svc.repo.listAttempts();
      reads.claims = svc.repo.listClaims();
      reads.objectivesRepo = svc.repo.listObjectives();
      return reads;
    };
    const before = await snapshot();
    assert.deepEqual(before.attempts.map((a) => [a.id, a.state]), [['mara/O1/A1', 'pending']]);
    assert.deepEqual(before.claims.map((c) => c.key), ['fixture-key-1']);

    const created = await call(svc, 'POST', '/v1/imports', {
      body: { leader: 'mara', payload: manifest() }, token: ADMIN,
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));

    // A non-admin cannot abort (wrong scope).
    const refused = await call(svc, 'POST', `/v1/imports/${created.body.id}/abort`, {
      body: {}, token: WRITE, version: created.body.version,
    });
    assert.equal(refused.status, 403, JSON.stringify(refused.body));

    // State cannot be smuggled through updateImport.
    const smuggled = await call(svc, 'PUT', `/v1/imports/${created.body.id}`, {
      body: { state: 'active' }, token: ADMIN, version: created.body.version,
    });
    assert.equal(smuggled.status, 422, JSON.stringify(smuggled.body));
    assert.equal(smuggled.body.field, 'state');

    const aborted = await call(svc, 'POST', `/v1/imports/${created.body.id}/abort`, {
      body: {}, token: ADMIN, version: created.body.version,
    });
    assert.equal(aborted.status, 200, JSON.stringify(aborted.body));
    assert.equal(aborted.body.state, 'aborted');
    assert.deepEqual(aborted.body.extra.history.map((h) => h.event), ['created', 'aborted']);

    // Reads are byte-identical apart from the import record/event.
    const after = await snapshot();
    assert.deepEqual(after, before);
    assert.equal(svc.repo.getObjective('mara/O50'), null);
    assert.equal(svc.repo.getObjective('jin/O50'), null);

    // Aborted cannot activate or be updated; re-abort is idempotent.
    const reAbort = await call(svc, 'POST', `/v1/imports/${created.body.id}/abort`, {
      body: {}, token: ADMIN, version: aborted.body.version,
    });
    assert.equal(reAbort.status, 200, JSON.stringify(reAbort.body));
    assert.equal(reAbort.body.state, 'aborted');
    assert.equal(reAbort.body.version, aborted.body.version);
    const activateAborted = await call(svc, 'POST', `/v1/imports/${created.body.id}/activate`, {
      body: {}, token: ADMIN, version: reAbort.body.version,
    });
    assert.equal(activateAborted.status, 409, JSON.stringify(activateAborted.body));
    assert.equal(activateAborted.body.field, 'state');
    const updateAborted = await call(svc, 'PUT', `/v1/imports/${created.body.id}`, {
      body: { payload: manifest() }, token: ADMIN, version: reAbort.body.version,
    });
    assert.equal(updateAborted.status, 409, JSON.stringify(updateAborted.body));
    assert.equal(updateAborted.body.field, 'state');
  } finally {
    await svc.close();
  }
});

test('9 mixed legacy fixture with active attempts and claims activates atomically, idempotently, with focus diagnostics', async () => {
  const svc = await serveSeeded();
  try {
    const attemptsBefore = svc.repo.listAttempts();
    const claimsBefore = svc.repo.listClaims();
    assert.deepEqual(attemptsBefore.map((a) => a.id), ['mara/O1/A1']);
    assert.deepEqual(claimsBefore.map((c) => c.key), ['fixture-key-1']);

    // Legacy spellings everywhere: name->title, status synonyms,
    // doneTier/parent_id/dependsOn/checkBy aliases, an owner left
    // for staging to fill, keys carried on the objective, and a
    // focus list naming a cross-leader quest that must be diagnosed
    // rather than adopted.
    const payload = {
      leaders: {
        mara: {
          goals: [{ id: 'mara/G9', name: 'Legacy mixed goal', state: 'paused' }],
          quests: [{
            id: 'mara/G9/Q1', name: 'Legacy mixed quest', goal: 'mara/G9',
            status: 'active', doneWhen: 'legacy quest done when',
          }],
          objectives: [{
            id: 'mara/O90', name: 'Legacy mixed objective', goal: 'mara/G9',
            quest_id: 'mara/G9/Q1', waitingOn: 'run', checkBy: '2026-02-01',
            status: 'pending', session: 'claude:s7', keys: ['import-key-1'],
            doneTier: 'file', doneCheck: 'legacy jig record',
            dependsOn: ['mara/O1'], actionClass: 'internal',
          }],
          focus: ['mara/G9/Q1', 'jin/G1/Q1'],
        },
      },
    };
    const created = await call(svc, 'POST', '/v1/imports', {
      body: { leader: 'mara', payload }, token: ADMIN,
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.deepEqual(created.body.extra.invalid_ids, [], JSON.stringify(created.body.extra));
    const report = created.body.extra.report;
    const hasFix = (field, to, toValue) => report.some(
      (r) => r.field === field && r.to === to && (toValue === undefined || r.to_value === toValue),
    );
    assert.ok(hasFix('name', 'title'), JSON.stringify(report));
    assert.ok(hasFix('goal', 'goal_id'));
    assert.ok(hasFix('quest_id', 'quest'));
    assert.ok(hasFix('waitingOn', 'waiting_on'));
    assert.ok(hasFix('checkBy', 'check_by'));
    assert.ok(hasFix('doneTier', 'done_tier'));
    assert.ok(hasFix('dependsOn', 'depends_on'));
    assert.ok(hasFix('actionClass', 'action_class', 'internal'));
    assert.ok(hasFix('status', 'status', 'active')); // pending -> active
    assert.ok(hasFix('state', 'state', 'inactive')); // goal paused -> inactive
    assert.ok(hasFix('owner', 'owner', 'leader:mara')); // filled by staging

    const activated = await call(svc, 'POST', `/v1/imports/${created.body.id}/activate`, {
      body: {}, token: ADMIN, version: created.body.version,
    });
    assert.equal(activated.status, 200, JSON.stringify(activated.body));
    assert.equal(activated.body.state, 'active');
    assert.deepEqual(activated.body.extra.history.map((h) => h.event), ['created', 'activated']);
    assert.equal(activated.body.extra.original_bytes, pyDumps(payload));

    // The whole batch is exposed at once...
    const goal = svc.repo.getGoal('mara/G9');
    assert.equal(goal.title, 'Legacy mixed goal');
    assert.equal(goal.state, 'inactive');
    const quest = svc.repo.getQuest('mara/G9/Q1');
    assert.equal(quest.goal_id, 'mara/G9');
    assert.equal(quest.done_when, 'legacy quest done when');
    const obj = svc.repo.getObjective('mara/O90');
    assert.equal(obj.title, 'Legacy mixed objective');
    assert.equal(obj.goal_id, 'mara/G9');
    assert.equal(obj.quest, 'mara/G9/Q1');
    assert.equal(obj.waiting_on, 'run');
    assert.equal(obj.check_by, '2026-02-01');
    assert.equal(obj.status, 'active');
    assert.equal(obj.session, 'claude:s7');
    assert.equal(obj.raised_in, 'claude:s7');
    assert.equal(obj.form, 'import');
    assert.equal(obj.owner, 'leader:mara');
    assert.deepEqual(obj.keys, ['import-key-1']);
    assert.deepEqual(obj.depends_on, ['mara/O1']);
    assert.equal(obj.action_class, 'internal');
    assert.equal(obj.version, 1);

    // ...through the same reads a leader uses, while the seeded
    // active attempt and claim on mara/O1 are untouched.
    const list = await call(svc, 'GET', '/v1/leaders/mara/objectives?quest=mara/G9/Q1', { token: READ });
    assert.equal(list.status, 200, JSON.stringify(list.body));
    assert.deepEqual(list.body.items.map((o) => o.id), ['mara/O90']);
    const context = await call(svc, 'GET', '/v1/leaders/mara/objectives/mara/O1/context', { token: READ });
    assert.equal(context.status, 200, JSON.stringify(context.body));
    assert.deepEqual(context.body.attempts.map((a) => a.id), ['mara/O1/A1']);
    assert.deepEqual(context.body.claims.map((c) => c.key), ['fixture-key-1']);
    assert.deepEqual(svc.repo.listAttempts(), attemptsBefore);
    assert.deepEqual(svc.repo.listClaims(), claimsBefore);

    // Focus adopted only the leader's own quest; the cross-leader
    // entry is a diagnostic, not a silent adoption.
    assert.deepEqual(svc.repo.getFocus('mara').focus, ['mara/G9/Q1']);
    const focusHistory = svc.repo.getSetting('focus_history', 'mara');
    assert.deepEqual(focusHistory.diagnostics, [
      { quest: 'jin/G1/Q1', code: 'invalid_quest', message: 'not a quest of this leader' },
    ]);

    // Safe retry: fresh version, same state, rows not re-applied.
    const again = await call(svc, 'POST', `/v1/imports/${created.body.id}/activate`, {
      body: {}, token: ADMIN, version: activated.body.version,
    });
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(again.body.state, 'active');
    assert.equal(svc.repo.getObjective('mara/O90').version, 1);

    // An active import cannot be aborted.
    const abortActive = await call(svc, 'POST', `/v1/imports/${created.body.id}/abort`, {
      body: {}, token: ADMIN, version: again.body.version,
    });
    assert.equal(abortActive.status, 409, JSON.stringify(abortActive.body));
    assert.equal(abortActive.body.field, 'state');
  } finally {
    await svc.close();
  }
});

test('10 a __proto__ leader key survives staging, counts and activation (repair)', async () => {
  const svc = await serveSeeded();
  try {
    // JSON.parse (not an object literal) so `__proto__` is an own
    // key, exactly as a wire manifest carries it; Python dicts
    // preserve the key, an assignment on a plain JS object would
    // silently retarget its prototype and drop the whole section.
    const payload = JSON.parse('{"leaders":{"__proto__":{'
      + '"goals":[{"id":"__proto__/G1","title":"Proto goal","state":"active"}],'
      + '"quests":[{"id":"__proto__/G1/Q1","goal_id":"__proto__/G1","title":"Proto quest","state":"active"}],'
      + '"objectives":[{"id":"__proto__/O1","leader":"__proto__","title":"Proto objective",'
      + '"owner":"leader:__proto__","goal_id":"__proto__/G1","quest":"__proto__/G1/Q1"}]}}}');
    const created = await call(svc, 'POST', '/v1/imports', {
      body: { leader: 'mara', payload }, token: ADMIN,
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.ok(Object.hasOwn(created.body.counts, '__proto__'), JSON.stringify(created.body.counts));
    assert.deepEqual(created.body.counts['__proto__'], { goals: 1, quests: 1, objectives: 1 });
    assert.deepEqual(created.body.extra.leaders, ['__proto__']);
    assert.ok(Object.hasOwn(created.body.payload.leaders, '__proto__'));
    assert.equal(created.body.payload.leaders['__proto__'].objectives[0].id, '__proto__/O1');
    // No prototype pollution leaked out of staging.
    assert.equal({}.objectives, undefined);
    assert.equal(Object.getPrototypeOf(created.body.payload.leaders), Object.prototype);

    const activated = await call(svc, 'POST', `/v1/imports/${created.body.id}/activate`, {
      body: {}, token: ADMIN, version: created.body.version,
    });
    assert.equal(activated.status, 200, JSON.stringify(activated.body));
    assert.equal(svc.repo.getGoal('__proto__/G1')?.leader, '__proto__');
    assert.equal(svc.repo.getQuest('__proto__/G1/Q1')?.leader, '__proto__');
    const obj = svc.repo.getObjective('__proto__/O1');
    assert.ok(obj, 'staged __proto__ objective was not activated');
    assert.equal(obj.leader, '__proto__');
    assert.equal(obj.title, 'Proto objective');
  } finally {
    await svc.close();
  }
});

test('11 original_bytes matches Python json.dumps number formatting (repair)', async () => {
  // Python float repr: exponent form below 1e-4 (decpt <= -4) with a
  // signed, at-least-two-digit exponent; JS JSON.stringify switches
  // at different thresholds (1e-6 -> "0.000001", 1e-7 -> "1e-7").
  // Integers below 1e16 keep Python int formatting (JS has no
  // int/float split, and integer manifest fields are ints in the
  // Python oracle); at/above 1e16 the Python float exponent form
  // wins, as no manifest int reaches that magnitude.
  const cases = [
    [1e-6, '1e-06'], [1e-5, '1e-05'], [2.5e-10, '2.5e-10'], [-1e-6, '-1e-06'],
    [0.0001, '0.0001'], [0.000123, '0.000123'], [0.0000123, '1.23e-05'],
    [1.5, '1.5'], [123.456, '123.456'], [0.1, '0.1'], [1 / 3, '0.3333333333333333'],
    [1234567890123456.8, '1234567890123456.8'],
    [5e-324, '5e-324'], [1.7976931348623157e308, '1.7976931348623157e+308'],
    [1e16, '1e+16'], [1e20, '1e+20'],
    [3, '3'], [100, '100'], [0, '0'],
  ];
  for (const [value, expected] of cases) {
    assert.equal(pythonJsonDumpsSorted({ v: value }), `{"v": ${expected}}`, `pythonJsonDumpsSorted(${value})`);
  }

  // End to end: an accepted legacy numeric field is recorded in
  // original_bytes exactly as Python json.dumps(payload,
  // sort_keys=True) recorded it.
  const svc = await serveSeeded();
  try {
    const payload = actionClassManifest([
      actionClassObj('mara/O60', { legacy_score: 1e-6, seq: 3, ratio: 1.5 }),
    ]);
    const created = await call(svc, 'POST', '/v1/imports', {
      body: { leader: 'mara', payload }, token: ADMIN,
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const originalBytes = created.body.extra.original_bytes;
    assert.ok(originalBytes.includes('"legacy_score": 1e-06'), originalBytes);
    assert.ok(originalBytes.includes('"ratio": 1.5'), originalBytes);
    assert.ok(originalBytes.includes('"seq": 3'), originalBytes);
    assert.equal(originalBytes.includes('0.000001'), false, originalBytes);
  } finally {
    await svc.close();
  }
});

test('12 integral-valued JSON floats keep Python type in original_bytes end to end (repair)', async () => {
  // Python json.loads keeps 1.0 / -0.0 / 1e2 as floats and
  // json.dumps(sort_keys=True) records 1.0 / -0.0 / 100.0, while a
  // plain JS JSON.parse collapses all three to the integer-valued
  // numbers 1 / -0 / 100. The literals must survive the HTTP parser
  // (sent here as raw wire text, exactly as a legacy manifest file
  // carries them) so the staged original_bytes store value is the
  // Python one, on create and on update.
  const rawPayload = (oid, score) => '{"leaders":{"mara":{'
    + '"goals":[{"id":"mara/G5","title":"Imported goal","state":"active"}],'
    + '"quests":[{"id":"mara/G5/Q1","goal_id":"mara/G5","title":"Imported quest","state":"active"}],'
    + `"objectives":[{"id":"${oid}","leader":"mara","title":"Title for ${oid}",`
    + '"owner":"leader:mara","goal_id":"mara/G5","quest":"mara/G5/Q1","session":"claude:s1",'
    + `"legacy_score":${score},"neg_zero":-0.0,"exp_score":1e2,"seq":3}]}}}`;
  const svc = await serveSeeded();
  try {
    const created = await call(svc, 'POST', '/v1/imports', {
      body: `{"leader":"mara","payload":${rawPayload('mara/O61', '1.0')}}`, token: ADMIN,
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    let originalBytes = created.body.extra.original_bytes;
    assert.ok(originalBytes.includes('"legacy_score": 1.0'), originalBytes);
    assert.ok(originalBytes.includes('"neg_zero": -0.0'), originalBytes);
    assert.ok(originalBytes.includes('"exp_score": 100.0'), originalBytes);
    assert.ok(originalBytes.includes('"seq": 3'), originalBytes);
    assert.equal(originalBytes.includes('"legacy_score": 1,'), false, originalBytes);
    assert.equal(originalBytes.includes('"neg_zero": 0,'), false, originalBytes);
    assert.equal(originalBytes.includes('"exp_score": 100,'), false, originalBytes);

    const updated = await call(svc, 'PUT', `/v1/imports/${created.body.id}`, {
      body: `{"payload":${rawPayload('mara/O62', '2.0')}}`,
      token: ADMIN, version: created.body.version,
    });
    assert.equal(updated.status, 200, JSON.stringify(updated.body));
    originalBytes = updated.body.extra.original_bytes;
    assert.ok(originalBytes.includes('"legacy_score": 2.0'), originalBytes);
    assert.ok(originalBytes.includes('"neg_zero": -0.0'), originalBytes);
    assert.ok(originalBytes.includes('"exp_score": 100.0'), originalBytes);
    assert.ok(originalBytes.includes('"seq": 3'), originalBytes);
  } finally {
    await svc.close();
  }
});

test('13 integral floats and big ints survive typed-object harness bodies and the CLI client (repair round 4)', async () => {
  // Test 12 covers raw wire text. The other JS-native clients must
  // not re-collapse the types on the way out: a harness caller
  // holding a parsePythonJson-typed payload object, and the quest
  // CLI client forwarding --set payload=<raw manifest>. Python's
  // json.loads also keeps arbitrary-precision ints exact
  // (9007199254740993), which a JS Number cannot represent.
  const rawPayload = (oid, score) => '{"leaders":{"mara":{'
    + '"goals":[{"id":"mara/G5","title":"Imported goal","state":"active"}],'
    + '"quests":[{"id":"mara/G5/Q1","goal_id":"mara/G5","title":"Imported quest","state":"active"}],'
    + `"objectives":[{"id":"${oid}","leader":"mara","title":"Title for ${oid}",`
    + '"owner":"leader:mara","goal_id":"mara/G5","quest":"mara/G5/Q1","session":"claude:s1",'
    + `"entries":[],"legacy_score":${score},"neg_zero":-0.0,"exp_score":1e2,"seq":3,"big_seq":9007199254740993}]}}}`;
  const assertOriginalBytes = (originalBytes, score) => {
    assert.ok(originalBytes.includes('"entries": []'), originalBytes);
    assert.ok(originalBytes.includes(`"legacy_score": ${score}`), originalBytes);
    assert.ok(originalBytes.includes('"neg_zero": -0.0'), originalBytes);
    assert.ok(originalBytes.includes('"exp_score": 100.0'), originalBytes);
    assert.ok(originalBytes.includes('"seq": 3'), originalBytes);
    assert.ok(originalBytes.includes('"big_seq": 9007199254740993'), originalBytes);
  };
  const svc = await serveSeeded();
  try {
    const created = await call(svc, 'POST', '/v1/imports', {
      body: { leader: 'mara', payload: parsePythonJson(rawPayload('mara/O63', '1.0')) },
      token: ADMIN,
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assertOriginalBytes(created.body.extra.original_bytes, '1.0');

    const updated = await call(svc, 'PUT', `/v1/imports/${created.body.id}`, {
      body: { payload: parsePythonJson(rawPayload('mara/O64', '2.0')) },
      token: ADMIN, version: created.body.version,
    });
    assert.equal(updated.status, 200, JSON.stringify(updated.body));
    assertOriginalBytes(updated.body.extra.original_bytes, '2.0');

    const cli = await runCli('bin/quest.mjs', [
      '--base-url', svc.baseUrl, '--token', ADMIN, 'imports', 'create',
      '--set', 'leader=mara', '--set', `payload=${rawPayload('mara/O65', '3.0')}`,
      '--idempotency-key', 'cli-float-13',
    ]);
    assert.equal(cli.status, 0, cli.stderr);
    const cliBody = JSON.parse(cli.stdout);
    assertOriginalBytes(cliBody.extra.original_bytes, '3.0');
  } finally {
    await svc.close();
  }
});

test('14 staged payload and activated extra keep big ints and integral floats exact (repair round 5)', async () => {
  // Test 13 pinned original_bytes only; the staged normalized
  // payload itself (and the objective extra activation writes from
  // it) must keep the wire numbers too: 9007199254740993 must not
  // round to 9007199254740992, and 1.0 / -0.0 must stay Python
  // floats, on create and on update.
  const rawPayload = (oid, bigSeq) => '{"leaders":{"mara":{'
    + '"goals":[{"id":"mara/G5","title":"Imported goal","state":"active"}],'
    + '"quests":[{"id":"mara/G5/Q1","goal_id":"mara/G5","title":"Imported quest","state":"active"}],'
    + `"objectives":[{"id":"${oid}","leader":"mara","title":"Title for ${oid}",`
    + '"owner":"leader:mara","goal_id":"mara/G5","quest":"mara/G5/Q1","session":"claude:s1",'
    + `"legacy_score":1.0,"neg_zero":-0.0,"big_seq":${bigSeq}}]}}}`;
  const svc = await serveSeeded();
  try {
    const created = await call(svc, 'POST', '/v1/imports', {
      body: `{"leader":"mara","payload":${rawPayload('mara/O66', '9007199254740993')}}`, token: ADMIN,
    });
    assert.equal(created.status, 201, JSON.stringify(created.body ?? created.text));
    const staged = svc.repo.getImport(created.body.id).payload.leaders.mara.objectives[0];
    assert.equal(staged.big_seq, 9007199254740993n);
    const stagedDumps = pythonJsonDumpsSorted(staged);
    assert.ok(stagedDumps.includes('"big_seq": 9007199254740993'), stagedDumps);
    assert.ok(stagedDumps.includes('"legacy_score": 1.0'), stagedDumps);
    assert.ok(stagedDumps.includes('"neg_zero": -0.0'), stagedDumps);
    // The wire response carries the exact digits too, never the
    // rounded double.
    assert.ok(created.text.includes('9007199254740993'), created.text);
    assert.equal(created.text.includes('9007199254740992'), false, created.text);

    const updated = await call(svc, 'PUT', `/v1/imports/${created.body.id}`, {
      body: `{"payload":${rawPayload('mara/O67', '9007199254740995')}}`,
      token: ADMIN, version: created.body.version,
    });
    assert.equal(updated.status, 200, JSON.stringify(updated.body ?? updated.text));
    const restaged = svc.repo.getImport(created.body.id).payload.leaders.mara.objectives[0];
    assert.equal(restaged.big_seq, 9007199254740995n);

    const activated = await call(svc, 'POST', `/v1/imports/${created.body.id}/activate`, {
      body: {}, token: ADMIN, version: updated.body.version,
    });
    assert.equal(activated.status, 200, JSON.stringify(activated.body ?? activated.text));
    const obj = svc.repo.getObjective('mara/O67');
    assert.ok(obj, 'activated objective missing');
    assert.equal(obj.extra.big_seq, 9007199254740995n);
    const extraDumps = pythonJsonDumpsSorted(obj.extra);
    assert.ok(extraDumps.includes('"big_seq": 9007199254740995'), extraDumps);
    assert.ok(extraDumps.includes('"legacy_score": 1.0'), extraDumps);
    assert.ok(extraDumps.includes('"neg_zero": -0.0'), extraDumps);
    const read = await call(svc, 'GET', '/v1/leaders/mara/objectives/mara/O67', { token: READ });
    assert.equal(read.status, 200, JSON.stringify(read.body ?? read.text));
    assert.ok(read.text.includes('9007199254740995'), read.text);
    assert.equal(read.text.includes('9007199254740996'), false, read.text);
  } finally {
    await svc.close();
  }
});

test('15 idempotency distinguishes 1 from 1.0 and 0 from -0.0 under one key (repair round 5)', async () => {
  // Python hashes the typed payload: json.loads keeps 1 and 1.0
  // (and 0 and -0.0) distinct, so reusing an Idempotency-Key with
  // a float-typed twin of the first body is a 409 payload_conflict,
  // never a cached replay of the first response.
  const rawPayload = (oid, score) => '{"leaders":{"mara":{'
    + '"goals":[{"id":"mara/G5","title":"Imported goal","state":"active"}],'
    + '"quests":[{"id":"mara/G5/Q1","goal_id":"mara/G5","title":"Imported quest","state":"active"}],'
    + `"objectives":[{"id":"${oid}","leader":"mara","title":"Title for ${oid}",`
    + '"owner":"leader:mara","goal_id":"mara/G5","quest":"mara/G5/Q1","session":"claude:s1",'
    + `"legacy_score":${score}}]}}}`;
  const svc = await serveSeeded();
  try {
    const importsBefore = svc.repo.listImports().length;
    const mk = (key, oid, score) => svc.request('POST', '/v1/imports', {
      body: `{"leader":"mara","payload":${rawPayload(oid, score)}}`,
      token: ADMIN,
      headers: { 'Idempotency-Key': key },
    });
    const first = await mk('idem-types-15a', 'mara/O70', '1');
    assert.equal(first.status, 201, JSON.stringify(first.body ?? first.text));
    // Exact replay still returns the cached response.
    const replay = await mk('idem-types-15a', 'mara/O70', '1');
    assert.equal(replay.status, 201, JSON.stringify(replay.body ?? replay.text));
    assert.equal(replay.body.id, first.body.id);
    // 1 -> 1.0 under the same key conflicts instead of replaying.
    const floatTwin = await mk('idem-types-15a', 'mara/O70', '1.0');
    assert.equal(floatTwin.status, 409, JSON.stringify(floatTwin.body ?? floatTwin.text));
    assert.equal(floatTwin.body.code, 'payload_conflict');
    assert.equal(floatTwin.body.field, 'Idempotency-Key');

    const zero = await mk('idem-types-15b', 'mara/O71', '0');
    assert.equal(zero.status, 201, JSON.stringify(zero.body ?? zero.text));
    const negZero = await mk('idem-types-15b', 'mara/O71', '-0.0');
    assert.equal(negZero.status, 409, JSON.stringify(negZero.body ?? negZero.text));
    assert.equal(negZero.body.code, 'payload_conflict');

    // Only the two genuine first requests staged an import.
    assert.equal(svc.repo.listImports().length, importsBefore + 2);
  } finally {
    await svc.close();
  }
});

test('16 big int in a known integer field (goal priority) activates and reads back exact, on memory and SQLite (repair round 4)', async () => {
  // Test 14 pinned unknown fields (objective extra). A big int in a
  // schema-typed integer field is the same Python int on the wire:
  // staging and activation must keep it exact, and every later read
  // (goals list, board snapshot) must serve it instead of failing
  // response validation (503) or rounding through a JS number.
  const rawPayload = (oid) => '{"leaders":{"mara":{'
    + '"goals":[{"id":"mara/G5","title":"Imported goal","state":"active","priority":9007199254740993}],'
    + '"quests":[{"id":"mara/G5/Q1","leader":"mara","goal_id":"mara/G5","title":"Imported quest","state":"active","weight":9007199254740997}],'
    + `"objectives":[{"id":"${oid}","leader":"mara","title":"Title for ${oid}",`
    + '"owner":"leader:mara","goal_id":"mara/G5","quest":"mara/G5/Q1","session":"claude:s1",'
    + '"big_seq":9007199254740993,"legacy_score":1.0}]}}}';
  const stageActivateCheck = async (svc, oid) => {
    const created = await call(svc, 'POST', '/v1/imports', {
      body: `{"leader":"mara","payload":${rawPayload(oid)}}`, token: ADMIN,
    });
    assert.equal(created.status, 201, JSON.stringify(created.body ?? created.text));
    const stagedGoal = svc.repo.getImport(created.body.id).payload.leaders.mara.goals[0];
    assert.equal(stagedGoal.priority, 9007199254740993n);
    const activated = await call(svc, 'POST', `/v1/imports/${created.body.id}/activate`, {
      body: {}, token: ADMIN, version: created.body.version,
    });
    assert.equal(activated.status, 200, JSON.stringify(activated.body ?? activated.text));
    assert.equal(svc.repo.getGoal('mara/G5').priority, 9007199254740993n);
    assert.equal(svc.repo.getQuest('mara/G5/Q1').extra.weight, 9007199254740997n);
    assert.equal(svc.repo.getObjective(oid).extra.big_seq, 9007199254740993n);
    // Reads validate against the schema: the big-int priority must
    // read back as an exact integer everywhere (never 503, never
    // the rounded double ...992/...996).
    const goals = await call(svc, 'GET', '/v1/leaders/mara/goals', { token: READ });
    assert.equal(goals.status, 200, JSON.stringify(goals.body ?? goals.text));
    assert.ok(goals.text.includes('"priority":9007199254740993'), goals.text);
    assert.equal(goals.text.includes('9007199254740992'), false, goals.text);
    const board = await call(svc, 'GET', '/v1/leaders/mara/board', { token: READ });
    assert.equal(board.status, 200, JSON.stringify(board.body ?? board.text));
    assert.ok(board.text.includes('"priority":9007199254740993'), board.text);
    const obj = await call(svc, 'GET', `/v1/leaders/mara/objectives/${oid}`, { token: READ });
    assert.equal(obj.status, 200, JSON.stringify(obj.body ?? obj.text));
    assert.ok(obj.text.includes('9007199254740993'), obj.text);
    assert.ok(obj.text.includes('"legacy_score":1.0'), obj.text);
  };

  const memorySvc = await serveSeeded();
  try {
    await stageActivateCheck(memorySvc, 'mara/O90');
  } finally {
    await memorySvc.close();
  }

  const dir = mkdtempSync(join(tmpdir(), 'quest-import-sqlite-'));
  const dbPath = join(dir, 'imports.db');
  try {
    const repo = new SqliteRepository(dbPath);
    const sqliteSvc = await startService({ mode: 'serve', repo });
    try {
      seedTwoLeaders(sqliteSvc.repo);
      await stageActivateCheck(sqliteSvc, 'mara/O91');
    } finally {
      await sqliteSvc.close();
      repo.close();
    }
    // Restart on the same database: the exact ints and the float
    // type survive the store round-trip.
    const reopened = new SqliteRepository(dbPath);
    try {
      assert.equal(reopened.getGoal('mara/G5').priority, 9007199254740993n);
      assert.equal(reopened.getObjective('mara/O91').extra.big_seq, 9007199254740993n);
      const dumps = pythonJsonDumpsSorted(reopened.getObjective('mara/O91').extra);
      assert.ok(dumps.includes('"legacy_score": 1.0'), dumps);
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('17 CLI stdout and fake-mode imports keep big ints and integral floats exact (repair round 4)', async () => {
  // The CLI prints the response it parsed; parsing that text with a
  // plain JSON.parse would round big ints and collapse 1.0 before
  // printing, even when the wire response was exact. Fake-mode
  // import storage must stage from the same typed wire payload as
  // serve mode (Python fake handlers see json.loads values too).
  const rawPayload = (oid, score) => '{"leaders":{"mara":{'
    + '"goals":[{"id":"mara/G5","title":"Imported goal","state":"active"}],'
    + '"quests":[{"id":"mara/G5/Q1","leader":"mara","goal_id":"mara/G5","title":"Imported quest","state":"active"}],'
    + `"objectives":[{"id":"${oid}","leader":"mara","title":"Title for ${oid}",`
    + '"owner":"leader:mara","goal_id":"mara/G5","quest":"mara/G5/Q1","session":"claude:s1",'
    + `"legacy_score":${score},"big_seq":9007199254740993}]}}}`;;
  const svc = await serveSeeded();
  try {
    const cli = await runCli('bin/quest.mjs', [
      '--base-url', svc.baseUrl, '--token', ADMIN, 'imports', 'create',
      '--set', 'leader=mara', '--set', `payload=${rawPayload('mara/O92', '1.0')}`,
      '--idempotency-key', 'cli-types-17',
    ]);
    assert.equal(cli.status, 0, cli.stderr);
    // The NOT-1659 CLI prints Python json.dumps spacing (', ', ': '),
    // as cli.py does; the exactness assertions are on the digits.
    assert.ok(cli.stdout.includes('"big_seq": 9007199254740993'), cli.stdout);
    assert.equal(cli.stdout.includes('9007199254740992'), false, cli.stdout);
    assert.ok(cli.stdout.includes('"legacy_score": 1.0'), cli.stdout);
  } finally {
    await svc.close();
  }

  const fake = await startService({ mode: 'fake' });
  seedTwoLeaders(fake.repo);
  try {
    const created = await call(fake, 'POST', '/v1/imports', {
      body: `{"leader":"mara","payload":${rawPayload('mara/O93', '2.0')}}`, token: ADMIN,
    });
    assert.equal(created.status, 201, JSON.stringify(created.body ?? created.text));
    assert.ok(created.text.includes('9007199254740993'), created.text);
    assert.equal(created.text.includes('9007199254740992'), false, created.text);
    const stored = fake.repo.getImport(created.body.id);
    assert.equal(stored.payload.leaders.mara.objectives[0].big_seq, 9007199254740993n);
    const dumps = pythonJsonDumpsSorted(stored.payload.leaders.mara.objectives[0]);
    assert.ok(dumps.includes('"legacy_score": 2.0'), dumps);
  } finally {
    await fake.close();
  }
});

test('18 idempotency hash is Python canonical json.dumps hash; Python-written records replay (repair round 5)', async () => {
  // Python hashes json.dumps(body, sort_keys=True) of the
  // json.loads payload. The Node hash must be that same canonical
  // form — not an invented tagged encoding — so a record written
  // by the Python store replays here (exact body), a float twin
  // (1 -> 1.0) under the same key conflicts, and the stored hash
  // matches an independently computed Python dumps hash.
  const rawPayload = (oid, score) => '{"leaders":{"mara":{'
    + '"goals":[{"id":"mara/G5","title":"Imported goal","state":"active"}],'
    + '"quests":[{"id":"mara/G5/Q1","goal_id":"mara/G5","title":"Imported quest","state":"active"}],'
    + `"objectives":[{"id":"${oid}","leader":"mara","title":"Title for ${oid}",`
    + '"owner":"leader:mara","goal_id":"mara/G5","quest":"mara/G5/Q1","session":"claude:s1",'
    + `"legacy_score":${score}}]}}}`;
  const pyHash = (rawBody) => createHash('sha256')
    .update(pyDumps(JSON.parse(rawBody))).digest('hex');
  const svc = await serveSeeded();
  try {
    const adminId = svc.repo.listTokens().find((t) => t._secret === ADMIN).id;
    const raw1 = `{"leader":"mara","payload":${rawPayload('mara/O94', '1')}}`;
    const first = await svc.request('POST', '/v1/imports', {
      body: raw1, token: ADMIN, headers: { 'Idempotency-Key': 'idem-pyhash-18' },
    });
    assert.equal(first.status, 201, first.text);
    const stored = svc.repo.getIdempotency(`${adminId}|POST|/v1/imports|idem-pyhash-18`);
    assert.ok(stored, 'idempotency record missing');
    assert.equal(stored.hash, pyHash(raw1));

    // A Python-written record (canonical hash + cached response)
    // replays verbatim here instead of conflicting or re-staging.
    const raw2 = `{"leader":"mara","payload":${rawPayload('mara/O95', '1')}}`;
    const importsBefore = svc.repo.listImports().length;
    svc.repo.putIdempotency(`${adminId}|POST|/v1/imports|idem-pyhash-18b`, {
      hash: pyHash(raw2), status: 201,
      body: {
        id: 'imp-py-seeded', leader: 'mara', state: 'draft',
        payload: {}, counts: {}, version: 1, extra: {},
      },
    });
    const replay = await svc.request('POST', '/v1/imports', {
      body: raw2, token: ADMIN, headers: { 'Idempotency-Key': 'idem-pyhash-18b' },
    });
    assert.equal(replay.status, 201, replay.text);
    assert.equal(replay.body.id, 'imp-py-seeded');
    assert.equal(svc.repo.listImports().length, importsBefore);
    // The float twin of the Python-written body still conflicts.
    const twin = await svc.request('POST', '/v1/imports', {
      body: `{"leader":"mara","payload":${rawPayload('mara/O95', '1.0')}}`,
      token: ADMIN, headers: { 'Idempotency-Key': 'idem-pyhash-18b' },
    });
    assert.equal(twin.status, 409, twin.text);
    assert.equal(twin.body.code, 'payload_conflict');
  } finally {
    await svc.close();
  }
});

test('19 fake-state and fixture seeding keep staged-import big ints and integral floats exact (repair round 5)', async () => {
  // Python's fake load_state sees json.loads values, so an import
  // seeded through /__fake/state (or the harness fixture loader)
  // keeps arbitrary-precision ints exact and integral floats
  // float-typed in its stored payload — a plain JSON.parse on
  // either ingress would round 9007199254740993 to ...992.
  const impRaw = '{"id":"imp-77","leader":"mara","state":"draft","version":1,'
    + '"payload":{"leaders":{"mara":{"objectives":['
    + '{"id":"mara/O96","big_seq":9007199254740993,"legacy_score":1.0}]}}},'
    + '"counts":{},"extra":{}}';

  const dir = mkdtempSync(join(tmpdir(), 'quest-import-seed-'));
  try {
    const fixturePath = join(dir, 'state.json');
    writeFileSync(fixturePath, `{"imports":[${impRaw}]}`);
    const repo = new MemoryRepository();
    loadFixtureFile(repo, fixturePath);
    const seeded = repo.getImport('imp-77').payload.leaders.mara.objectives[0];
    assert.equal(seeded.big_seq, 9007199254740993n);
    assert.ok(pythonJsonDumpsSorted(seeded).includes('"legacy_score": 1.0'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const fake = await startService({ mode: 'fake' });
  seedTwoLeaders(fake.repo);
  try {
    const fixture = parsePythonJson(readFileSync(TWO_LEADERS_PATH, 'utf8'));
    const loaded = await fake.request('PUT', '/__fake/state', {
      body: `{"tokens":${pythonJsonDumpsSorted(fixture.tokens)},"imports":[${impRaw}]}`,
    });
    assert.equal(loaded.status, 200, loaded.text);
    const stored = fake.repo.getImport('imp-77').payload.leaders.mara.objectives[0];
    assert.equal(stored.big_seq, 9007199254740993n);
    const read = await call(fake, 'GET', '/v1/imports/imp-77', { token: ADMIN });
    assert.equal(read.status, 200, read.text);
    assert.ok(read.text.includes('9007199254740993'), read.text);
    assert.equal(read.text.includes('9007199254740992'), false, read.text);
    assert.ok(read.text.includes('"legacy_score":1.0'), read.text);
  } finally {
    await fake.close();
  }
});

test('20 imported big-int goal priority keeps its work ordering (repair round 6)', async () => {
  // Staging/activation keep 9007199254740993 exact as a BigInt, and
  // Python's isinstance(prio, int) sort key treats it as that
  // integer: against a 10000-priority goal it must rank last, not
  // collapse to the 9999 invalid-priority fallback (which would
  // incorrectly rank the big-priority objective first).
  const svc = await serveSeeded();
  try {
    const rawPayload = '{"leaders":{"mara":{'
      + '"goals":[{"id":"mara/GA","title":"Big priority goal","state":"active","priority":9007199254740993},'
      + '{"id":"mara/GZ","title":"Ten thousand goal","state":"active","priority":10000}],'
      + '"quests":[{"id":"mara/GA/QA","leader":"mara","goal_id":"mara/GA","title":"Big quest","state":"active"},'
      + '{"id":"mara/GZ/QZ","leader":"mara","goal_id":"mara/GZ","title":"Ten thousand quest","state":"active"}],'
      + '"objectives":['
      + '{"id":"mara/OA","leader":"mara","title":"Big priority objective","owner":"leader:mara","goal_id":"mara/GA","quest":"mara/GA/QA","session":"claude:s1"},'
      + '{"id":"mara/OZ","leader":"mara","title":"Ten thousand objective","owner":"leader:mara","goal_id":"mara/GZ","quest":"mara/GZ/QZ","session":"claude:s1"}'
      + ']}}}';
    const created = await call(svc, 'POST', '/v1/imports', {
      body: `{"leader":"mara","payload":${rawPayload}}`, token: ADMIN,
    });
    assert.equal(created.status, 201, JSON.stringify(created.body ?? created.text));
    const staged = svc.repo.getImport(created.body.id).payload.leaders.mara;
    assert.equal(staged.goals[0].priority, 9007199254740993n);
    assert.equal(staged.goals[1].priority, 10000);
    const activated = await call(svc, 'POST', `/v1/imports/${created.body.id}/activate`, {
      body: {}, token: ADMIN, version: created.body.version,
    });
    assert.equal(activated.status, 200, JSON.stringify(activated.body ?? activated.text));
    assert.equal(svc.repo.getGoal('mara/GA').priority, 9007199254740993n);
    assert.equal(svc.repo.getGoal('mara/GZ').priority, 10000);
    // The admin token's sessionless caller sees objectives from any
    // session; the mara read token carries no session and would see
    // none of the imported rows.
    const work = await call(svc, 'GET', '/v1/leaders/mara/work', { token: ADMIN });
    assert.equal(work.status, 200, work.text);
    const relative = work.body.candidates
      .map((cand) => cand.objective_id)
      .filter((oid) => oid === 'mara/OA' || oid === 'mara/OZ');
    assert.deepEqual(relative, ['mara/OZ', 'mara/OA'], relative.join(','));
  } finally {
    await svc.close();
  }
});

test('21 big-int goal priority passes board-snapshot validation (repair round 7)', () => {
  // The same imported BigInt priority that sortKeyOf ranks (test 20)
  // reaches the board snapshot validator in-memory (getBoard carries
  // it as BigInt, work.mjs:1090). Python isinstance(prio, int) accepts
  // it, so validation must accept it and preserve it exactly instead
  // of throwing "priority must be an integer".
  const goal = (priority) => ({
    id: 'mara/GA', title: 'Big priority goal', state: 'active', priority,
    objectives: [], quests: [], done: [],
  });
  const board = (priority) => adaptBoard({
    schema: 'quest-board-snapshot/1',
    generated_at: '2026-01-15T12:00:00-08:00',
    leader: 'mara',
    goals: [goal(priority)],
  });
  const ok = validateSnapshot(board(9007199254740993n));
  assert.equal(ok.goals[0].priority, 9007199254740993n);
  // Adjacent integer shapes keep their Python semantics: a plain
  // integer and a boolean (isinstance(True, int) in Python) pass,
  // while a fractional number or a string is still refused.
  assert.equal(validateSnapshot(board(10000)).goals[0].priority, 10000);
  assert.equal(validateSnapshot(board(true)).goals[0].priority, true);
  assert.throws(() => validateSnapshot(board(1.5)), /priority must be an integer/);
  assert.throws(() => validateSnapshot(board('9007199254740993')), /priority must be an integer/);
});

test('22 live board fetch round-trips the raw big-int priority exactly (repair round 8)', async () => {
  // Tests 20-21 proved the BigInt priority in-memory (staging,
  // activation, work ordering, snapshot validation). The live board
  // path is different: fetchBoardSnapshot receives raw wire text,
  // and a plain JSON.parse there rounds 9007199254740993 to
  // 9007199254740992 before validation ever sees it. Feed the raw
  // service board response through an injected fetch and require
  // the exact BigInt back; the 10000-priority goal must work-order
  // before the big-priority objective, and snapshot.json
  // serialization must emit the priority as a number, not a string.
  const svc = await serveSeeded();
  try {
    const rawPayload = '{"leaders":{"mara":{'
      + '"goals":[{"id":"mara/G6","title":"Big priority goal","state":"active","priority":9007199254740993},'
      + '{"id":"mara/G7","title":"Ten thousand goal","state":"active","priority":10000}],'
      + '"quests":[{"id":"mara/G6/Q1","leader":"mara","goal_id":"mara/G6","title":"Big quest","state":"active"},'
      + '{"id":"mara/G7/Q1","leader":"mara","goal_id":"mara/G7","title":"Ten thousand quest","state":"active"}],'
      + '"objectives":['
      + '{"id":"mara/OA","leader":"mara","title":"Big priority objective","owner":"leader:mara","goal_id":"mara/G6","quest":"mara/G6/Q1","session":"claude:s1"},'
      + '{"id":"mara/OZ","leader":"mara","title":"Ten thousand objective","owner":"leader:mara","goal_id":"mara/G7","quest":"mara/G7/Q1","session":"claude:s1"}'
      + ']}}}';
    const created = await call(svc, 'POST', '/v1/imports', {
      body: `{"leader":"mara","payload":${rawPayload}}`, token: ADMIN,
    });
    assert.equal(created.status, 201, JSON.stringify(created.body ?? created.text));
    const activated = await call(svc, 'POST', `/v1/imports/${created.body.id}/activate`, {
      body: {}, token: ADMIN, version: created.body.version,
    });
    assert.equal(activated.status, 200, JSON.stringify(activated.body ?? activated.text));
    assert.equal(svc.repo.getGoal('mara/G6').priority, 9007199254740993n);

    const board = await call(svc, 'GET', '/v1/leaders/mara/board', { token: READ });
    assert.equal(board.status, 200, JSON.stringify(board.body ?? board.text));
    assert.ok(board.text.includes('"priority":9007199254740993'), board.text);
    assert.equal(board.text.includes('9007199254740992'), false, board.text);

    let calls = 0;
    const snap = await fetchBoardSnapshot('http://127.0.0.1:9', 'mara', {
      token: READ,
      timeout: 3,
      fetchImpl: async () => {
        calls += 1;
        return new Response(board.text, {
          status: 200, headers: { 'Content-Type': 'application/json' },
        });
      },
    });
    assert.equal(calls, 1);
    const byId = Object.fromEntries(snap.goals.map((g) => [g.id, g]));
    assert.equal(byId['mara/G6'].priority, 9007199254740993n);
    assert.equal(byId['mara/G7'].priority, 10000);
    // The board server's snapshot.json serializer must keep the
    // BigInt a JSON number (Python json.dumps of an int), not fall
    // back to quoting it as a string.
    const dumped = pyJsonDumps(snap);
    assert.ok(dumped.includes('"priority": 9007199254740993'), dumped);
    assert.ok(!dumped.includes('"priority": "9007199254740993"'), dumped);

    const work = await call(svc, 'GET', '/v1/leaders/mara/work', { token: ADMIN });
    assert.equal(work.status, 200, work.text);
    const relative = work.body.candidates
      .map((cand) => cand.objective_id)
      .filter((oid) => oid === 'mara/OA' || oid === 'mara/OZ');
    assert.deepEqual(relative, ['mara/OZ', 'mara/OA'], relative.join(','));
  } finally {
    await svc.close();
  }
});

// Fake-service controls and request recording (NOT-1652).
// Port of the /__fake/* surface of src/quest_service/http_api.py:
// scripted responses queued per route (validated against the
// OpenAPI document at queue time, consumed once at dispatch after
// request validation), state load/clear over the repository, and
// the fake-mode request log with bearer secrets redacted. Kept as
// its own module so domain handler modules stay independently
// registerable: the dispatcher owns only routing and cross-cutting
// boundary rules, this module owns fake state.

import { ApiError } from './errors.mjs';

// load_state() port: when a validator+schema are supplied the state
// is schema-validated *before* the repo is cleared (invalid state
// leaves the previous state intact); token id/secret entries are
// likewise validated before clearing, then loaded write-for-write
// in the Python order so revision stamps match the Python fake.
export function loadState(repo, state, { validator = null, schema = null } = {}) {
  if (validator && schema) {
    const errors = validator.validate(state ?? {}, schema);
    if (errors.length) {
      const e = errors[0];
      throw new ApiError(400, 'validation_failed', `invalid state at ${e.path}: ${e.message}`, e.path);
    }
  }
  // Validate token entries before clearing: a refusal must leave
  // previously loaded state unchanged, even when the entry is not
  // caught by schema validation above.
  for (const tok of state?.tokens ?? []) {
    if (!tok?.id || !tok?.secret) {
      throw new ApiError(400, 'validation_failed', 'invalid state at /tokens: token needs id and secret', '/tokens');
    }
  }
  repo.clear();
  for (const tok of state?.tokens ?? []) {
    const rec = structuredClone(tok);
    rec._secret = rec.secret;
    delete rec.secret;
    repo.putToken(rec);
  }
  for (const g of state?.goals ?? []) repo.upsertGoal(structuredClone(g));
  for (const q of state?.quests ?? []) repo.upsertQuest(structuredClone(q));
  for (const [leader, focus] of Object.entries(state?.focus ?? {})) repo.setFocus(leader, focus);
  for (const o of state?.objectives ?? []) repo.upsertObjective(structuredClone(o));
  for (const a of state?.attempts ?? []) repo.upsertAttempt(structuredClone(a));
  for (const c of state?.claims ?? []) repo.upsertClaim(structuredClone(c));
  for (const ev of state?.evidence ?? []) repo.putObjectiveEvent(structuredClone(ev));
  for (const s of state?.signals ?? []) repo.putSignal(structuredClone(s));
  for (const r of state?.results ?? []) repo.putResult(structuredClone(r));
  for (const imp of state?.imports ?? []) repo.upsertImport(structuredClone(imp));
  for (const r of state?.routines ?? []) repo.upsertRoutine(structuredClone(r));
  for (const f of state?.routine_firings ?? []) repo.putRoutineFiring(structuredClone(f));
  for (const e of state?.events ?? []) repo.appendEvent(structuredClone(e));
  for (const [leader, rec0] of Object.entries(state?.auto_start ?? {})) {
    const rec = structuredClone(rec0);
    rec.leader ??= leader;
    repo.putSetting('auto_start', leader, rec);
  }
  if (state?.board) {
    repo.putSetting('board', state.board.leader ?? '', structuredClone(state.board));
  }
  for (const [leader, b0] of Object.entries(state?.boards ?? {})) {
    const b = structuredClone(b0);
    b.leader ??= leader;
    repo.putSetting('board', leader, b);
  }
  if (state?.work) {
    repo.putSetting('work', state.work.leader ?? '', structuredClone(state.work));
  }
  return repo;
}

export function createFakeControl({ repo, mode = 'fake', routes = [], validator = null, doc = null } = {}) {
  if (!['fake', 'serve'].includes(mode)) {
    throw new Error(`createFakeControl: unknown mode ${mode} (expected fake|serve)`);
  }
  const fakeMode = mode === 'fake';
  const requests = [];
  const scripts = [];

  function record({ method, path, query, headers, body, status, operationId }) {
    if (!fakeMode) return;
    const tokenHdr = headers?.authorization ?? '';
    requests.push({
      method,
      path,
      query: Object.fromEntries(
        Object.entries(query ?? {}).map(([k, v]) => [k, Array.isArray(v) ? v[0] : v]),
      ),
      headers: {
        authorization: tokenHdr ? 'Bearer <redacted>' : null,
        'idempotency-key': headers?.['idempotency-key'] ?? null,
        'if-match': headers?.['if-match'] ?? null,
      },
      body: structuredClone(body ?? {}),
      status,
      operation_id: operationId ?? null,
    });
  }

  function resolveRoute(method, path) {
    for (const candidate of routes) {
      if (candidate.method !== method.toUpperCase()) continue;
      if (candidate.template === path || candidate.regex.test(path)) return candidate;
    }
    return null;
  }

  function queueScript(body) {
    const match = body?.match ?? {};
    let method = body?.method ?? match.method;
    let path = body?.path ?? match.path ?? match.route;
    const routeStr = body?.route ?? match.route;
    if (typeof routeStr === 'string' && routeStr.includes(' ')) {
      const idx = routeStr.indexOf(' ');
      method = routeStr.slice(0, idx);
      path = routeStr.slice(idx + 1);
    }
    if (!method || !path) {
      throw new ApiError(400, 'validation_failed', 'invalid script at /match: need method and path', '/match');
    }
    const route = resolveRoute(method, path);
    if (!route) {
      throw new ApiError(400, 'validation_failed',
        `invalid script at /match/path: no such route ${method} ${path}`, '/match/path');
    }
    const respond = body?.respond ?? {};
    const status = respond.status;
    const respBody = respond.body || {};
    const opResponses = route.operation.responses ?? {};
    if (status == null || !(String(status) in opResponses)) {
      const shown = status == null ? 'None' : String(status);
      throw new ApiError(400, 'validation_failed',
        `invalid script at /respond/status: undocumented status ${shown} for ${route.opid}`, '/respond/status');
    }
    const respSchema = opResponses[String(status)]?.content?.['application/json']?.schema;
    if (respSchema !== undefined && validator) {
      const errors = validator.validate(respBody, respSchema);
      if (errors.length) {
        const e = errors[0];
        throw new ApiError(400, 'validation_failed',
          `invalid scripted response at ${e.path}: ${e.message}`, e.path);
      }
    }
    scripts.push({ method: method.toUpperCase(), path, respond: [status, structuredClone(respBody)] });
    return [200, { ok: true, queued: scripts.length }];
  }

  // Consume the first script matching this dispatch, mirroring
  // _take_script: method equal, and the queued path is the route
  // template, the concrete pathname, or a concrete path matched by
  // the route template. Returns [status, body] or null.
  function takeScript(route, pathname) {
    if (!fakeMode) return null;
    for (let i = 0; i < scripts.length; i += 1) {
      const entry = scripts[i];
      if (entry.method !== route.method) continue;
      if (entry.path === route.template || entry.path === pathname || route.regex.test(entry.path)) {
        scripts.splice(i, 1);
        return entry.respond;
      }
    }
    return null;
  }

  // Handle one /__fake/* request. Returns [status, body]; throws
  // ApiError with the frozen wire shape otherwise. Successful
  // control calls are never recorded by the dispatcher; refusals
  // are (Python parity, recorded by the caller).
  function handle(method, path, body) {
    if (!fakeMode) {
      throw new ApiError(404, 'not_found', 'fake control API is disabled', 'path');
    }
    if (path === '/__fake/state' && method === 'PUT') {
      const schema = doc?.components?.schemas?.FakeStateRequest ?? null;
      loadState(repo, body ?? {}, { validator, schema });
      return [200, { ok: true }];
    }
    if (path === '/__fake/state' && method === 'DELETE') {
      repo.clear();
      requests.length = 0;
      scripts.length = 0;
      return [200, { ok: true }];
    }
    if (path === '/__fake/script' && method === 'POST') {
      return queueScript(body ?? {});
    }
    if (path === '/__fake/requests' && method === 'GET') {
      return [200, { requests: structuredClone(requests) }];
    }
    throw new ApiError(404, 'not_found', `no fake control route ${path}`, 'path');
  }

  return { requests, scripts, record, queueScript, takeScript, handle };
}

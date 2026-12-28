// HTTP boundary: routing generated from the OpenAPI document plus
// the cross-cutting rules, in the same order as http_api.py —
// bearer auth + scopes, leader/run token binding, request/routine
// form restriction, write-session requirement, body session
// immutability, Idempotency-Key, per-entity If-Match, request
// validation, fake-mode scripted responses (fake.mjs), then the
// operation handler from the registry, then OpenAPI response
// validation (an invalid success body becomes 503 store_unavailable
// before any idempotency store, as in Python). Error rendering and the
// 503 store_unavailable fallback match the Python wire shape.

import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { ApiError } from './errors.mjs';
import { createFakeControl } from './fake.mjs';
import { SchemaValidator } from './validation.mjs';
import { loadState } from './state.mjs';

export const OBJECTIVE_OPS = new Set([
  'createObjective', 'updateObjective', 'addEvidence', 'askObjective',
  'answerObjective', 'reportObjective', 'holdObjective', 'resumeObjective',
  'handoverObjective', 'acceptObjective', 'claimObjective', 'createAttempt',
  'acceptAttempt', 'uncertainAttempt', 'failAttempt', 'completeAttempt',
  'reconcileAttempt', 'runEnd', 'recordObjective',
]);

const IF_MATCH_REQUIRED_OPS = new Set([
  ...OBJECTIVE_OPS,
  'updateQuest', 'closeQuest', 'changeGoal',
  'updateImport', 'activateImport', 'abortImport',
  'pauseRoutine', 'resumeRoutine',
]);

function buildRoutes(doc) {
  const routes = [];
  for (const [template, methods] of Object.entries(doc.paths ?? {})) {
    for (const [method, operation] of Object.entries(methods)) {
      // Entity ids contain slashes, so params match greedily;
      // longest templates first so /{id}/context wins over /{id}.
      const pat = template.replace(/\{(\w+)\}/g, '(?<$1>.+)');
      routes.push({
        template,
        method: method.toUpperCase(),
        operation,
        opid: operation.operationId,
        regex: new RegExp(`^${pat}$`),
      });
    }
  }
  routes.sort((a, b) =>
    b.template.length - a.template.length ||
    a.template.localeCompare(b.template) ||
    a.method.localeCompare(b.method));
  return routes;
}

function expandScope(scope, params, token) {
  const leader = params.l ?? token.leader ?? '';
  const run = params.run ?? token.run ?? '';
  return scope.replaceAll('<leader>', leader).replaceAll('<run>', run);
}

function scopeSatisfied(needed, token, params) {
  const scopes = token.scopes ?? [];
  if (scopes.includes('admin')) return true;
  for (const template of needed) {
    if (scopes.includes(expandScope(template, params, token))) return true;
    if (template.includes('<leader>') && token.leader) {
      if (scopes.includes(template.replaceAll('<leader>', token.leader))) return true;
    }
  }
  return false;
}

// Python repr of a list of strings, for the frozen 403 message.
function pyListRepr(items) {
  return `[${items.map((s) => `'${s}'`).join(', ')}]`;
}

function parseIfMatch(value) {
  if (value == null) return null;
  const v = String(value).trim().replace(/^(W\/)?"?/, '').replace(/"$/, '');
  return /^-?\d+$/.test(v) ? Number(v) : -1;
}

function resolveEntityVersion(repo, opid, params) {
  if (['acceptAttempt', 'uncertainAttempt', 'failAttempt', 'completeAttempt', 'reconcileAttempt'].includes(opid)) {
    const att = repo.getAttempt(params.aid ?? '');
    return att ? att.version : null;
  }
  if (OBJECTIVE_OPS.has(opid) && params.id) {
    const obj = repo.getObjective(params.id);
    return obj ? obj.version : null;
  }
  if (['updateQuest', 'closeQuest'].includes(opid)) {
    const q = repo.getQuest(params.id ?? '');
    return q ? q.version : null;
  }
  if (opid === 'changeGoal') {
    const g = repo.getGoal(params.id ?? '');
    return g ? g.version : null;
  }
  if (['updateImport', 'activateImport', 'abortImport'].includes(opid)) {
    const imp = repo.getImport(params.id ?? '');
    return imp ? imp.version : null;
  }
  if (['pauseRoutine', 'resumeRoutine'].includes(opid)) {
    let rid = params.id ?? '';
    const leader = params.l ?? '';
    if (leader && rid.startsWith(`${leader}/`)) rid = rid.slice(leader.length + 1);
    const rec = repo.getRoutine(leader, rid);
    return rec ? rec.version : null;
  }
  return null;
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

export function createServiceServer({ repo, clock, registry, doc, mode = 'fake' }) {
  if (!['fake', 'serve'].includes(mode)) {
    throw new Error(`createServiceServer: unknown mode ${mode} (expected fake|serve)`);
  }
  const routes = buildRoutes(doc);
  const validator = new SchemaValidator(doc);
<<<<<<< HEAD
  // Fake-mode control state (port of the Python fake's
  // fake_requests / fake_scripts): recorded requests have their
  // Authorization header redacted, exactly as in Python.
  const fakeRequests = [];
  const fakeScripts = [];

  function recordFakeRequest(method, pathname, query, headers, body, status, opid) {
    if (mode !== 'fake') return;
    if (!method || !pathname) return;
    // Successful /__fake/* calls return before recording (as in
    // Python); failures fall through the error path and record.
    const tokenHdr = headers.authorization ?? '';
    const flatQuery = {};
    for (const [k, v] of Object.entries(query ?? {})) flatQuery[k] = Array.isArray(v) ? v[0] : v;
    fakeRequests.push({
      method, path: pathname,
      query: flatQuery,
      headers: {
        authorization: tokenHdr ? 'Bearer <redacted>' : null,
        'idempotency-key': headers['idempotency-key'] ?? null,
        'if-match': headers['if-match'] ?? null,
      },
      body, status, operation_id: opid ?? null,
    });
  }

  function takeScript(route, method, pathname) {
    for (let i = 0; i < fakeScripts.length; i += 1) {
      const entry = fakeScripts[i];
      if (entry.method !== method.toUpperCase()) continue;
      if (entry.path === route.template || entry.path === pathname || route.regex.test(entry.path)) {
        return fakeScripts.splice(i, 1)[0].respond;
      }
    }
    return null;
  }

  function queueScript(body) {
    const match = body?.match ?? {};
    let method = body?.method || match.method;
    let path = body?.path || match.path || match.route;
    const routeStr = body?.route || match.route;
    if (routeStr && String(routeStr).includes(' ')) {
      const sp = String(routeStr).indexOf(' ');
      method = String(routeStr).slice(0, sp);
      path = String(routeStr).slice(sp + 1);
    }
    if (!method || !path) {
      throw new ApiError(400, 'validation_failed', 'invalid script at /match: need method and path', '/match');
    }
    const route = routes.find((candidate) => candidate.method === String(method).toUpperCase()
      && (candidate.template === path || candidate.regex.test(path)));
    if (!route) {
      throw new ApiError(400, 'validation_failed', `invalid script at /match/path: no such route ${method} ${path}`, '/match/path');
    }
    const respond = body?.respond ?? {};
    const status = respond.status;
    const respBody = respond.body || {};
    const opResponses = route.operation.responses ?? {};
    if (status === null || status === undefined || !(String(status) in opResponses)) {
      throw new ApiError(400, 'validation_failed',
        `invalid script at /respond/status: undocumented status ${status} for ${route.opid}`, '/respond/status');
    }
    const respSchema = opResponses[String(status)]?.content?.['application/json']?.schema;
    if (respSchema !== undefined) {
      const errors = validator.validate(respBody, respSchema);
      if (errors.length) {
        const e = errors[0];
        throw new ApiError(400, 'validation_failed', `invalid scripted response at ${e.path}: ${e.message}`, e.path);
      }
    }
    fakeScripts.push({ method: String(method).toUpperCase(), path, respond: [status, respBody] });
    return [200, { ok: true, queued: fakeScripts.length }];
  }

  function fakeControl(pathname, method, body) {
    if (mode !== 'fake') {
      throw new ApiError(404, 'not_found', 'fake control API is disabled', 'path');
    }
    if (pathname === '/__fake/state' && method === 'PUT') {
      loadState(repo, body ?? {});
      return [200, { ok: true }];
    }
    if (pathname === '/__fake/state' && method === 'DELETE') {
      repo.clear();
      fakeRequests.length = 0;
      fakeScripts.length = 0;
      return [200, { ok: true }];
    }
    if (pathname === '/__fake/script' && method === 'POST') {
      return queueScript(body ?? {});
    }
    if (pathname === '/__fake/requests' && method === 'GET') {
      return [200, { requests: [...fakeRequests] }];
    }
    throw new ApiError(404, 'not_found', `no fake control route ${pathname}`, 'path');
  }
=======
  // /__fake/* controls + request recording (fake mode only; serve
  // mode rejects every control call and records nothing).
  const fake = createFakeControl({ repo, mode, routes, validator, doc });
>>>>>>> origin/main

  function serveRoute(route, params, query, headers, body, method, pathname) {
    const auth = headers.authorization ?? '';
    const secret = /^bearer\s+/i.test(auth) ? auth.replace(/^bearer\s+/i, '').trim() : null;
    const token = secret ? repo.getTokenBySecret(secret) : null;
    if (!token) {
      throw new ApiError(401, 'unauthorized', 'missing or revoked token', 'Authorization');
    }
    const needed = route.operation['x-scopes'] ?? [];
    if (!scopeSatisfied(needed, token, params)) {
      throw new ApiError(403, 'forbidden', `token lacks required scope ${pyListRepr(needed)}`, 'Authorization');
    }
    const leader = params.l;
    if (leader && token.leader && token.leader !== leader && !(token.scopes ?? []).includes('admin')) {
      throw new ApiError(403, 'forbidden', 'token is bound to a different leader', 'leader');
    }
    const run = params.run;
    if (route.opid === 'submitResult' && token.run && !(token.scopes ?? []).includes('signals')
        && !(token.scopes ?? []).includes('admin') && token.run !== run) {
      throw new ApiError(403, 'forbidden', 'token is bound to a different run', 'run');
    }
    if (route.opid === 'createObjective') {
      const scopes = token.scopes ?? [];
      if (!scopes.includes('admin') && !scopes.includes(`write:${leader}`)) {
        const form = body?.form;
        if (scopes.includes(`request:${leader}`) && form !== 'request') {
          throw new ApiError(403, 'forbidden', 'request tokens may only create form=request', 'form');
        }
        if (scopes.includes(`routine:${leader}`) && form !== 'routine') {
          throw new ApiError(403, 'forbidden', 'routine tokens may only create form=routine', 'form');
        }
      }
    }
    if (OBJECTIVE_OPS.has(route.opid)) {
      const scopes = token.scopes ?? [];
      const viaWrite = scopes.includes(`write:${leader}`);
      const viaOtherScope = route.opid === 'runEnd'
        && (scopes.includes('signals') || scopes.includes(`result:${run}`));
      if (viaWrite && !token.session && !viaOtherScope && !scopes.includes('admin')) {
        throw new ApiError(422, 'session_required',
          'a write token bound to no session cannot drive objective transitions', 'session');
      }
      for (const bad of ['session', 'raised_in']) {
        if (body && typeof body === 'object' && bad in body && route.opid !== 'createToken') {
          throw new ApiError(422, 'immutable_field',
            `${bad} is stamped by the service from the caller's token`, bad);
        }
      }
    }

    const handler = registry.handler(route.opid);
    if (!handler) {
      throw new ApiError(501, 'not_implemented', `${route.opid} is not implemented yet`, null);
    }

    const isWrite = method !== 'GET';
    const idemKey = headers['idempotency-key'];
    const bodyHash = createHash('sha256').update(stableStringify(body ?? {})).digest('hex');
    let idemScope = null;
    if (isWrite) {
      if (!idemKey) {
        throw new ApiError(422, 'idempotency_required', 'every write needs an Idempotency-Key', 'Idempotency-Key');
      }
      idemScope = `${token.id}|${method}|${pathname}|${idemKey}`;
      const existing = repo.getIdempotency(idemScope);
      if (existing) {
        if (existing.hash === bodyHash) return [existing.status, existing.body, {}];
        throw new ApiError(409, 'payload_conflict',
          'Idempotency-Key was already used with a different body', 'Idempotency-Key');
      }
    }

    if (isWrite && IF_MATCH_REQUIRED_OPS.has(route.opid)) {
      const current = resolveEntityVersion(repo, route.opid, params);
      if (current != null) {
        const given = parseIfMatch(headers['if-match']);
        if (given == null || given !== current) {
          throw new ApiError(412, 'version_conflict', `expected If-Match ${current}`, 'If-Match');
        }
      }
    }

    // Serve-mode request aliases resolved before schema validation
    // (as in Python): a readable label may stand in for title on
    // create, and answer text may be sent as {text} instead of {body}.
    if (mode === 'serve' && body && typeof body === 'object') {
      if (route.opid === 'createObjective') {
        const readable = (v) => typeof v === 'string' && v.trim().length > 0;
        if (!readable(body.title) && !readable(body.label)) {
          throw new ApiError(422, 'title_required', 'a readable label or title is required', 'title');
        }
        if (!readable(body.title)) {
          body = { ...body, title: body.label };
        }
      }
      if (route.opid === 'answerObjective' && !('body' in body) && 'text' in body) {
        body = { ...body, body: body.text };
      }
    }
    // Request validation against the OpenAPI document, after
    // idempotency/If-Match and before the handler, as in Python.
    const reqSchema = route.operation.requestBody?.content?.['application/json']?.schema;
    if (reqSchema !== undefined && isWrite) {
      const errors = validator.validate(body ?? {}, reqSchema);
      if (errors.length) {
        const e = errors[0];
        throw new ApiError(422, 'validation_failed', `invalid request at ${e.path}: ${e.message}`, e.path);
      }
    }

<<<<<<< HEAD
    // Scripted fake responses are taken after request validation
    // and before the handler, as in Python; a scripted success is
    // stored for idempotency replay like a handler success.
    if (mode === 'fake') {
      const scripted = takeScript(route, method, pathname);
      if (scripted) {
        const [status, respBody] = scripted;
        if (status < 400 && idemScope) {
          repo.putIdempotency(idemScope, {
            hash: bodyHash, status, body: structuredClone(respBody),
          });
        }
        return [status, respBody, {}];
=======
    // Fake-mode scripted responses: taken after idempotency,
    // If-Match and request validation, before the handler, exactly
    // as in Python. A scripted success is stored for idempotency
    // replay; the body was schema-validated when queued.
    if (mode === 'fake') {
      const scripted = fake.takeScript(route, pathname);
      if (scripted) {
        const [scriptedStatus, scriptedBody] = scripted;
        if (scriptedStatus < 400 && idemScope) {
          repo.putIdempotency(idemScope, {
            hash: bodyHash, status: scriptedStatus, body: structuredClone(scriptedBody),
          });
        }
        return [scriptedStatus, scriptedBody, {}];
>>>>>>> origin/main
      }
    }

    const ctx = { params, query, body, token, headers, mode };
    let result;
    try {
      result = handler(ctx);
    } catch (err) {
      if (err instanceof ApiError) throw err;
      if (err && err.apiStatus) throw new ApiError(err.apiStatus, err.apiCode, err.message, err.apiField ?? null);
      throw err;
    }
    const [status, respBody, outHeaders] = result;
    // Response validation against the document (Python parity):
    // a success — or any handler-returned — body that fails the
    // operation's response schema for its status becomes 503
    // store_unavailable carrying the schema path, before the body
    // is stored for idempotency replay or sent. 304 carries no body
    // schema and is exempt, exactly as in Python.
    const respSchema = route.operation.responses?.[String(status)]
      ?.content?.['application/json']?.schema;
    if (respSchema !== undefined && status !== 304) {
      const errors = validator.validate(respBody, respSchema);
      if (errors.length) {
        const e = errors[0];
        throw new ApiError(503, 'store_unavailable',
          `${mode} produced invalid response at ${e.path}: ${e.message}`, e.path);
      }
    }
    if (status < 400 && idemScope) {
      repo.putIdempotency(idemScope, {
        hash: bodyHash, status, body: structuredClone(respBody),
      });
    }
    return [status, respBody, outHeaders ?? {}];
  }

  const server = createServer((req, res) => {
    const send = (status, body, outHeaders = {}) => {
      const raw = body == null ? '' : JSON.stringify(body);
      res.writeHead(status, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(raw),
        ...outHeaders,
      });
      res.end(raw);
    };
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
<<<<<<< HEAD
      let recordOpid = null;
      let recordBody = {};
      let recordQuery = {};
      let recordHeaders = {};
      let recordPath = '';
      let recordMethod = '';
      try {
        const url = new URL(req.url, 'http://127.0.0.1');
        const pathname = url.pathname;
        const query = Object.fromEntries(
          [...url.searchParams.entries()].map(([k, v]) => [k, [v]]),
        );
        const headers = {};
        for (const [k, v] of Object.entries(req.headers)) headers[k.toLowerCase()] = v;
        const method = req.method.toUpperCase();
        recordPath = pathname;
        recordMethod = method;
        recordQuery = query;
        recordHeaders = headers;

        let body = {};
=======
      const url = new URL(req.url, 'http://127.0.0.1');
      const pathname = url.pathname;
      const query = {};
      for (const [k, v] of url.searchParams.entries()) {
        (query[k] ??= []).push(v);
      }
      const headers = {};
      for (const [k, v] of Object.entries(req.headers)) headers[k.toLowerCase()] = v;
      const method = req.method.toUpperCase();
      let body = {};
      let opid = null;
      try {
>>>>>>> origin/main
        const rawBody = Buffer.concat(chunks).toString('utf8');
        const hasBody = rawBody.length > 0;
        const parseBody = () => {
          if (!hasBody) return {};
          try {
            const parsed = JSON.parse(rawBody);
            return (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : { _value: parsed };
          } catch {
            throw new ApiError(422, 'validation_failed', 'request body is not valid JSON', '/');
          }
        };

        // Fake controls: dispatched before routing/auth, and a
        // successful control call is never request-recorded (an
        // ApiError refusal is, with the dispatch body still {} —
        // Python parity). Serve mode rejects every control call
        // before its body is read/parsed, as in Python
        // (_fake_control checks mode before _read_body), so a
        // malformed serve-mode body is 404, not 422.
        if (pathname.startsWith('/__fake/')) {
          const fakeBody = mode === 'fake' && ['PUT', 'POST', 'DELETE'].includes(method) ? parseBody() : {};
          const [status, respBody] = fake.handle(method, pathname, fakeBody);
          send(status, respBody);
          return;
        }

        if (method !== 'GET' || hasBody) {
          body = parseBody();
        }
        recordBody = body;

        if (pathname.startsWith('/__fake/')) {
          const [status, respBody] = fakeControl(pathname, method, body);
          send(status, respBody);
          return;
        }

        let route = null;
        let params = null;
        for (const candidate of routes) {
          if (candidate.method !== method) continue;
          const m = candidate.regex.exec(pathname);
          if (m) { route = candidate; params = { ...(m.groups ?? {}) }; break; }
        }
        if (!route) {
          throw new ApiError(404, 'not_found', `no route ${method} ${pathname}`, 'path');
        }
<<<<<<< HEAD
        recordOpid = route.opid;
=======
        opid = route.opid;
>>>>>>> origin/main
        for (const k of Object.keys(params)) {
          try { params[k] = decodeURIComponent(params[k]); } catch { /* keep raw */ }
        }
        const [status, respBody, outHeaders] = serveRoute(route, params, query, headers, body, method, pathname);
<<<<<<< HEAD
        recordFakeRequest(method, pathname, query, headers, body, status, route.opid);
        send(status, status === 304 ? null : respBody, outHeaders);
      } catch (err) {
        if (err instanceof ApiError) {
          recordFakeRequest(recordMethod, recordPath, recordQuery, recordHeaders, recordBody, err.status, recordOpid);
=======
        // Python _dispatch records the response body for a
        // successful GET and the (original) request body otherwise
        // (`body if command == "GET" else _last_body`); refusals
        // below record the request body.
        fake.record({
          method, path: pathname, query, headers,
          body: method === 'GET' ? respBody : body,
          status, operationId: opid,
        });
        send(status, status === 304 ? null : respBody, outHeaders);
      } catch (err) {
        if (err instanceof ApiError) {
          fake.record({ method, path: pathname, query, headers, body, status: err.status, operationId: opid });
>>>>>>> origin/main
          send(err.status, err.body());
        } else {
          recordFakeRequest(recordMethod, recordPath, recordQuery, recordHeaders, recordBody, 503, recordOpid);
          if (process.env.QUEST_SERVICE_DEBUG) console.error(err);
          send(503, { code: 'store_unavailable', message: String(err?.message ?? err), field: null });
        }
      }
    });
  });

  server.repo = repo;
  server.clock = clock;
  server.mode = mode;
  server.registry = registry;
<<<<<<< HEAD
  server.fakeRequests = fakeRequests;
  server.fake_requests = fakeRequests;
  server.fakeScripts = fakeScripts;
  server.fake_scripts = fakeScripts;
=======
  server.fakeControl = fake;
  server.fakeRequests = fake.requests;
  server.fakeScripts = fake.scripts;
>>>>>>> origin/main
  server.serveHandler = (opid) => registry.handler(opid);
  return server;
}

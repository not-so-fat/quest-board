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
<<<<<<< HEAD
import { parsePythonJson, pythonFloatRepr, stringifyPreservingPythonFloats } from './python-json.mjs';
=======
import { createFakeControl } from './fake.mjs';
>>>>>>> origin/main
import { SchemaValidator } from './validation.mjs';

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

// Typed stable stringify for the idempotency body hash. Python
// hashes json.dumps of the json.loads payload, which keeps 1 and
// 1.0 (and 0 and -0.0, and arbitrary-precision ints) distinct;
// hashing the plain JSON.parse body would collapse all of them
// and replay a cached response (with the first request's
// original_bytes) for a float-typed twin instead of the Python
// 409 payload_conflict. Values are tagged by Python type:
// float:<python repr> for PythonFloat / cloned Number objects,
// bigint:<digits> for big ints, plain numbers rendered as ints
// the way Python dumps parsed ints (-0 normalizes to 0).
function stableStringify(value) {
  if (value === null) return 'null';
  if (typeof value === 'bigint') return `bigint:${value.toString()}`;
  if (value instanceof Number) return `float:${pythonFloatRepr(value.valueOf())}`;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return `float:${value}`;
    return Number.isInteger(value)
      ? `int:${BigInt(value === 0 ? 0 : value)}`
      : `float:${pythonFloatRepr(value)}`;
  }
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
  }
  return String(value);
}

export function createServiceServer({ repo, clock, registry, doc, mode = 'fake' }) {
  if (!['fake', 'serve'].includes(mode)) {
    throw new Error(`createServiceServer: unknown mode ${mode} (expected fake|serve)`);
  }
  const routes = buildRoutes(doc);
  const validator = new SchemaValidator(doc);
  // /__fake/* controls + request recording (fake mode only; serve
  // mode rejects every control call and records nothing).
  const fake = createFakeControl({ repo, mode, routes, validator, doc });

  function serveRoute(route, params, query, headers, body, method, pathname, typedBody = body, rawBody = '') {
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
    // Hash the typed body (ctx.typedBody): Python's boundary hash
    // sees json.loads types, so 1 vs 1.0 / 0 vs -0.0 / big ints
    // are different payloads under one Idempotency-Key.
    const bodyHash = createHash('sha256').update(stableStringify(typedBody ?? body ?? {})).digest('hex');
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
    const ctx = { params, query, body, typedBody, rawBody, token, headers, mode };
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
      }
    }

    const ctx = { params, query, body, token, headers, mode };
>>>>>>> origin/main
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
      // Preserving serializer: a response carrying BigInt or
      // PythonFloat values (staged imports, objective extras)
      // must reach the wire exact, not throw or round.
      const raw = body == null ? '' : (stringifyPreservingPythonFloats(body) ?? 'null');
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
<<<<<<< HEAD
        const url = new URL(req.url, 'http://127.0.0.1');
        const pathname = url.pathname;
        const query = Object.fromEntries(
          [...url.searchParams.entries()].map(([k, v]) => [k, [v]]),
        );
        const headers = {};
        for (const [k, v] of Object.entries(req.headers)) headers[k.toLowerCase()] = v;
        const method = req.method.toUpperCase();

        let body = {};
        let typedBody = body;
        const rawBody = Buffer.concat(chunks).toString('utf8');
        const hasBody = rawBody.length > 0;
        if (method !== 'GET' || hasBody) {
          if (hasBody) {
            try {
              const parsed = JSON.parse(rawBody);
              body = (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : { _value: parsed };
            } catch {
              throw new ApiError(422, 'validation_failed', 'request body is not valid JSON', '/');
            }
            // Typed shadow parse: identical grammar, but float
            // literals stay Python floats (1.0, -0.0, 1e2) instead
            // of collapsing to JS numbers, and big ints stay exact
            // as BigInt. Handlers read the plain body; the typed
            // body drives import staging (so staged values keep
            // their wire types beyond original_bytes) and the
            // idempotency hash. If the typed parser ever disagrees
            // with JSON.parse the plain body is the fallback,
            // never a new refusal.
            typedBody = body;
            try {
              const typed = parsePythonJson(rawBody);
              typedBody = (typed && typeof typed === 'object' && !Array.isArray(typed)) ? typed : { _value: typed };
            } catch { /* typedBody stays the plain body */ }
=======
        const rawBody = Buffer.concat(chunks).toString('utf8');
        const hasBody = rawBody.length > 0;
        const parseBody = () => {
          if (!hasBody) return {};
          try {
            const parsed = JSON.parse(rawBody);
            return (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : { _value: parsed };
          } catch {
            throw new ApiError(422, 'validation_failed', 'request body is not valid JSON', '/');
>>>>>>> origin/main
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
        opid = route.opid;
        for (const k of Object.keys(params)) {
          try { params[k] = decodeURIComponent(params[k]); } catch { /* keep raw */ }
        }
<<<<<<< HEAD
        const [status, respBody, outHeaders] = serveRoute(route, params, query, headers, body, method, pathname, typedBody, rawBody);
=======
        const [status, respBody, outHeaders] = serveRoute(route, params, query, headers, body, method, pathname);
        // Python _dispatch records the response body for a
        // successful GET and the (original) request body otherwise
        // (`body if command == "GET" else _last_body`); refusals
        // below record the request body.
        fake.record({
          method, path: pathname, query, headers,
          body: method === 'GET' ? respBody : body,
          status, operationId: opid,
        });
>>>>>>> origin/main
        send(status, status === 304 ? null : respBody, outHeaders);
      } catch (err) {
        if (err instanceof ApiError) {
          fake.record({ method, path: pathname, query, headers, body, status: err.status, operationId: opid });
          send(err.status, err.body());
        } else {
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
  server.fakeControl = fake;
  server.fakeRequests = fake.requests;
  server.fakeScripts = fake.scripts;
  server.serveHandler = (opid) => registry.handler(opid);
  return server;
}

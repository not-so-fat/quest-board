// HTTP boundary: routing generated from the OpenAPI document plus
// the cross-cutting rules, in the same order as http_api.py —
// bearer auth + scopes (leader scope alone authenticates reads and
// writes; the caller's chat is the optional `session` label in
// mutation JSON, HF-1 NOT-1695), leader/run token binding,
// request/routine form restriction, raised_in immutability (stamped
// once on create from the resolved label), Idempotency-Key,
// per-entity If-Match, request validation, fake-mode scripted
// responses (fake.mjs), then the operation handler from the registry
// inside the response-schema check — writes validate their resulting
// object inside the transaction, before commit (NOT-1709).
// Error rendering and the 503 store_unavailable fallback match the
// Python wire shape.

import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { ApiError } from './errors.mjs';
import { parseJsonText } from './wireJson.mjs';
import { floatPathsFromJsonText } from './lifecycle.mjs';
import { parsePythonJson, stringifyPreservingPythonFloats } from './python-json.mjs';
import { pythonJsonDumpsSorted } from './import-staging.mjs';
import { createFakeControl } from './fake.mjs';
import { SchemaValidator } from './validation.mjs';
import { storedRowErrors } from './stored-validation.mjs';
import { isValidSessionLabel } from './session-label.mjs';

export const OBJECTIVE_OPS = new Set([
  'createObjective', 'updateObjective', 'addEvidence', 'askObjective',
  'answerObjective', 'reportObjective', 'holdObjective', 'resumeObjective',
  'handoverObjective', 'acceptObjective', 'claimObjective', 'createAttempt',
  'acceptAttempt', 'uncertainAttempt', 'failAttempt', 'completeAttempt',
  'reconcileAttempt', 'runEnd', 'recordObjective', 'gradeInterruptedAttempt',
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

// NOT-1709: entity stores with a global list method, validated as
// the records they would store before a write commits. The route
// response is not the whole write — createAttempt returns only the
// Attempt while also storing Claims — so every record created or
// changed during the transaction is schema-checked, not just the
// response body. Stores without a global list (objective events,
// results, settings, tokens, idempotency) are not diffed here;
// objective-event writes return the event as their response.
const WRITE_VALIDATED_KINDS = [
  ['goal', (r) => r.listGoals(null), (rec) => String(rec?.id)],
  ['quest', (r) => r.listQuests(null), (rec) => String(rec?.id)],
  ['objective', (r) => r.listObjectives(null), (rec) => String(rec?.id)],
  ['claim', (r) => r.listClaims(null), (rec) => String(rec?.key)],
  ['attempt', (r) => r.listAttempts(null), (rec) => String(rec?.id)],
  ['signal', (r) => r.listSignals(null), (rec) => JSON.stringify([rec?.kind, rec?.key])],
  ['import', (r) => r.listImports(null), (rec) => String(rec?.id)],
  ['routine', (r) => r.listRoutines(null), (rec) => JSON.stringify([rec?.leader, rec?.id])],
  ['routineFiring', (r) => r.listRoutineFirings(null), (rec) => String(rec?.key)],
];

function serializeStoredRecord(record) {
  try {
    const text = stringifyPreservingPythonFloats(record);
    if (text != null) return text;
  } catch { /* fall through */ }
  try {
    return JSON.stringify(record, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)) ?? '';
  } catch {
    return `${record?.version}:${record?.revision}`;
  }
}

function snapshotStoredRecords(repo) {
  if (repo.changedRows) return { revision: repo.revision };
  const snapshot = new Map();
  for (const [kind, list, idOf] of WRITE_VALIDATED_KINDS) {
    const byId = new Map();
    try {
      for (const record of list(repo) ?? []) {
        byId.set(idOf(record), serializeStoredRecord(record));
      }
    } catch { /* a store the adapter cannot list is not diffed */ }
    snapshot.set(kind, byId);
  }
  return snapshot;
}

// The first created/changed stored record failing its entity
// schema, or null. Records untouched by the transaction — including
// pre-existing invalid rows — are never judged here.
// `tolerateQuestlessObjective` (import activation only) excuses a
// null objective quest: a questless imported objective is a
// given state the downstream ledger check exists to refuse
// (parity R37 seeds exactly that and expects activation to
// commit it), while every other schema failure — a reported of
// 'true', a numeric ask, a bogus status — still refuses.
function firstInvalidChangedStoredRecord(repo, before, validator, { tolerateQuestlessObjective = false } = {}) {
  for (const [kind, list, idOf] of WRITE_VALIDATED_KINDS) {
    let records;
    if (repo.changedRows) records = repo.changedRows(kind, before.revision);
    else {
      try { records = list(repo) ?? []; } catch { continue; }
    }
    const beforeById = before.get?.(kind);
    for (const record of records) {
      if (beforeById && beforeById.get(idOf(record)) === serializeStoredRecord(record)) continue;
      let errors = storedRowErrors(kind, record, validator);
      // Goal/Quest id patterns are the internal id-naming
      // convention, not a stored-data invariant: imports carry
      // external ids (mara/GA, mara/GA/QA) that the board renders.
      // Every other schema failure still refuses the write.
      if (kind === 'goal' || kind === 'quest') {
        errors = errors.filter((e) => !(e.path === '/id' && /does not match/.test(e.message)));
      }
      if (kind === 'objective' && tolerateQuestlessObjective && record?.quest == null) {
        errors = errors.filter((e) => e.path !== '/quest');
      }
      if (errors.length) return { kind, record, errors };
    }
  }
  return null;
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

// The idempotency body hash is Python's canonical form:
// sha256(json.dumps(body, sort_keys=True)) over the json.loads
// payload (http_api.py). Hashing that exact string — rendered
// from the typed parse by pythonJsonDumpsSorted — keeps 1 and
// 1.0 (and 0 and -0.0, and arbitrary-precision ints) distinct,
// so a float-typed twin under one Idempotency-Key conflicts
// (409 payload_conflict) instead of replaying the cached first
// response, and a record written by the Python store replays
// here verbatim. An invented tagged encoding would also
// distinguish the twins in-process, but its hashes would never
// match a Python-written record.

export function createServiceServer({ repo, clock, registry, doc, mode = 'fake' }) {
  if (!['fake', 'serve'].includes(mode)) {
    throw new Error(`createServiceServer: unknown mode ${mode} (expected fake|serve)`);
  }
  const routes = buildRoutes(doc);
  const validator = new SchemaValidator(doc);
  // /__fake/* controls + request recording (fake mode only; serve
  // mode rejects every control call and records nothing).
  const fake = createFakeControl({ repo, mode, routes, validator, doc });

  // One validated wire image per expensive, caller-independent operation.
  // Never cache /work (session, deadlines, leases) or bypass authorization.
  const images = new Map();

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
      const form = body?.form;
      // NOT-1928 (quest design step 9): form=request is retired as a
      // creation path. A cross-leader message is not an objective; it
      // travels through the host's wake delivery and inbox. Refuse
      // explicitly here — before idempotency replay, so a replayed
      // submission (even under a pre-retirement key) never returns a
      // stored success — and store nothing: no objective, no event,
      // no misc entry. Pre-existing form=request rows stay readable;
      // nothing is migrated.
      if (form === 'request') {
        throw new ApiError(422, 'unsupported_form',
          'form=request is unsupported and retired: nothing was stored; deliver cross-leader messages through the host wake/inbox instead', 'form');
      }
      if (!scopes.includes('admin') && !scopes.includes(`write:${leader}`)) {
        if (scopes.includes(`request:${leader}`)) {
          throw new ApiError(403, 'forbidden', 'request tokens may not create objectives', 'form');
        }
        if (scopes.includes(`routine:${leader}`) && form !== 'routine') {
          throw new ApiError(403, 'forbidden', 'routine tokens may only create form=routine', 'form');
        }
      }
    }
    if (OBJECTIVE_OPS.has(route.opid)) {
      // HF-1 (NOT-1695): leader scope alone authenticates the write —
      // a token bound to no session may drive objective transitions,
      // and a leader caller may carry its chat as the optional opaque
      // `session` label in mutation JSON. raised_in is stamped once
      // on create and remains immutable for every caller. Scoped
      // service callbacks (signals/result tokens driving runEnd) may
      // not supply or change the label: their `session` field is
      // ignored here and never reaches the stored chat.
      if (body && typeof body === 'object' && 'raised_in' in body) {
        throw new ApiError(422, 'immutable_field',
          'raised_in is stamped by the service on create', 'raised_in');
      }
      const scopes = token.scopes ?? [];
      const leaderWrite = scopes.includes('admin')
        || (leader && scopes.includes(`write:${leader}`));
      const leaderScopedCreate = route.opid === 'createObjective' && leader
        && scopes.includes(`routine:${leader}`);
      if ((leaderWrite || leaderScopedCreate)
        && body && typeof body === 'object' && 'session' in body && body.session != null
        && !isValidSessionLabel(body.session)) {
        throw new ApiError(422, 'validation_failed',
          'session must be an opaque runtime:id label', '/session');
      }
    }

    if (['createObjective', 'updateObjective'].includes(route.opid)
        && body?.lead != null && !isValidSessionLabel(body.lead)) {
      throw new ApiError(422, 'validation_failed', 'lead must be a runtime:id label or null', 'lead');
    }
    const handler = registry.handler(route.opid);
    if (!handler) {
      throw new ApiError(501, 'not_implemented', `${route.opid} is not implemented yet`, null);
    }

    const isWrite = method !== 'GET';
    const idemKey = headers['idempotency-key'];
    // Hash the typed body (ctx.typedBody) in Python's canonical
    // dumps form: Python's boundary hash sees json.loads types,
    // so 1 vs 1.0 / 0 vs -0.0 / big ints are different payloads
    // under one Idempotency-Key, and Python-written records
    // replay (see the canonical-hash note above).
    const bodyHash = createHash('sha256').update(pythonJsonDumpsSorted(typedBody ?? body ?? {})).digest('hex');
    let idemScope = null;
    if (isWrite) {
      if (!idemKey) {
        throw new ApiError(422, 'idempotency_required', 'every write needs an Idempotency-Key', 'Idempotency-Key');
      }
      idemScope = `${token.id}|${method}|${pathname}|${idemKey}`;
      const existing = repo.getIdempotency(idemScope);
      if (existing) {
        if (existing.hash === bodyHash) {
          if (route.opid === 'gradeInterruptedAttempt') {
            // Freshness before any cached replay (NOT-1678): the
            // handler refuses a superseded attempt 409
            // not_latest_attempt even when a grade is stored, so a
            // same-key repeat of the original request must not be
            // rescued by the HTTP cache. A still-latest replay is
            // the durable grade marked replayed, never the first
            // response verbatim (replayed:false).
            const obj = params.id ? repo.getObjective(params.id) : null;
            const att = params.aid ? repo.getAttempt(params.aid) : null;
            // NOT-1930: mirror the handler's ordering before any
            // cached replay. On a closed objective the closed guard
            // precedes the latest-attempt check, so a superseded
            // attempt is the closed 422 (field status) — the cache
            // must not rescue it with the stored 200 grade (a new
            // key reaches the same handler refusal). A still-latest
            // attempt on a closed objective falls through to the
            // cached replay: the handler replays its durable grade
            // there, including a grade that itself closed it.
            if (obj && att && att.objective_id === obj.id) {
              const attempts = repo.listAttempts(obj.id);
              const isLatest = attempts.length > 0
                && attempts[attempts.length - 1].id === params.aid;
              if (['done', 'canceled'].includes(obj.status)) {
                if (!isLatest) {
                  throw new ApiError(422, 'validation_failed',
                    `objective is ${obj.status}`, 'status');
                }
              } else if (!isLatest) {
                throw new ApiError(409, 'not_latest_attempt',
                  `attempt ${params.aid} is not the latest attempt of ${obj.id}`, 'aid');
              }
            }
            const replayBody = structuredClone(existing.body);
            if (replayBody && typeof replayBody === 'object' && !Array.isArray(replayBody)) {
              replayBody.replayed = true;
            }
            return [existing.status, replayBody, {}];
          }
          return [existing.status, existing.body, {}];
        }
        throw new ApiError(409, 'payload_conflict',
          'Idempotency-Key was already used with a different body', 'Idempotency-Key');
      }
    }

    if (isWrite && IF_MATCH_REQUIRED_OPS.has(route.opid)) {
      // NOT-1689: a lead-bearing update performs its version
      // check as the handler's single conditional write (409
      // version_conflict on a lost race), so the boundary pre-check
      // stands down for exactly those writes.
      const leadConditional = (route.opid === 'updateQuest'
        || (mode === 'serve' && route.opid === 'updateObjective'))
        && body && typeof body === 'object' && 'lead' in body;
      const current = leadConditional ? null : resolveEntityVersion(repo, route.opid, params);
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

    const floatPaths = rawBody ? floatPathsFromJsonText(rawBody) : null;
    const ctx = { params, query, body, typedBody, rawBody, token, headers, mode, floatPaths };
    return dispatch(route, handler, ctx, isWrite, idemScope, bodyHash);
  }

  function dispatch(route, handler, ctx, isWrite, idemScope, bodyHash) {
    const { params: { l: leader }, query, headers } = ctx;
    const cacheable = mode === 'serve' && repo.readStamp
      && (route.opid === 'getBoard' || route.opid === 'listObjectives');
    const key = cacheable && JSON.stringify([leader, query, repo.readStamp()]);
    const cached = cacheable && images.get(route.opid);
    const now = cacheable && clock.nowIso();
    if (cached && cached.key === key && Date.parse(now) >= cached.from && Date.parse(now) < cached.until) {
      if (!cached.hasDueReview && cached.headers.ETag && headers['if-none-match'] === cached.headers.ETag) {
        return [304, null, cached.headers];
      }
      return [200, null, cached.headers, cached.encode(now)];
    }

    // NOT-1709 (P-05): a write runs inside one repository transaction
    // and its resulting object is validated against the operation's
    // response schema BEFORE commit. A success body that fails the
    // schema is a bad write, not a broken store: inside the
    // transaction it refuses 422 validation_failed and the atomic
    // rollback stores nothing (no row, no event, no revision move).
    // Every other record the write stores is judged the same way:
    // the stores are snapshotted before the handler runs and every
    // created/changed record is validated against its entity schema
    // before commit, so a side-effect row the response never carries
    // (createAttempt's Claims) cannot commit schema-invalid either.
    // Reads keep the frozen boundary: an invalid success body becomes
    // 503 store_unavailable carrying the schema path, exactly as in
    // Python. 304 carries no body schema and is exempt either way.
    const execute = () => {
      // activateImport is diff-checked like every other write:
      // staging does not schema-check every field it commits
      // (an imported objective's `reported` can stage cleanly),
      // so without this its entity rows could commit
      // schema-invalid. The handler's own refusals (staged
      // invalid_ids, state guards) still return through the
      // refusal path below and are not judged here; the
      // goal/quest id-pattern tolerance and the questless-
      // objective tolerance inside firstInvalidChangedStoredRecord
      // keep external import ids (mara/GA/QA) and parity R37's
      // questless given-state committable.
      const beforeStored = isWrite ? snapshotStoredRecords(repo) : null;
      let result;
      try {
        result = handler(ctx);
      } catch (err) {
        if (err instanceof ApiError) return [err.status, err.body(), {}, err];
        if (err && err.apiStatus) {
          const refusal = new ApiError(err.apiStatus, err.apiCode, err.message, err.apiField ?? null);
          return [refusal.status, refusal.body(), {}, refusal];
        }
        throw err;
      }
      const [status, respBody, outHeaders] = result;
      const respSchema = route.operation.responses?.[String(status)]
        ?.content?.['application/json']?.schema;
      if (respSchema !== undefined && status !== 304) {
        const errors = validator.validate(respBody, respSchema);
        if (errors.length) {
          const e = errors[0];
          if (isWrite && status < 400) {
            throw new ApiError(422, 'validation_failed',
              `invalid ${mode} response at ${e.path}: ${e.message}`, e.path);
          }
          throw new ApiError(503, 'store_unavailable',
            `${mode} produced invalid response at ${e.path}: ${e.message}`, e.path);
        }
      }
      if (isWrite && status < 400 && beforeStored) {
        const bad = firstInvalidChangedStoredRecord(repo, beforeStored, validator, {
          tolerateQuestlessObjective: route.opid === 'activateImport',
        });
        if (bad) {
          const e = bad.errors[0];
          throw new ApiError(422, 'validation_failed',
            `invalid stored ${bad.kind} at ${e.path}: ${e.message}`, e.path);
        }
      }
      return [status, respBody, outHeaders ?? {}];
    };
    // A handler refusal (ApiError) is returned through the
    // transaction, not thrown inside it: handlers deliberately
    // persist cleanup writes before refusing (an expired attempt is
    // marked failed, ended claims are purged, then the request is
    // refused), and those writes commit exactly as they did when
    // the handler ran unwrapped. Only the schema refusals above —
    // raised by this boundary, not the handler — roll back. The
    // deferred refusal is rethrown after commit, before any
    // idempotency store.
    const [status, respBody, outHeaders, refusal] = (isWrite && typeof repo.atomic === 'function')
      ? repo.atomic(execute)
      : execute();
    if (refusal) throw refusal;
    if (status < 400 && idemScope) {
      repo.putIdempotency(idemScope, {
        hash: bodyHash, status, body: structuredClone(respBody),
      });
    }
    if (cacheable && status === 200) {
      const raw = Buffer.from(stringifyPreservingPythonFloats(respBody));
      const entry = { key, headers: outHeaders ?? {}, from: -Infinity, until: Infinity, encode: () => raw };
      if (route.opid === 'getBoard') {
        // generated_at is the second top-level field. Keep the large
        // suffix as bytes, and regenerate only the small header on hits.
        const prefix = '{"schema":"quest-board-snapshot/1","generated_at":';
        const start = prefix + JSON.stringify(respBody.generated_at);
        if (!raw.subarray(0, start.length).equals(Buffer.from(start))) return [status, respBody, outHeaders];
        const suffix = raw.subarray(start.length);
        entry.encode = (iso) => [Buffer.from(prefix + JSON.stringify(iso)), suffix];
        entry.from = Date.parse(now);
        entry.until = ctx.nextSignalChange;
        entry.hasDueReview = ctx.hasDueReview;
      }
      images.set(route.opid, entry);
      return [status, respBody, entry.headers, raw];
    }
    return [status, respBody, outHeaders ?? {}];
  }

  const server = createServer((req, res) => {
    const send = (status, body, outHeaders = {}, encoded) => {
      // Preserving serializer: a response carrying BigInt or
      // PythonFloat values (staged imports, objective extras)
      // must reach the wire exact, not throw or round.
      const raw = encoded ?? (body == null ? '' : (stringifyPreservingPythonFloats(body) ?? 'null'));
      res.writeHead(status, {
        'Content-Type': 'application/json',
        'Content-Length': Array.isArray(raw) ? raw[0].length + raw[1].length : Buffer.byteLength(raw),
        ...outHeaders,
      });
      if (Array.isArray(raw)) res.write(raw[0]);
      res.end(Array.isArray(raw) ? raw[1] : raw);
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
        const rawBody = Buffer.concat(chunks).toString('utf8');
        const hasBody = rawBody.length > 0;
        const parseBody = () => {
          if (!hasBody) return {};
          try {
            const parsed = parseJsonText(rawBody);
            return (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : { _value: parsed };
          } catch {
            throw new ApiError(422, 'validation_failed', 'request body is not valid JSON', '/');
          }
        };
        // Typed shadow parse: identical grammar, but float
        // literals stay Python floats (1.0, -0.0, 1e2) instead
        // of collapsing to JS numbers, and big ints stay exact
        // as BigInt. Handlers read the plain body; the typed
        // body drives import staging (so staged values keep
        // their wire types beyond original_bytes) and the
        // idempotency hash. If the typed parser ever disagrees
        // with JSON.parse the plain body is the fallback,
        // never a new refusal.
        let typedBody = body;
        const parseTypedBody = () => {
          if (!hasBody) return body;
          try {
            const typed = parsePythonJson(rawBody);
            return (typed && typeof typed === 'object' && !Array.isArray(typed)) ? typed : { _value: typed };
          } catch { return body; }
        };

        // Fake controls: dispatched before routing/auth, and a
        // successful control call is never request-recorded (an
        // ApiError refusal is, with the dispatch body still {} —
        // Python parity). Serve mode rejects every control call
        // before its body is read/parsed, as in Python
        // (_fake_control checks mode before _read_body), so a
        // malformed serve-mode body is 404, not 422.
        if (pathname.startsWith('/__fake/')) {
          // Typed parse, as Python's _read_body (json.loads): fake
          // state seeding and scripted response bodies keep Python
          // number types (big ints exact, 1.0/-0.0 floats), so a
          // seeded import payload never rounds through JSON.parse.
          // A typed-parse failure falls back to the plain parse,
          // which raises the same 422 as before.
          let fakeBody = {};
          if (mode === 'fake' && ['PUT', 'POST', 'DELETE'].includes(method)) {
            try {
              const typed = parsePythonJson(rawBody);
              fakeBody = (typed && typeof typed === 'object' && !Array.isArray(typed)) ? typed : { _value: typed };
            } catch { fakeBody = parseBody(); }
          }
          const [status, respBody] = fake.handle(method, pathname, fakeBody);
          send(status, respBody);
          return;
        }

        if (method !== 'GET' || hasBody) {
          body = parseBody();
          typedBody = parseTypedBody();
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
        const [status, respBody, outHeaders, encoded] = serveRoute(route, params, query, headers, body, method, pathname, typedBody, rawBody);
        // Python _dispatch records the response body for a
        // successful GET and the (original) request body otherwise
        // (`body if command == "GET" else _last_body`); refusals
        // below record the request body.
        fake.record({
          method, path: pathname, query, headers,
          body: method === 'GET' ? respBody : body,
          status, operationId: opid,
        });
        send(status, status === 304 ? null : respBody, outHeaders, encoded);
      } catch (err) {
        if (err instanceof ApiError) {
          fake.record({ method, path: pathname, query, headers, body, status: err.status, operationId: opid });
          send(err.status, err.body());
        } else {
          // An unhandled failure is still a dispatched request:
          // record it (503) before answering, as the Python fake's
          // error path does.
          fake.record({ method, path: pathname, query, headers, body, status: 503, operationId: opid });
          if (process.env.QUEST_SERVICE_DEBUG) console.error(err);
          send(503, { code: 'store_unavailable', message: String(err?.message ?? err), field: null });
        }
      }
    });
  });

  // Build only the largest leader's two caller-independent projections
  // before listening. Use the same handler and schema checks as a miss.
  // No synthetic credentials or network requests, and no periodic work.
  server.warmReads = () => {
    if (mode !== 'serve') return;
    const leader = repo.largestLeader?.();
    if (!leader) return;
    for (const opid of ['getBoard', 'listObjectives']) {
      const route = routes.find((r) => r.opid === opid && r.method === 'GET');
      if (!route) continue;
      try {
        dispatch(route, registry.handler(opid), {
          params: { l: leader }, query: {}, headers: {}, mode,
        }, false, null, null);
      } catch {
        // A malformed projection must not prevent unrelated operations
        // from starting. Normal requests retry and report the error.
        console.warn('quest-service: could not warm %s', opid);
      }
    }
  };
  server.repo = repo;
  server.clock = clock;
  server.mode = mode;
  server.registry = registry;
  server.fakeControl = fake;
  server.fakeRequests = fake.requests;
  server.fake_requests = fake.requests;
  server.fakeScripts = fake.scripts;
  server.fake_scripts = fake.scripts;
  server.serveHandler = (opid) => registry.handler(opid);
  return server;
}

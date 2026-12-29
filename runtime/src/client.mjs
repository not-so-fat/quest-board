// Typed client for the quest service. Port of src/quest_service/client.py:
// one method per OpenAPI operationId (plus Python-style snake_case
// aliases), wire-identical request construction — raw path-segment
// interpolation (entity ids contain slashes, e.g. mara/O1), Python
// query encoding (urlencode quote_plus for objectives, quote with
// safe='/' for claims), Content-Type on every request, Authorization
// from token/token-file/env sources, an auto-generated uuid-hex
// Idempotency-Key on every non-GET, and If-Match only when an
// expected version is passed. The fetch transport is injectable so
// tests can replay recorded responses and capture requests.

import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { mergeObjects, objectGet, parsePythonJson, pythonJsonDumps } from './python-json.mjs';

export class QuestApiError extends Error {
  constructor(status, code, message, field = null) {
    super(message);
    this.name = 'QuestApiError';
    this.status = status;
    this.code = code;
    this.message = message;
    this.field = field ?? null;
  }
}

export class QuestTransportError extends Error {
  constructor(message) {
    super(message);
    this.name = 'QuestTransportError';
    this.transport = true;
  }
}

// Python's client wraps OSError as QuestTransportError(str(exc)), whose
// text is `[Errno N] strerror` from the C library. Reproduce that shape
// for the errno values Node surfaces by code, per platform, so the CLI's
// unavailable-service stderr matches cli.py byte for byte.
const OS_ERROR_BY_CODE = {
  darwin: {
    ECONNREFUSED: [61, 'Connection refused'],
    ECONNRESET: [54, 'Connection reset by peer'],
    ECONNABORTED: [53, 'Software caused connection abort'],
    ETIMEDOUT: [60, 'Connection timed out'],
    EHOSTUNREACH: [65, 'No route to host'],
    ENETUNREACH: [51, 'Network is unreachable'],
    EPIPE: [32, 'Broken pipe'],
    EADDRNOTAVAIL: [49, 'Cannot assign requested address'],
    ENOTFOUND: [8, 'nodename nor servname provided, or not known'],
  },
  linux: {
    ECONNREFUSED: [111, 'Connection refused'],
    ECONNRESET: [104, 'Connection reset by peer'],
    ECONNABORTED: [103, 'Software caused connection abort'],
    ETIMEDOUT: [110, 'Connection timed out'],
    EHOSTUNREACH: [113, 'No route to host'],
    ENETUNREACH: [101, 'Network is unreachable'],
    EPIPE: [32, 'Broken pipe'],
    EADDRNOTAVAIL: [99, 'Cannot assign requested address'],
    ENOTFOUND: [-2, 'Name or service not known'],
  },
};

function pythonTransportMessage(err) {
  const code = err?.cause?.code ?? err?.code;
  const table = OS_ERROR_BY_CODE[process.platform];
  if (code && table && table[code]) {
    const [errno, strerror] = table[code];
    return `[Errno ${errno}] ${strerror}`;
  }
  return null;
}

// urllib.parse.quote_plus: space -> '+', '/' -> '%2F'.
function quotePlus(value) {
  return encodeURIComponent(String(value))
    .replaceAll('%20', '+')
    .replace(/\*/g, '%2A').replace(/!/g, '%21').replace(/'/g, '%27').replace(/\(/g, '%28').replace(/\)/g, '%29');
}

// urllib.parse.quote with safe='/': space -> '%20', slash kept.
function quote(value) {
  return encodeURIComponent(String(value))
    .replace(/\*/g, '%2A').replace(/!/g, '%21').replace(/'/g, '%27').replace(/\(/g, '%28').replace(/\)/g, '%29')
    .replaceAll('%2F', '/');
}

function parseBaseUrl(baseUrl) {
  let raw = String(baseUrl ?? 'http://127.0.0.1:8765');
  if (!raw.includes('://')) raw = `http://${raw}`;
  const m = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/([^/]*)(.*)$/.exec(raw);
  if (!m) return { scheme: 'http', hostPort: '127.0.0.1:8765', prefix: '' };
  const scheme = m[1].toLowerCase();
  const authority = m[2].split('@').pop() || '127.0.0.1';
  const prefix = (m[3] || '').replace(/\/+$/, '');
  let host;
  let port = 8765;
  if (authority.startsWith('[')) {
    const end = authority.indexOf(']');
    host = authority.slice(0, end + 1) || '[::1]';
    const rest = authority.slice(end + 1);
    if (rest.startsWith(':') && /^\d+$/.test(rest.slice(1))) port = Number(rest.slice(1));
  } else {
    const idx = authority.lastIndexOf(':');
    if (idx > 0 && /^\d+$/.test(authority.slice(idx + 1))) {
      host = authority.slice(0, idx) || '127.0.0.1';
      port = Number(authority.slice(idx + 1));
    } else {
      host = authority || '127.0.0.1';
    }
  }
  return { scheme, hostPort: `${host}:${port}`, prefix };
}

function headerValue(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === 'function') return headers.get(name);
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v;
  }
  return null;
}

// Default transport: node:http(s), mirroring http.client in client.py
// (plain HTTP to any port, raw path preserved, no redirect chasing).
// fetch is avoided as the default because its WHATWG port list
// rejects otherwise-valid service ports as 'bad port'.
function defaultTransport(url, init = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const parsed = new URL(url);
    const afterScheme = url.slice(url.indexOf('://') + 3);
    const slash = afterScheme.indexOf('/');
    const rawPath = slash >= 0 ? afterScheme.slice(slash) : '/';
    const lib = parsed.protocol === 'https:' ? httpsRequest : httpRequest;
    const req = lib({
      protocol: parsed.protocol,
      hostname: parsed.hostname,
      port: parsed.port ? Number(parsed.port) : 80,
      method: init.method ?? 'GET',
      path: rawPath,
      headers: init.headers ?? {},
      signal: init.signal,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolvePromise({
          status: res.statusCode,
          headers: res.headers,
          text: async () => text,
        });
      });
    });
    req.on('error', rejectPromise);
    if (init.body != null) req.write(init.body);
    req.end();
  });
}

export class QuestClient {
  // Python: QuestClient(base_url, token=..., token_file=..., timeout=10).
  // token_file content is plain text, stripped, and overwrites token.
  constructor(baseUrl, { token = null, tokenFile = null, token_file = null,
    timeout = 10, fetchImpl = null, timeoutMs = null } = {}) {
    const parsed = parseBaseUrl(baseUrl);
    this.scheme = parsed.scheme;
    this.hostPort = parsed.hostPort;
    this.prefix = parsed.prefix;
    const file = tokenFile ?? token_file;
    if (file) {
      try {
        token = readFileSync(file, 'utf8').trim();
      } catch (err) {
        const wrapped = new Error(err.message);
        wrapped.tokenFileRead = true;
        wrapped.tokenFile = file;
        throw wrapped;
      }
    }
    this.token = token || null;
    this.timeoutMs = timeoutMs ?? timeout * 1000;
    this.fetchImpl = fetchImpl ?? defaultTransport;
    this.lastEtag = null;
    this.last_etag = null;
  }

  async _request(method, path, body = null, idempotencyKey = null,
    expectedVersion = null, extraHeaders = null) {
    const headers = { 'Content-Type': 'application/json' };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    if (method !== 'GET') {
      headers['Idempotency-Key'] = idempotencyKey || randomUUID().replaceAll('-', '');
    }
    if (expectedVersion != null) headers['If-Match'] = String(expectedVersion);
    if (extraHeaders) Object.assign(headers, extraHeaders);

    const url = `${this.scheme}://${this.hostPort}${this.prefix}${path}`;
    let res;
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller && this.timeoutMs > 0
      ? setTimeout(() => controller.abort(), this.timeoutMs) : null;
    try {
      const init = {
        method,
        headers,
        // Wire bytes are Python json.dumps(body) (client.py): default
        // separators and ASCII escaping, not compact JSON.stringify.
        body: body == null ? undefined : pythonJsonDumps(body),
      };
      if (controller) init.signal = controller.signal;
      res = await this.fetchImpl(url, init);
    } catch (err) {
      const msg = pythonTransportMessage(err) ?? err?.cause?.message ?? err?.message ?? String(err);
      throw new QuestTransportError(msg);
    } finally {
      if (timer) clearTimeout(timer);
    }
    this.lastEtag = headerValue(res.headers, 'ETag');
    this.last_etag = this.lastEtag;
    if (res.status === 304) return null;
    let raw = '';
    if (typeof res.text === 'function') raw = await res.text();
    else if (res.body != null) raw = typeof res.body === 'string' ? res.body : JSON.stringify(res.body);
    let parsed = {};
    if (raw) {
      // Python json.loads: 1.0 stays a float so CLI stdout spells it
      // 1.0 (see parsePythonJson), while 1 stays an int.
      try { parsed = parsePythonJson(raw); } catch { parsed = { raw }; }
    }
    if (res.status >= 400) {
      throw new QuestApiError(
        res.status,
        objectGet(parsed, 'code') ?? 'unknown',
        objectGet(parsed, 'message') ?? (raw || `HTTP ${res.status}`),
        objectGet(parsed, 'field') ?? null,
      );
    }
    return parsed;
  }

  _body(body, kw) {
    // Python {**body, **kw}: ordered entries survive the merge, so
    // integer-like keys keep their insertion order on the wire.
    if (kw) return mergeObjects(body ?? {}, kw);
    return body ?? {};
  }

  // -- reads
  listGoals(leader) { return this._request('GET', `/v1/leaders/${leader}/goals`); }
  listQuests(leader) { return this._request('GET', `/v1/leaders/${leader}/quests`); }
  listObjectives(leader, status = null, quest = null) {
    const q = [];
    if (status) q.push(`status=${quotePlus(status)}`);
    if (quest) q.push(`quest=${quotePlus(quest)}`);
    const suffix = q.length ? `?${q.join('&')}` : '';
    return this._request('GET', `/v1/leaders/${leader}/objectives${suffix}`);
  }
  getObjective(leader, objectiveId) {
    return this._request('GET', `/v1/leaders/${leader}/objectives/${objectiveId}`);
  }
  getObjectiveContext(leader, objectiveId) {
    return this._request('GET', `/v1/leaders/${leader}/objectives/${objectiveId}/context`);
  }
  getWork(leader) { return this._request('GET', `/v1/leaders/${leader}/work`); }
  getAsks(leader) { return this._request('GET', `/v1/leaders/${leader}/asks`); }
  getBoard(leader, ifNoneMatch = null) {
    const headers = {};
    if (ifNoneMatch) headers['If-None-Match'] = ifNoneMatch;
    return this._request('GET', `/v1/leaders/${leader}/board`, null, null, null, headers);
  }
  listClaims(key = null) {
    const suffix = key ? `?key=${quote(key)}` : '';
    return this._request('GET', `/v1/claims${suffix}`);
  }
  getRunResult(run) { return this._request('GET', `/v1/runs/${run}/result`); }
  listEvents(after = null) {
    // Python f"?after={int(after)}": BigInt flags stay exact.
    const suffix = after != null
      ? `?after=${typeof after === 'bigint' ? String(after) : Math.trunc(Number(after))}` : '';
    return this._request('GET', `/v1/events${suffix}`);
  }

  // -- objective writes
  _obj(leader, oid) { return `/v1/leaders/${leader}/objectives/${oid}`; }
  createObjective(leader, body = null, idempotencyKey = null, expectedVersion = null, kw = null) {
    return this._request('POST', `/v1/leaders/${leader}/objectives`, this._body(body, kw), idempotencyKey, expectedVersion);
  }
  updateObjective(leader, objectiveId, body = null, idempotencyKey = null, expectedVersion = null, kw = null) {
    return this._request('POST', `${this._obj(leader, objectiveId)}/update`, this._body(body, kw), idempotencyKey, expectedVersion);
  }
  addEvidence(leader, objectiveId, body = null, idempotencyKey = null, expectedVersion = null, kw = null) {
    return this._request('POST', `${this._obj(leader, objectiveId)}/evidence`, this._body(body, kw), idempotencyKey, expectedVersion);
  }
  askObjective(leader, objectiveId, body = null, idempotencyKey = null, expectedVersion = null, kw = null) {
    return this._request('POST', `${this._obj(leader, objectiveId)}/ask`, this._body(body, kw), idempotencyKey, expectedVersion);
  }
  answerObjective(leader, objectiveId, body = null, idempotencyKey = null, expectedVersion = null, kw = null) {
    return this._request('POST', `${this._obj(leader, objectiveId)}/answer`, this._body(body, kw), idempotencyKey, expectedVersion);
  }
  reportObjective(leader, objectiveId, body = null, idempotencyKey = null, expectedVersion = null, kw = null) {
    return this._request('POST', `${this._obj(leader, objectiveId)}/reported`, this._body(body, kw), idempotencyKey, expectedVersion);
  }
  holdObjective(leader, objectiveId, body = null, idempotencyKey = null, expectedVersion = null, kw = null) {
    return this._request('POST', `${this._obj(leader, objectiveId)}/hold`, this._body(body, kw), idempotencyKey, expectedVersion);
  }
  resumeObjective(leader, objectiveId, body = null, idempotencyKey = null, expectedVersion = null, kw = null) {
    return this._request('POST', `${this._obj(leader, objectiveId)}/resume`, this._body(body, kw), idempotencyKey, expectedVersion);
  }
  handoverObjective(leader, objectiveId, body = null, idempotencyKey = null, expectedVersion = null, kw = null) {
    return this._request('POST', `${this._obj(leader, objectiveId)}/handover`, this._body(body, kw), idempotencyKey, expectedVersion);
  }
  acceptObjective(leader, objectiveId, body = null, idempotencyKey = null, expectedVersion = null, kw = null) {
    return this._request('POST', `${this._obj(leader, objectiveId)}/accept`, this._body(body, kw), idempotencyKey, expectedVersion);
  }
  claimObjective(leader, objectiveId, body = null, idempotencyKey = null, expectedVersion = null, kw = null) {
    return this._request('POST', `${this._obj(leader, objectiveId)}/claim`, this._body(body, kw), idempotencyKey, expectedVersion);
  }
  createAttempt(leader, objectiveId, body = null, idempotencyKey = null, expectedVersion = null, kw = null) {
    return this._request('POST', `${this._obj(leader, objectiveId)}/attempts`, this._body(body, kw), idempotencyKey, expectedVersion);
  }
  _attempt(leader, objectiveId, attemptId, action, body, idempotencyKey, expectedVersion, kw) {
    return this._request('POST', `${this._obj(leader, objectiveId)}/attempts/${attemptId}/${action}`,
      this._body(body, kw), idempotencyKey, expectedVersion);
  }
  acceptAttempt(leader, objectiveId, attemptId, body = null, idempotencyKey = null, expectedVersion = null, kw = null) {
    return this._attempt(leader, objectiveId, attemptId, 'accept', body, idempotencyKey, expectedVersion, kw);
  }
  uncertainAttempt(leader, objectiveId, attemptId, body = null, idempotencyKey = null, expectedVersion = null, kw = null) {
    return this._attempt(leader, objectiveId, attemptId, 'uncertain', body, idempotencyKey, expectedVersion, kw);
  }
  failAttempt(leader, objectiveId, attemptId, body = null, idempotencyKey = null, expectedVersion = null, kw = null) {
    return this._attempt(leader, objectiveId, attemptId, 'fail', body, idempotencyKey, expectedVersion, kw);
  }
  completeAttempt(leader, objectiveId, attemptId, body = null, idempotencyKey = null, expectedVersion = null, kw = null) {
    return this._attempt(leader, objectiveId, attemptId, 'complete', body, idempotencyKey, expectedVersion, kw);
  }
  reconcileAttempt(leader, objectiveId, attemptId, body = null, idempotencyKey = null, expectedVersion = null, kw = null) {
    return this._attempt(leader, objectiveId, attemptId, 'reconcile', body, idempotencyKey, expectedVersion, kw);
  }
  runEnd(leader, objectiveId, body = null, idempotencyKey = null, expectedVersion = null, kw = null) {
    return this._request('POST', `${this._obj(leader, objectiveId)}/run-end`, this._body(body, kw), idempotencyKey, expectedVersion);
  }
  recordObjective(leader, objectiveId, body = null, idempotencyKey = null, expectedVersion = null, kw = null) {
    return this._request('POST', `${this._obj(leader, objectiveId)}/record`, this._body(body, kw), idempotencyKey, expectedVersion);
  }
  gradeInterruptedAttempt(leader, objectiveId, attemptId, body = null, idempotencyKey = null, expectedVersion = null, kw = null) {
    return this._request('POST', `${this._obj(leader, objectiveId)}/attempts/${attemptId}/grade-interrupted`, this._body(body, kw), idempotencyKey, expectedVersion);
  }

  // -- results
  submitResult(run, result, idempotencyKey = null, expectedVersion = null) {
    return this._request('POST', `/v1/runs/${run}/result`, result, idempotencyKey, expectedVersion);
  }

  // -- goals / quests / focus
  createQuest(leader, body = null, idempotencyKey = null, expectedVersion = null, kw = null) {
    return this._request('POST', `/v1/leaders/${leader}/quests`, this._body(body, kw), idempotencyKey, expectedVersion);
  }
  updateQuest(leader, questId, body = null, idempotencyKey = null, expectedVersion = null, kw = null) {
    return this._request('POST', `/v1/leaders/${leader}/quests/${questId}/update`, this._body(body, kw), idempotencyKey, expectedVersion);
  }
  closeQuest(leader, questId, body = null, idempotencyKey = null, expectedVersion = null, kw = null) {
    return this._request('POST', `/v1/leaders/${leader}/quests/${questId}/close`, this._body(body, kw), idempotencyKey, expectedVersion);
  }
  createGoal(leader, body = null, idempotencyKey = null, expectedVersion = null, kw = null) {
    return this._request('POST', `/v1/leaders/${leader}/goals`, this._body(body, kw), idempotencyKey, expectedVersion);
  }
  changeGoal(leader, goalId, body = null, idempotencyKey = null, expectedVersion = null, kw = null) {
    return this._request('POST', `/v1/leaders/${leader}/goals/${goalId}/change`, this._body(body, kw), idempotencyKey, expectedVersion);
  }
  setFocus(leader, body = null, idempotencyKey = null, expectedVersion = null, kw = null) {
    return this._request('PUT', `/v1/leaders/${leader}/focus`, this._body(body, kw), idempotencyKey, expectedVersion);
  }

  // -- box facts
  putSignal(kind, key, body = null, idempotencyKey = null, expectedVersion = null, kw = null) {
    return this._request('PUT', `/v1/signals/${kind}/${key}`, this._body(body, kw), idempotencyKey, expectedVersion);
  }
  putAutoStart(body = null, idempotencyKey = null, expectedVersion = null, kw = null) {
    return this._request('PUT', '/v1/auto-start', this._body(body, kw), idempotencyKey, expectedVersion);
  }

  // -- admin
  createToken(body = null, idempotencyKey = null, expectedVersion = null, kw = null) {
    return this._request('POST', '/v1/tokens', this._body(body, kw), idempotencyKey, expectedVersion);
  }
  deleteToken(tokenId, idempotencyKey = null) {
    return this._request('DELETE', `/v1/tokens/${tokenId}`, null, idempotencyKey);
  }
  createImport(body = null, idempotencyKey = null, expectedVersion = null, kw = null) {
    return this._request('POST', '/v1/imports', this._body(body, kw), idempotencyKey, expectedVersion);
  }
  updateImport(importId, body = null, idempotencyKey = null, expectedVersion = null, kw = null) {
    return this._request('PUT', `/v1/imports/${importId}`, this._body(body, kw), idempotencyKey, expectedVersion);
  }
  getImport(importId) { return this._request('GET', `/v1/imports/${importId}`); }
  activateImport(importId, body = null, idempotencyKey = null, expectedVersion = null, kw = null) {
    return this._request('POST', `/v1/imports/${importId}/activate`, this._body(body, kw), idempotencyKey, expectedVersion);
  }
  abortImport(importId, body = null, idempotencyKey = null, expectedVersion = null, kw = null) {
    return this._request('POST', `/v1/imports/${importId}/abort`, this._body(body, kw), idempotencyKey, expectedVersion);
  }

  // -- scheduled routines
  createRoutine(leader, body = null, idempotencyKey = null, expectedVersion = null, kw = null) {
    return this._request('POST', `/v1/leaders/${leader}/routines`, this._body(body, kw), idempotencyKey, expectedVersion);
  }
  listRoutines(leader) { return this._request('GET', `/v1/leaders/${leader}/routines`); }
  pauseRoutine(leader, routineId, body = null, idempotencyKey = null, expectedVersion = null, kw = null) {
    return this._request('POST', `/v1/leaders/${leader}/routines/${routineId}/pause`, this._body(body, kw), idempotencyKey, expectedVersion);
  }
  resumeRoutine(leader, routineId, body = null, idempotencyKey = null, expectedVersion = null, kw = null) {
    return this._request('POST', `/v1/leaders/${leader}/routines/${routineId}/resume`, this._body(body, kw), idempotencyKey, expectedVersion);
  }
  fireRoutine(leader, routineId, body = null, idempotencyKey = null, expectedVersion = null, kw = null) {
    return this._request('POST', `/v1/leaders/${leader}/routines/${routineId}/fire`, this._body(body, kw), idempotencyKey, expectedVersion);
  }
  tickRoutines(leader, body = null, idempotencyKey = null, expectedVersion = null, kw = null) {
    return this._request('POST', `/v1/leaders/${leader}/routines/tick`, this._body(body, kw), idempotencyKey, expectedVersion);
  }
}

// Python-style snake_case aliases, as on QuestClient in client.py.
const SNAKE_ALIASES = {
  list_goals: 'listGoals', list_quests: 'listQuests', list_objectives: 'listObjectives',
  get_objective: 'getObjective', get_objective_context: 'getObjectiveContext',
  get_work: 'getWork', get_asks: 'getAsks', get_board: 'getBoard',
  list_claims: 'listClaims', get_run_result: 'getRunResult', list_events: 'listEvents',
  create_objective: 'createObjective', update_objective: 'updateObjective',
  add_evidence: 'addEvidence', ask_objective: 'askObjective', answer_objective: 'answerObjective',
  report_objective: 'reportObjective', hold_objective: 'holdObjective', resume_objective: 'resumeObjective',
  handover_objective: 'handoverObjective', accept_objective: 'acceptObjective',
  claim_objective: 'claimObjective', create_attempt: 'createAttempt',
  accept_attempt: 'acceptAttempt', uncertain_attempt: 'uncertainAttempt',
  fail_attempt: 'failAttempt', complete_attempt: 'completeAttempt',
  reconcile_attempt: 'reconcileAttempt', run_end: 'runEnd', record_objective: 'recordObjective',
  grade_interrupted_attempt: 'gradeInterruptedAttempt',
  submit_result: 'submitResult', create_quest: 'createQuest', update_quest: 'updateQuest',
  close_quest: 'closeQuest', create_goal: 'createGoal', change_goal: 'changeGoal',
  set_focus: 'setFocus', put_signal: 'putSignal', put_auto_start: 'putAutoStart',
  create_token: 'createToken', delete_token: 'deleteToken', create_import: 'createImport',
  update_import: 'updateImport', get_import: 'getImport', activate_import: 'activateImport',
  abort_import: 'abortImport', create_routine: 'createRoutine', list_routines: 'listRoutines',
  pause_routine: 'pauseRoutine', resume_routine: 'resumeRoutine', fire_routine: 'fireRoutine',
  tick_routines: 'tickRoutines',
};
for (const [alias, canonical] of Object.entries(SNAKE_ALIASES)) {
  QuestClient.prototype[alias] = function legacyAlias(...args) {
    return this[canonical](...args);
  };
}

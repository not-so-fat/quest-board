// `quest` thin HTTP client CLI and `quest-service serve|fake`
// commands. Port of the cli.py contract subset frozen by NOT-1650:
// exit codes 0 ok / 1 refused (documented service error, JSON on
// stdout) / 2 error (transport failure, unreadable input, bad
// usage; diagnostics on stderr). `result submit --check` validates
// offline against schema/agent-result-1.schema.json.

import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseJsonText, stringifyJson } from './wireJson.mjs';

const here = dirname(fileURLToPath(import.meta.url));
export const RESULT_SCHEMA_PATH = resolve(here, '../../schema/agent-result-1.schema.json');

const BODY_ATTRS = {
  form: 'form', title: 'title', ask: 'ask', body: 'body', body_text: 'body', to: 'to',
  source: 'source', state: 'state', goal: 'goal_id', summary: 'summary',
  done_when: 'done_when', 'done-when': 'done_when', by: 'by', label: 'label', why: 'why',
  priority: 'priority', review_date: 'review_date', 'review-date': 'review_date', banner: 'banner',
  color: 'color', session: 'session', run: 'run', key: 'key', kind: 'kind',
  quest: 'quest', check_by: 'check_by', 'check-by': 'check_by', status: 'status',
  schedule: 'schedule', timezone: 'timezone', instructions: 'instructions',
};

const VALUE_FLAGS = new Set([
  'base-url', 'token', 'token-file', 'leader', 'id', 'aid', 'run',
  'if-match', 'idempotency-key', 'status', 'quest', 'key', 'after',
  'signal-kind', 'input', 'host', 'port', 'fixtures', 'db', 'out', 'token-run',
  ...Object.keys(BODY_ATTRS),
]);
// Python parser types these flags int (cli.py: --priority, --if-match
// in _add_common, --after on events list); values must reach the
// service as JSON numbers, and a non-integer is a usage error (2).
const INT_FLAGS = new Set(['priority', 'if-match', 'after']);
const BOOL_FLAGS = new Set(['json', 'check', 'enabled', 'hosted-scheduler', 'wake', 'skip']);
const LIST_FLAGS = new Set(['focus', 'scope', 'set']);

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) { positionals.push(arg); continue; }
    const name = arg.slice(2);
    if (BOOL_FLAGS.has(name)) { flags[name] = true; continue; }
    if (VALUE_FLAGS.has(name) || LIST_FLAGS.has(name)) {
      const value = argv[i + 1];
      if (value == null || value.startsWith('--')) throw new Error(`argument --${name}: expected one argument`);
      i += 1;
      if (INT_FLAGS.has(name)) {
        // Python argparse int is arbitrary precision; parse the
        // lexeme wire-faithfully so integers beyond
        // Number.MAX_SAFE_INTEGER keep their exact digits (BigInt)
        // instead of collapsing to a neighbouring Number. Python's
        // int() also accepts a leading '+', leading zeros and
        // single underscores between digits (+1, 01, 1_0), none of
        // which JSON accepts, so normalize to the canonical JSON
        // integer lexeme first, then parseJsonText preserves any
        // unsafe magnitude exactly.
        const trimmed = value.trim();
        const m = /^([+-]?)(\d(?:_?\d)*)$/.exec(trimmed);
        if (!m) throw new Error(`argument --${name}: invalid int value: '${value}'`);
        const digits = m[2].replace(/_/g, '').replace(/^0+(?=\d)/, '');
        const canonical = m[1] === '-' && digits !== '0' ? `-${digits}` : digits;
        flags[name] = parseJsonText(canonical);
      } else if (LIST_FLAGS.has(name)) (flags[name] ??= []).push(value);
      else flags[name] = value;
      continue;
    }
    throw new Error(`unrecognized arguments: --${name}`);
  }
  return { positionals, flags };
}

// --set values are parsed with json.loads in Python and dumped
// back, so a float lexeme (effort=1.0) stays a float on the wire
// and nested floats keep their type. A JS Number cannot tell 1.0
// from 1, so collectBody records the raw JSON segment of every
// successfully parsed --set value under a symbol key (invisible
// to JSON serialization of the body as a whole, to Object.keys
// and to structuredClone) and stringifyWireBody splices those
// segments verbatim — exactly the text Python's json.loads would
// have re-dumped with the wire type intact. A segment Python
// would also accept (duplicate keys inside the value included)
// reaches the server raw, where json semantics apply there too.
export const RAW_SET_SEGMENTS = Symbol('questRawSetSegments');

function stringifyWireBody(body) {
  const segments = body?.[RAW_SET_SEGMENTS];
  if (!segments) return stringifyJson(body);
  const parts = [];
  for (const key of Object.keys(body)) {
    const value = body[key];
    // hasOwn, not a plain read: a key like "toString" must only
    // splice a segment this CLI recorded for it, never an
    // inherited Object.prototype property.
    if (Object.hasOwn(segments, key)) parts.push(`${JSON.stringify(key)}:${segments[key]}`);
    else if (value !== undefined) parts.push(`${JSON.stringify(key)}:${stringifyJson(value)}`);
  }
  return `{${parts.join(',')}}`;
}

function collectBody(flags, group, action) {
  const body = {};
  for (const [attr, key] of Object.entries(BODY_ATTRS)) {
    if (flags[attr] != null) body[key] = flags[attr];
  }
  if (flags.enabled) body.enabled = true;
  if (flags['hosted-scheduler']) body.hosted_scheduler = true;
  if (group === 'routines' && action === 'create' && flags.id) body.id = flags.id;
  // tokens create --token-run names the run the token binds to
  // (cli.py: body["run"] = args.token_run for tokens create).
  if (group === 'tokens' && action === 'create' && flags['token-run']) body.run = flags['token-run'];
  if (flags.focus?.length) body.focus = [...flags.focus];
  for (const scope of flags.scope ?? []) (body.scopes ??= []).push(scope);
  // Null-prototype map plus defineProperty assignment: an arbitrary
  // --set key (toString, constructor, __proto__) is an ordinary own
  // key here, exactly as in Python's dict, never an inherited
  // Object.prototype member read back during serialization.
  const rawSegments = Object.create(null);
  const setOwn = (key, val) => Object.defineProperty(body, key, {
    value: val, enumerable: true, configurable: true, writable: true,
  });
  for (const item of flags.set ?? []) {
    const eq = item.indexOf('=');
    const key = item.slice(0, eq);
    const raw = item.slice(eq + 1);
    try {
      setOwn(key, parseJsonText(raw));
      rawSegments[key] = raw;
    } catch { setOwn(key, raw); delete rawSegments[key]; }
  }
  if (Object.keys(rawSegments).length) {
    Object.defineProperty(body, RAW_SET_SEGMENTS, { value: rawSegments });
  }
  if (flags['if-match'] != null) body._ifMatch = flags['if-match'];
  return body;
}

// Minimal agent-result/1 validator over the canonical schema:
// required, type, const, enum, minLength, minItems, array items
// with required object fields. Error paths are JSON pointers.
export function validateAgentResult(payload, schema) {
  const errors = [];
  const check = (value, sch, path) => {
    if (sch.const !== undefined && value !== sch.const) {
      errors.push({ path, message: `must equal '${sch.const}'` });
      return;
    }
    if (sch.enum && !sch.enum.includes(value)) {
      errors.push({ path, message: `'${value}' not in [${sch.enum.map((v) => `'${v}'`).join(', ')}]` });
      return;
    }
    if (sch.type === 'string') {
      if (typeof value !== 'string') {
        const got = value === null ? 'NoneType' : Array.isArray(value) ? 'list'
          : typeof value === 'number' ? (Number.isInteger(value) ? 'int' : 'float')
          : typeof value === 'boolean' ? 'bool' : 'dict';
        errors.push({ path, message: `expected type string, got ${got}` });
      }
      else if (sch.minLength && value.length < sch.minLength) errors.push({ path, message: 'shorter than minLength' });
      return;
    }
    if (sch.type === 'array' && Array.isArray(value)) {
      if (sch.minItems && value.length < sch.minItems) errors.push({ path, message: 'array too short' });
      if (sch.items) value.forEach((item, i) => check(item, sch.items, `${path}/${i}`));
      return;
    }
    if (sch.type === 'object' && value && typeof value === 'object') {
      for (const req of sch.required ?? []) {
        if (!(req in value)) errors.push({ path: `${path}/${req}`, message: 'required field missing' });
      }
      for (const [k, sub] of Object.entries(sch.properties ?? {})) {
        if (k in value && value[k] != null) check(value[k], sub, `${path}/${k}`);
      }
    }
  };
  if (!payload || typeof payload !== 'object') {
    return [{ path: '/', message: 'expected object' }];
  }
  check(payload, schema, '');
  return errors.map((e) => ({ ...e, path: e.path || '/' }));
}

class ApiErrorInfo extends Error {
  constructor(status, code, message, field) {
    super(message);
    this.status = status; this.code = code; this.field = field ?? null;
  }
}

async function callApi({ baseUrl, token, method, path, body, flags, fetchImpl }) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (method !== 'GET') {
    if (flags['idempotency-key']) headers['Idempotency-Key'] = flags['idempotency-key'];
    else if (flags['idempotency-key'] !== null && body != null) {
      // Python client auto-generates a key when none is given; the
      // boundary contract cases always pass one explicitly.
      headers['Idempotency-Key'] = `cli-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    }
    if (flags['if-match'] != null) headers['If-Match'] = String(flags['if-match']);
  }
  let res;
  try {
    res = await fetchImpl(`${baseUrl}${path}`, {
      method, headers, body: body == null ? undefined : stringifyWireBody(body),
    });
  } catch (err) {
    const wrapped = new Error(err?.cause?.message ?? err?.message ?? String(err));
    wrapped.transport = true;
    throw wrapped;
  }
  const text = await res.text();
  let parsed = null;
  try { parsed = text ? parseJsonText(text) : null; } catch { parsed = null; }
  if (res.status >= 400) {
    throw new ApiErrorInfo(res.status, parsed?.code ?? 'unknown', parsed?.message ?? '', parsed?.field ?? null);
  }
  return parsed;
}

function dispatchTable(group, action, flags, body) {
  const L = flags.leader;
  const I = flags.id;
  const A = flags.aid;
  const enc = encodeURIComponent;
  const leaderPath = (suffix) => `/v1/leaders/${enc(L)}${suffix}`;
  const writes = (path) => ({ method: 'POST', path, body });
  switch (group) {
    case 'goals':
      if (action === 'list') return { method: 'GET', path: leaderPath('/goals') };
      if (action === 'create') return writes(leaderPath('/goals'));
      if (action === 'change') return writes(leaderPath(`/goals/${enc(I)}`));
      break;
    case 'quests':
      if (action === 'list') return { method: 'GET', path: leaderPath('/quests') };
      if (action === 'create') return writes(leaderPath('/quests'));
      if (action === 'update') return writes(leaderPath(`/quests/${enc(I)}/update`));
      if (action === 'close') return writes(leaderPath(`/quests/${enc(I)}/close`));
      break;
    case 'focus':
      if (action === 'set') return { method: 'PUT', path: leaderPath('/focus'), body };
      break;
    case 'objectives': {
      const obj = leaderPath(`/objectives/${enc(I)}`);
      const qs = new URLSearchParams();
      if (flags.status) qs.set('status', flags.status);
      if (flags.quest) qs.set('quest', flags.quest);
      const suffix = qs.toString() ? `?${qs}` : '';
      const table = {
        list: { method: 'GET', path: `${leaderPath('/objectives')}${suffix}` },
        get: { method: 'GET', path: obj },
        context: { method: 'GET', path: `${obj}/context` },
        create: writes(leaderPath('/objectives')),
        update: writes(`${obj}/update`),
        evidence: writes(`${obj}/evidence`),
        ask: writes(`${obj}/ask`),
        answer: writes(`${obj}/answer`),
        reported: writes(`${obj}/reported`),
        hold: writes(`${obj}/hold`),
        resume: writes(`${obj}/resume`),
        handover: writes(`${obj}/handover`),
        accept: writes(`${obj}/accept`),
        claim: writes(`${obj}/claim`),
        attempts: writes(`${obj}/attempts`),
        'attempt-accept': writes(`${obj}/attempts/${enc(A)}/accept`),
        'attempt-uncertain': writes(`${obj}/attempts/${enc(A)}/uncertain`),
        'attempt-fail': writes(`${obj}/attempts/${enc(A)}/fail`),
        'attempt-complete': writes(`${obj}/attempts/${enc(A)}/complete`),
        'attempt-reconcile': writes(`${obj}/attempts/${enc(A)}/reconcile`),
        'run-end': writes(`${obj}/run-end`),
        record: writes(`${obj}/record`),
      };
      return table[action] ?? null;
    }
    case 'work': return { method: 'GET', path: leaderPath('/work') };
    case 'asks': return { method: 'GET', path: leaderPath('/asks') };
    case 'board': return { method: 'GET', path: leaderPath('/board') };
    case 'routines': {
      const base = leaderPath('/routines');
      const table = {
        create: writes(base),
        list: { method: 'GET', path: base },
        pause: writes(`${base}/${enc(I)}/pause`),
        resume: writes(`${base}/${enc(I)}/resume`),
        fire: writes(`${base}/${enc(I)}/fire`),
        tick: writes(`${base}/tick`),
      };
      return table[action] ?? null;
    }
    case 'claims': {
      const qs = flags.key ? `?key=${encodeURIComponent(flags.key)}` : '';
      return { method: 'GET', path: `/v1/claims${qs}` };
    }
    case 'events': {
      const qs = flags.after != null ? `?after=${encodeURIComponent(flags.after)}` : '';
      return { method: 'GET', path: `/v1/events${qs}` };
    }
    case 'signals':
      return { method: 'PUT', path: `/v1/signals/${enc(flags['signal-kind'])}/${enc(flags.key)}`, body };
    case 'auto-start':
      return { method: 'PUT', path: '/v1/auto-start', body: { leader: L, enabled: Boolean(flags.enabled), ...body, leader: L } };
    case 'tokens':
      if (action === 'create') return writes('/v1/tokens');
      return { method: 'DELETE', path: `/v1/tokens/${enc(I)}`, body };
    case 'imports': {
      const table = {
        create: writes('/v1/imports'),
        get: { method: 'GET', path: `/v1/imports/${enc(I)}` },
        update: { method: 'PUT', path: `/v1/imports/${enc(I)}`, body },
        activate: writes(`/v1/imports/${enc(I)}/activate`),
        abort: writes(`/v1/imports/${enc(I)}/abort`),
      };
      return table[action] ?? null;
    }
    case 'runs':
      if (action === 'result') return { method: 'GET', path: `/v1/runs/${enc(flags.run)}/result` };
      break;
    default:
      break;
  }
  return null;
}

export async function runQuest(argv, {
  stdinText = '',
  writeStdout = (s) => process.stdout.write(s),
  writeStderr = (s) => process.stderr.write(s),
  fetchImpl = fetch,
  env = process.env,
} = {}) {
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    writeStderr(`${err.message}\n`);
    return 2;
  }
  const { positionals, flags } = parsed;
  const [group, action] = positionals;
  if (!group) {
    writeStderr('usage: quest [--base-url URL] [--token TOKEN] <group> <action> [flags]\n');
    return 2;
  }
  const baseUrl = (flags['base-url'] ?? env.QUEST_SERVICE_URL ?? 'http://127.0.0.1:8765').replace(/\/$/, '');
  let token = flags.token ?? env.QUEST_SERVICE_TOKEN ?? null;
  if (!token && flags['token-file']) {
    try {
      const data = JSON.parse(readFileSync(flags['token-file'], 'utf8'));
      token = data.secret ?? data.token?.secret ?? null;
    } catch { /* unauthenticated, server will refuse */ }
  }

  if (group === 'result') {
    let raw;
    try {
      raw = flags.input ? readFileSync(flags.input, 'utf8') : stdinText;
    } catch (err) {
      writeStderr(`quest: cannot read --input ${flags.input}: ${err.message}\n`);
      return 2;
    }
    let payload;
    try {
      payload = parseJsonText(raw);
    } catch {
      writeStderr('invalid agent-result/1 at /: input is not valid JSON\n');
      return 2;
    }
    if (flags.check) {
      const schema = JSON.parse(readFileSync(RESULT_SCHEMA_PATH, 'utf8'));
      const errors = validateAgentResult(payload, schema);
      for (const e of errors) writeStderr(`invalid agent-result/1 at ${e.path}: ${e.message}\n`);
      return errors.length ? 1 : 0;
    }
    const run = flags.run ?? payload?.run;
    if (!run) {
      writeStderr('invalid agent-result/1 at /run: run required (--run or body.run)\n');
      return 2;
    }
    try {
      const result = await callApi({
        baseUrl, token, method: 'POST', path: `/v1/runs/${encodeURIComponent(run)}/result`,
        body: payload, flags, fetchImpl,
      });
      writeStdout(`${stringifyJson(result)}\n`);
      return 0;
    } catch (err) {
      if (err.transport) { writeStderr(`quest: ${err.message}\n`); return 2; }
      writeStdout(`${JSON.stringify({ code: err.code, message: err.message, field: err.field ?? null })}\n`);
      return 1;
    }
  }

  const body = collectBody(flags, group, action);
  delete body._ifMatch;
  const request = dispatchTable(group, action, flags, body);
  if (!request) {
    writeStderr(`quest: unknown command ${group} ${action ?? ''}\n`);
    return 2;
  }
  try {
    const result = await callApi({ baseUrl, token, ...request, flags, fetchImpl });
    writeStdout(`${stringifyJson(result)}\n`);
    return 0;
  } catch (err) {
    if (err.transport) { writeStderr(`quest: ${err.message}\n`); return 2; }
    writeStdout(`${JSON.stringify({ code: err.code, message: err.message, field: err.field ?? null })}\n`);
    return 1;
  }
}

export async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

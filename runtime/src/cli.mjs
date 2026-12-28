// `quest` thin HTTP client CLI. Port of the client half of cli.py:
// argparse-shaped parsing (global flags before the group, common and
// leaf-scoped flags after `group action`, unique-prefix abbreviations,
// `--flag=value`, int-typed flags), body collection identical to
// _collect_body/_dispatch (including run-end run/state stamping,
// token-run, auto-start and routine-create shapes), and the exit
// contract: 0 ok (JSON on stdout), 1 refused (documented service
// error JSON {code,message,field} on stdout), 2 usage/input/transport
// errors (diagnostics on stderr, never carrying credential values).
// `result submit --check` validates offline against
// schema/agent-result-1.schema.json with the same messages as
// validation.py. All HTTP goes through QuestClient (client.mjs).

import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { QuestApiError, QuestClient, QuestTransportError } from './client.mjs';
import { SchemaValidator } from './validation.mjs';

const here = dirname(fileURLToPath(import.meta.url));
export const RESULT_SCHEMA_PATH = resolve(here, '../../schema/agent-result-1.schema.json');

export const GROUPS = {
  goals: ['list', 'create', 'change'],
  quests: ['list', 'create', 'update', 'close'],
  focus: ['set'],
  objectives: ['list', 'get', 'context', 'create', 'update', 'evidence', 'ask',
    'answer', 'reported', 'hold', 'resume', 'handover', 'accept', 'claim',
    'attempts', 'attempt-accept', 'attempt-uncertain', 'attempt-fail',
    'attempt-complete', 'attempt-reconcile', 'run-end', 'record'],
  work: ['get'],
  asks: ['get'],
  board: ['get'],
  routines: ['create', 'list', 'pause', 'resume', 'fire', 'tick'],
  claims: ['list'],
  events: ['list'],
  signals: ['put'],
  'auto-start': ['put'],
  tokens: ['create', 'revoke'],
  imports: ['create', 'get', 'update', 'activate', 'abort'],
  runs: ['result'],
  result: ['submit'],
};

const USAGE = `usage: quest [-h] [--base-url BASE_URL] [--token TOKEN]
             [--token-file TOKEN_FILE] [--json]
             {${Object.keys(GROUPS).join(',')}} ...`;

// cli.py _BODY_ATTRS order (flag name -> body key).
const BODY_ATTRS = [
  ['form', 'form'], ['title', 'title'], ['ask', 'ask'], ['body', 'body'],
  ['to', 'to'], ['source', 'source'], ['state', 'state'], ['goal', 'goal_id'],
  ['summary', 'summary'], ['done-when', 'done_when'], ['by', 'by'],
  ['label', 'label'], ['why', 'why'], ['priority', 'priority'],
  ['review-date', 'review_date'], ['banner', 'banner'], ['color', 'color'],
  ['session', 'session'], ['run', 'run'], ['key', 'key'], ['kind', 'kind'],
  ['quest', 'quest'], ['check-by', 'check_by'], ['status', 'status'],
  ['schedule', 'schedule'], ['timezone', 'timezone'], ['instructions', 'instructions'],
];

const GLOBAL_VALUE = ['base-url', 'token', 'token-file'];
const GLOBAL_BOOL = ['json'];
const COMMON_VALUE = [
  'leader', 'id', 'aid', 'run', 'if-match', 'idempotency-key', 'set', 'form',
  'title', 'body', 'ask', 'to', 'source', 'state', 'goal', 'summary',
  'done-when', 'by', 'label', 'why', 'priority', 'review-date', 'banner',
  'color', 'session', 'key', 'kind', 'quest', 'check-by', 'status',
  'schedule', 'timezone', 'instructions',
];
const COMMON_BOOL = ['hosted-scheduler'];
const COMMON_APPEND = ['set'];
const COMMON_INT = ['if-match', 'priority'];

function leafScope(group, action) {
  if (group === 'result') {
    return { value: ['run', 'input', 'idempotency-key'], bool: ['check'], append: [], int: [] };
  }
  const value = [...COMMON_VALUE];
  const bool = [...COMMON_BOOL];
  const append = [...COMMON_APPEND];
  const int = [...COMMON_INT];
  if (group === 'focus' && action === 'set') { value.push('focus'); append.push('focus'); }
  if (group === 'events' && action === 'list') { value.push('after'); int.push('after'); }
  if (group === 'signals' && action === 'put') value.push('signal-kind');
  if (group === 'auto-start' && action === 'put') bool.push('enabled');
  if (group === 'tokens' && action === 'create') { value.push('scope', 'token-run'); append.push('scope'); }
  return { value, bool, append, int };
}

function resolveFlag(name, allowed) {
  if (allowed.includes(name)) return name;
  const matches = allowed.filter((a) => a.startsWith(name) && name.length > 0);
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    throw new Error(`ambiguous argument: --${name} (could match ${matches.map((m) => `--${m}`).join(', ')})`);
  }
  throw new Error(`unrecognized arguments: --${name}`);
}

function splitFlag(token) {
  const eq = token.indexOf('=');
  if (eq >= 0) return { name: token.slice(2, eq), inline: token.slice(eq + 1), hasInline: true };
  return { name: token.slice(2), inline: null, hasInline: false };
}

class HelpRequested extends Error {}

function parseFlags(argv, start, scope) {
  const flags = {};
  const allowed = [
    ...scope.value.map((n) => ({ name: n, kind: 'value' })),
    ...scope.bool.map((n) => ({ name: n, kind: 'bool' })),
  ];
  const allNames = allowed.map((a) => a.name);
  let i = start;
  for (; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '-h' || token === '--help') throw new HelpRequested();
    if (!token.startsWith('--')) break;
    const { name, inline, hasInline } = splitFlag(token);
    const canonical = resolveFlag(name, allNames);
    const kind = allowed.find((a) => a.name === canonical).kind;
    if (kind === 'bool') {
      if (hasInline) throw new Error(`argument --${canonical}: ignored explicit argument '${inline}'`);
      flags[canonical] = true;
      continue;
    }
    let value;
    if (hasInline) {
      value = inline;
    } else {
      const next = argv[i + 1];
      if (next == null || next.startsWith('--')) {
        throw new Error(`argument --${canonical}: expected one argument`);
      }
      value = next;
      i += 1;
    }
    if (scope.int.includes(canonical)) {
      if (!/^[+-]?\d+$/.test(value)) {
        throw new Error(`argument --${canonical}: invalid int value: '${value}'`);
      }
      flags[canonical] = Number(value);
    } else if (scope.append.includes(canonical)) {
      (flags[canonical] ??= []).push(value);
    } else {
      flags[canonical] = value;
    }
  }
  return { flags, rest: argv.slice(i) };
}

export function parseQuestArgs(argv) {
  const globalScope = {
    value: GLOBAL_VALUE,
    bool: GLOBAL_BOOL,
    append: [],
    int: [],
  };
  // Globals come first; parseFlags stops at the first positional.
  const { flags, rest } = parseFlags(argv, 0, globalScope);
  const group = rest[0];
  if (group == null) throw new Error(USAGE);
  if (!(group in GROUPS)) {
    throw new Error(`quest: error: argument group: invalid choice: '${group}' (choose from ${Object.keys(GROUPS).join(', ')})`);
  }
  const action = rest[1];
  if (action == null || action.startsWith('-')) {
    throw new Error(`quest: error: argument action: expected a command for ${group} (choose from ${GROUPS[group].join(', ')})`);
  }
  if (!GROUPS[group].includes(action)) {
    throw new Error(`quest: error: argument action: invalid choice: '${action}' (choose from ${GROUPS[group].join(', ')})`);
  }
  const leaf = parseFlags(rest, 2, leafScope(group, action));
  if (leaf.rest.length) {
    throw new Error(`unrecognized arguments: ${leaf.rest.join(' ')}`);
  }
  return { group, action, flags: { ...flags, ...leaf.flags } };
}

export function collectBody(flags, group, action) {
  const body = {};
  for (const [attr, key] of BODY_ATTRS) {
    if (flags[attr] != null) body[key] = flags[attr];
  }
  if (flags.enabled) body.enabled = true;
  if (flags['hosted-scheduler']) body.hosted_scheduler = true;
  if (group === 'routines' && action === 'create' && flags.id) body.id = flags.id;
  if (flags.focus?.length) body.focus = [...flags.focus];
  for (const scope of flags.scope ?? []) (body.scopes ??= []).push(scope);
  for (const item of flags.set ?? []) {
    const eq = item.indexOf('=');
    const key = eq >= 0 ? item.slice(0, eq) : item;
    const raw = eq >= 0 ? item.slice(eq + 1) : '';
    try { body[key] = JSON.parse(raw); } catch { body[key] = raw; }
  }
  return body;
}

// Offline agent-result/1 validation with validation.py messages.
export function validateAgentResult(payload, schema) {
  return new SchemaValidator(schema).validate(payload, schema);
}

async function dispatch(client, group, action, flags, body) {
  const L = flags.leader;
  const I = flags.id;
  const A = flags.aid;
  const idem = flags['idempotency-key'] ?? null;
  const exp = flags['if-match'] ?? null;
  if (group === 'goals') {
    if (action === 'list') return client.listGoals(L);
    if (action === 'create') return client.createGoal(L, body, idem, exp);
    if (action === 'change') return client.changeGoal(L, I, body, idem, exp);
  }
  if (group === 'quests') {
    if (action === 'list') return client.listQuests(L);
    if (action === 'create') return client.createQuest(L, body, idem, exp);
    if (action === 'update') return client.updateQuest(L, I, body, idem, exp);
    if (action === 'close') return client.closeQuest(L, I, body, idem, exp);
  }
  if (group === 'focus' && action === 'set') return client.setFocus(L, body, idem, exp);
  if (group === 'objectives') {
    const table = {
      list: () => client.listObjectives(L, flags.status ?? null, flags.quest ?? null),
      get: () => client.getObjective(L, I),
      context: () => client.getObjectiveContext(L, I),
      create: () => client.createObjective(L, body, idem, exp),
      update: () => client.updateObjective(L, I, body, idem, exp),
      evidence: () => client.addEvidence(L, I, body, idem, exp),
      ask: () => client.askObjective(L, I, body, idem, exp),
      answer: () => client.answerObjective(L, I, body, idem, exp),
      reported: () => client.reportObjective(L, I, body, idem, exp),
      hold: () => client.holdObjective(L, I, body, idem, exp),
      resume: () => client.resumeObjective(L, I, body, idem, exp),
      handover: () => client.handoverObjective(L, I, body, idem, exp),
      accept: () => client.acceptObjective(L, I, body, idem, exp),
      claim: () => client.claimObjective(L, I, body, idem, exp),
      attempts: () => client.createAttempt(L, I, body, idem, exp),
      'attempt-accept': () => client.acceptAttempt(L, I, A, body, idem, exp),
      'attempt-uncertain': () => client.uncertainAttempt(L, I, A, body, idem, exp),
      'attempt-fail': () => client.failAttempt(L, I, A, body, idem, exp),
      'attempt-complete': () => client.completeAttempt(L, I, A, body, idem, exp),
      'attempt-reconcile': () => client.reconcileAttempt(L, I, A, body, idem, exp),
      'run-end': () => client.runEnd(L, I, {
        ...body,
        run: flags.run || body.run || null,
        state: flags.state || body.state || null,
      }, idem, exp),
      record: () => client.recordObjective(L, I, body, idem, exp),
    };
    return table[action]();
  }
  if (group === 'work') return client.getWork(L);
  if (group === 'asks') return client.getAsks(L);
  if (group === 'board') return client.getBoard(L);
  if (group === 'routines') {
    if (action === 'create') return client.createRoutine(L, body, idem, exp);
    if (action === 'list') return client.listRoutines(L);
    if (action === 'pause') return client.pauseRoutine(L, I, body, idem, exp);
    if (action === 'resume') return client.resumeRoutine(L, I, body, idem, exp);
    if (action === 'fire') return client.fireRoutine(L, I, body, idem, exp);
    if (action === 'tick') return client.tickRoutines(L, body, idem, exp);
  }
  if (group === 'claims') return client.listClaims(flags.key ?? null);
  if (group === 'events') return client.listEvents(flags.after ?? null);
  if (group === 'signals') return client.putSignal(flags['signal-kind'], flags.key, body, idem, exp);
  if (group === 'auto-start') {
    const rest = { ...body };
    delete rest.leader;
    return client.putAutoStart({ leader: L, enabled: Boolean(flags.enabled), ...rest }, idem);
  }
  if (group === 'tokens') {
    if (action === 'create') {
      const tokenBody = flags['token-run'] ? { ...body, run: flags['token-run'] } : body;
      return client.createToken(tokenBody, idem);
    }
    return client.deleteToken(I, idem);
  }
  if (group === 'imports') {
    if (action === 'create') return client.createImport(body, idem, exp);
    if (action === 'get') return client.getImport(I);
    if (action === 'update') return client.updateImport(I, body, idem, exp);
    if (action === 'activate') return client.activateImport(I, body, idem, exp);
    if (action === 'abort') return client.abortImport(I, body, idem, exp);
  }
  if (group === 'runs') return client.getRunResult(flags.run);
  throw new Error(`unknown command ${group} ${action}`);
}

export async function runQuest(argv, {
  stdinText = '',
  writeStdout = (s) => process.stdout.write(s),
  writeStderr = (s) => process.stderr.write(s),
  fetchImpl = null,
  env = process.env,
} = {}) {
  let parsed;
  try {
    parsed = parseQuestArgs(argv);
  } catch (err) {
    if (err instanceof HelpRequested) {
      writeStdout(`${USAGE}\n`);
      return 0;
    }
    writeStderr(`${err.message}\n`);
    return 2;
  }
  const { group, action, flags } = parsed;

  const makeClient = () => new QuestClient(
    flags['base-url'] ?? env.QUEST_SERVICE_URL ?? 'http://127.0.0.1:8765',
    {
      token: flags.token ?? env.QUEST_SERVICE_TOKEN ?? null,
      tokenFile: flags['token-file'] ?? env.QUEST_SERVICE_TOKEN_FILE ?? null,
      fetchImpl,
    },
  );

  const serve = async (work) => {
    let client;
    try {
      client = makeClient();
    } catch (err) {
      if (err.tokenFileRead) {
        writeStderr(`quest: cannot read --token-file ${err.tokenFile}: ${err.message}\n`);
      } else {
        writeStderr(`quest: ${err.message}\n`);
      }
      return 2;
    }
    try {
      const result = await work(client);
      writeStdout(`${JSON.stringify(result)}\n`);
      return 0;
    } catch (err) {
      if (err instanceof QuestApiError) {
        writeStdout(`${JSON.stringify({ code: err.code, message: err.message, field: err.field ?? null })}\n`);
        return 1;
      }
      if (err instanceof QuestTransportError || err.transport) {
        writeStderr(`quest: ${err.message}\n`);
        return 2;
      }
      writeStderr(`quest: ${err.message}\n`);
      return 2;
    }
  };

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
      payload = JSON.parse(raw);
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
    const isObject = payload !== null && typeof payload === 'object' && !Array.isArray(payload);
    const run = flags.run || (isObject ? payload.run : null);
    if (!run) {
      writeStderr('invalid agent-result/1 at /run: run required (--run or body.run)\n');
      return 2;
    }
    return serve((client) => client.submitResult(run, payload, flags['idempotency-key'] ?? null));
  }

  const body = collectBody(flags, group, action);
  return serve((client) => dispatch(client, group, action, flags, body));
}

export async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

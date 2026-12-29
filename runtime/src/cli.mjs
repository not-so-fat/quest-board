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
<<<<<<< HEAD
import { parsePythonJson, stringifyPreservingPythonFloats } from './python-json.mjs';
=======
import { QuestApiError, QuestClient, QuestTransportError } from './client.mjs';
import { SchemaValidator } from './validation.mjs';
import {
  deleteObjectValue, mergeObjects, objectEntries, objectGet, parsePythonJson, PythonFloat,
  PythonObject, pythonJsonDumps, setObjectValue,
} from './python-json.mjs';
>>>>>>> origin/main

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

// Python argparse formatting (HelpFormatter, width 78 = fallback
// terminal 80 - 2): usage wrapping, help layout and diagnostics are
// reproduced so stdout/stderr/exit codes match cli.py exactly.
const TEXT_WIDTH = 78;
const HELP_TEXT = 'show this help message and exit';
const OPTION_HELP = {
  set: 'KEY=JSONVALUE, repeatable',
  'hosted-scheduler': 'routine is owned by the hosted scheduler (local service never fires it)',
  focus: 'quest ID, repeatable (max 3)',
  check: 'validate offline against agent-result/1',
  input: 'file to read the agent-result/1 object from (default stdin)',
  json: 'emit JSON (the default)',
};

function metavar(name) {
  return name === 'body' ? 'BODY_TEXT' : name.replaceAll('-', '_').toUpperCase();
}

function wrapWords(text, width) {
  const words = text.split(/\s+/).filter(Boolean);
  const lines = [];
  let line = '';
  for (const word of words) {
    if (line && line.length + 1 + word.length > width) {
      lines.push(line);
      line = word;
    } else {
      line = line ? `${line} ${word}` : word;
    }
  }
  if (line) lines.push(line);
  return lines.length ? lines : [''];
}

function formatUsage(prog, optParts, posParts = []) {
  const prefix = 'usage: ';
  const allParts = [...optParts, ...posParts];
  const usage = [prog, ...allParts].filter(Boolean).join(' ');
  if (prefix.length + usage.length <= TEXT_WIDTH) return prefix + usage;
  const getLines = (parts, indent, withPrefix) => {
    const lines = [];
    let line = [];
    let lineLen = withPrefix ? prefix.length - 1 : indent.length - 1;
    for (const part of parts) {
      if (lineLen + 1 + part.length > TEXT_WIDTH && line.length) {
        lines.push(indent + line.join(' '));
        line = [];
        lineLen = indent.length - 1;
      }
      line.push(part);
      lineLen += part.length + 1;
    }
    if (line.length) lines.push(indent + line.join(' '));
    if (withPrefix && lines.length) lines[0] = lines[0].slice(indent.length);
    return lines;
  };
  if (prefix.length + prog.length <= 0.75 * TEXT_WIDTH) {
    const indent = ' '.repeat(prefix.length + prog.length + 1);
    let lines;
    if (optParts.length) {
      lines = getLines([prog, ...optParts], indent, true);
      lines.push(...getLines(posParts, indent, false));
    } else if (posParts.length) {
      lines = getLines([prog, ...posParts], indent, true);
    } else {
      lines = [prog];
    }
    return prefix + lines.join('\n');
  }
  const indent = ' '.repeat(prefix.length);
  return `${prefix}${prog}\n${getLines(allParts, indent, false).join('\n')}`;
}

function descriptorFor(name, scope) {
  if (name === 'help') {
    return { name, kind: 'bool', help: HELP_TEXT, invocation: '-h, --help' };
  }
  const kind = scope.bool.includes(name) ? 'bool' : 'value';
  return {
    name,
    kind,
    help: OPTION_HELP[name] ?? null,
    invocation: kind === 'bool' ? `--${name}` : `--${name} ${metavar(name)}`,
  };
}

function usagePart(descriptor) {
  if (descriptor.name === 'help') return '[-h]';
  return descriptor.kind === 'bool'
    ? `[--${descriptor.name}]`
    : `[--${descriptor.name} ${metavar(descriptor.name)}]`;
}

function formatHelpText(prog, scope, { description = null, positional = null } = {}) {
  const descriptors = ['help', ...scope.ordered].map((n) => descriptorFor(n, scope));
  const usage = formatUsage(
    prog,
    descriptors.map(usagePart),
    positional ? [`${positional} ...`] : [],
  );
  const invocations = descriptors.map((d) => d.invocation);
  const maxLen = Math.max(
    ...invocations.map((i) => i.length + 2),
    ...(positional ? [positional.length + 2] : []),
  );
  const helpPos = Math.min(maxLen + 2, 24);
  const optionLines = [];
  for (const d of descriptors) {
    const header = `  ${d.invocation}`;
    if (!d.help) {
      optionLines.push(header);
      continue;
    }
    const wrapped = wrapWords(d.help, Math.max(TEXT_WIDTH - helpPos, 11));
    if (d.invocation.length <= helpPos - 4) {
      optionLines.push(header.padEnd(helpPos) + wrapped[0]);
      for (const line of wrapped.slice(1)) optionLines.push(' '.repeat(helpPos) + line);
    } else {
      optionLines.push(header);
      for (const line of wrapped) optionLines.push(' '.repeat(helpPos) + line);
    }
  }
  let text = `${usage}\n`;
  if (description) text += `\n${description}\n`;
  if (positional) text += `\npositional arguments:\n  ${positional}\n`;
  text += `\noptions:\n${optionLines.join('\n')}\n`;
  return text;
}

function makeParserContext(prog, scope, opts = {}) {
  const descriptors = ['help', ...scope.ordered].map((n) => descriptorFor(n, scope));
  return {
    prog,
    scope,
    names: ['help', ...scope.ordered],
    usage: formatUsage(prog, descriptors.map(usagePart), opts.positional ? [`${opts.positional} ...`] : []),
    helpText: formatHelpText(prog, scope, opts),
  };
}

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
    return {
      value: ['run', 'input', 'idempotency-key'],
      bool: ['check'],
      append: [],
      int: [],
      ordered: ['check', 'run', 'input', 'idempotency-key'],
    };
  }
  const value = [...COMMON_VALUE];
  const bool = [...COMMON_BOOL];
  const append = [...COMMON_APPEND];
  const int = [...COMMON_INT];
  // Display order follows cli.py: _add_common adds --hosted-scheduler
  // last, then each leaf's extras.
  const ordered = [...COMMON_VALUE, 'hosted-scheduler'];
  if (group === 'focus' && action === 'set') {
    value.push('focus'); append.push('focus'); ordered.push('focus');
  }
  if (group === 'events' && action === 'list') {
    value.push('after'); int.push('after'); ordered.push('after');
  }
  if (group === 'signals' && action === 'put') { value.push('signal-kind'); ordered.push('signal-kind'); }
  if (group === 'auto-start' && action === 'put') { bool.push('enabled'); ordered.push('enabled'); }
  if (group === 'tokens' && action === 'create') {
    value.push('scope', 'token-run'); append.push('scope'); ordered.push('scope', 'token-run');
  }
  return { value, bool, append, int, ordered };
}

class HelpRequested extends Error {
  constructor(text) {
    super('help requested');
    this.text = text;
  }
}

// A usage diagnostic in Python's shape: the owning parser's usage block
// plus `<prog>: error: <detail>` (detail null prints usage only, as
// main_quest does for a bare `quest`).
class UsageError extends Error {
  constructor(usage, prog, detail) {
    super(detail ?? 'usage');
    this.usage = usage;
    this.prog = prog;
    this.detail = detail;
  }
}

// Credential values never enter command output (acceptance criterion),
// even where Python's argparse would echo them: a --token/--token-file
// supplied after the group or at leaf level is unrecognized there and
// its value becomes an unrecognized argument (or, at group level, the
// purported action). Collect those values from argv — exact flags and
// unique-prefix abbreviations, `--flag=value` and `--flag value`
// forms, in any letter case (a case variant is likewise unrecognized
// by argparse and echoes its value) — and scrub them from command
// output. A separate value counts even when it is option-like with a
// single dash (`--token -SECRET`); only a following long flag is
// treated as a different argument, not as the credential.
const CREDENTIAL_FLAGS = ['token', 'token-file'];

function credentialValues(argv, extra = []) {
  const values = [];
  const consider = (v) => { if (v) values.push(v); };
  for (const v of extra) consider(v);
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (typeof token !== 'string' || !token.startsWith('--')) continue;
    const eq = token.indexOf('=');
    const name = token.slice(2, eq >= 0 ? eq : undefined).toLowerCase();
    if (!name) continue;
    if (!CREDENTIAL_FLAGS.some((flag) => flag === name || flag.startsWith(name))) continue;
    if (eq >= 0) {
      consider(token.slice(eq + 1));
      continue;
    }
    const next = argv[i + 1];
    if (next != null && !(typeof next === 'string' && next.startsWith('--'))) consider(next);
  }
  // Longest first, so a shorter value that is a substring of a longer
  // one does not partially consume the longer match.
  return [...new Set(values)].sort((a, b) => b.length - a.length);
}

function redactCredentials(text, values) {
  let out = text;
  for (const v of values) {
    if (v) out = out.split(v).join('<redacted>');
  }
  return out;
}

// Scrub the live credential (flag / env / token-file content, as
// resolved on the client) from a diagnostic string. Defense in depth
// behind the argv scan: transport and service messages can echo the
// credential back, and it must still never reach command output.
function scrubCredentialText(text, values) {
  const live = [...new Set(values.filter(Boolean))].sort((a, b) => b.length - a.length);
  return redactCredentials(String(text), live);
}

// Scrub the live credential from a printable refusal value of any JSON
// shape (code/field can echo upstream text verbatim): strings are
// redacted in place, arrays and objects recurse (keys included), and
// numbers/booleans/null/PythonFloats pass through unchanged.
function scrubCredentialValue(value, values) {
  if (typeof value === 'string') return scrubCredentialText(value, values);
  if (Array.isArray(value)) return value.map((item) => scrubCredentialValue(item, values));
  if (value instanceof PythonObject) {
    return new PythonObject(objectEntries(value).map(([key, item]) => [
      scrubCredentialText(String(key), values), scrubCredentialValue(item, values),
    ]));
  }
  if (value !== null && typeof value === 'object' && !(value instanceof PythonFloat)) {
    const out = {};
    for (const [key, item] of objectEntries(value)) {
      Object.defineProperty(out, scrubCredentialText(String(key), values), {
        value: scrubCredentialValue(item, values),
        enumerable: true, writable: true, configurable: true,
      });
    }
    return out;
  }
  return value;
}

// CPython int() syntax: surrounding whitespace, an optional sign,
// single underscores between digits, and any Unicode decimal digit
// (Nd ranges below are the code points whose digit value is 0; each
// run of ten consecutive Nd code points counts 0-9).
const ND_ZERO_STARTS = [
  48, 1632, 1776, 1984, 2406, 2534, 2662, 2790, 2918, 3046, 3174, 3302,
  3430, 3558, 3664, 3792, 3872, 4160, 4240, 6112, 6160, 6470, 6608, 6784,
  6800, 6992, 7088, 7232, 7248, 42528, 43216, 43264, 43472, 43504,
  43600, 44016, 65296, 66720, 68912, 69734, 69872, 69942, 70096, 70384,
  70736, 70864, 71248, 71360, 71472, 71904, 72016, 72784, 73040, 73120,
  73552, 92768, 92864, 93008, 120782, 120792, 120802, 120812, 120822,
  123200, 123632, 124144, 125264, 130032,
];

function decimalDigitValue(char) {
  const cp = char.codePointAt(0);
  if (cp >= 48 && cp <= 57) return String(cp - 48);
  for (const start of ND_ZERO_STARTS) {
    if (cp >= start && cp < start + 10) return String(cp - start);
    if (start > cp) break;
  }
  return null;
}

// Returns the numeric value, or null when CPython's int() would raise.
function parsePythonInt(value) {
  let rest = value.trim();
  let sign = '';
  if (rest.startsWith('+') || rest.startsWith('-')) {
    sign = rest.startsWith('-') ? '-' : '';
    rest = rest.slice(1);
  }
  if (!rest) return null;
  let digits = '';
  let prevDigit = false;
  let prevUnderscore = false;
  for (const char of rest) {
    if (char === '_') {
      if (!prevDigit || prevUnderscore) return null;
      prevDigit = false;
      prevUnderscore = true;
      continue;
    }
    const digit = decimalDigitValue(char);
    if (digit == null) return null;
    digits += digit;
    prevDigit = true;
    prevUnderscore = false;
  }
  if (!prevDigit || prevUnderscore) return null;
  // Python ints are arbitrary precision: values beyond the JS safe
  // range stay BigInt so --if-match headers and --priority bodies
  // keep every digit (9007199254740993 must not round to ...992).
  const big = BigInt(sign + digits);
  return big >= BigInt(Number.MIN_SAFE_INTEGER) && big <= BigInt(Number.MAX_SAFE_INTEGER)
    ? Number(big) : big;
}

function resolveFlag(name, ctx) {
  if (!name) return null;
  if (ctx.names.includes(name)) return name;
  const matches = ctx.names.filter((a) => a.startsWith(name));
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    throw new UsageError(
      ctx.usage,
      ctx.prog,
      `ambiguous option: --${name} could match ${matches.map((m) => `--${m}`).join(', ')}`,
    );
  }
  return null;
}

function splitFlag(token) {
  const eq = token.indexOf('=');
  if (eq >= 0) return { name: token.slice(2, eq), inline: token.slice(eq + 1), hasInline: true };
  return { name: token.slice(2), inline: null, hasInline: false };
}

function isHelpShort(token) {
  return token.startsWith('-h') && !token.startsWith('--');
}

function isOptionLike(token) {
  return token != null && token.length > 1 && token.startsWith('-') && !/^-\d+$/.test(token);
}

// Parse one parser level's flags. mode 'top' stops at the first
// positional (returning its index); mode 'leaf' consumes the rest of
// argv, collecting unknown flags/positionals as unrecognized (Python's
// parse_known_args at the subparser, reported by the top parser) while
// still parsing known flags that follow them. Help and value errors
// throw immediately, in argv order, with this level's context.
function parseFlagSegment(argv, start, ctx, mode) {
  const flags = {};
  const unrecognized = [];
  let i = start;
  for (; i < argv.length; i += 1) {
    const token = argv[i];
    if (isHelpShort(token)) throw new HelpRequested(ctx.helpText);
    if (token === '--') {
      if (mode === 'leaf') {
        // Consume the terminator once: option parsing stops here and
        // every remaining token is a trailing operand, validated
        // exactly like any other positional (no leaf takes one, so a
        // trailing operand is unrecognized without the `--` echo).
        unrecognized.push(...argv.slice(i + 1));
        return { flags, index: argv.length, unrecognized };
      }
      if (i + 1 < argv.length) return { flags, index: i + 1, unrecognized };
      unrecognized.push(token);
      return { flags, index: argv.length, unrecognized };
    }
    if (!token.startsWith('--')) {
      if (mode === 'top' && token.length > 1 && token.startsWith('-')) {
        unrecognized.push(token);
        continue;
      }
      if (mode === 'top') return { flags, index: i, unrecognized };
      unrecognized.push(token);
      continue;
    }
    const { name, inline, hasInline } = splitFlag(token);
    const canonical = resolveFlag(name, ctx);
    if (canonical == null) {
      unrecognized.push(token);
      continue;
    }
    if (canonical === 'help') {
      if (hasInline) {
        throw new UsageError(ctx.usage, ctx.prog, `argument -h/--help: ignored explicit argument '${inline}'`);
      }
      throw new HelpRequested(ctx.helpText);
    }
    const kind = ctx.scope.bool.includes(canonical) ? 'bool' : 'value';
    if (kind === 'bool') {
      if (hasInline) {
        throw new UsageError(ctx.usage, ctx.prog, `argument --${canonical}: ignored explicit argument '${inline}'`);
      }
      flags[canonical] = true;
      continue;
    }
    let value;
    if (hasInline) {
      value = inline;
    } else {
      const next = argv[i + 1];
      if (next == null || isOptionLike(next)) {
        throw new UsageError(ctx.usage, ctx.prog, `argument --${canonical}: expected one argument`);
      }
      value = next;
      i += 1;
    }
    if (ctx.scope.int.includes(canonical)) {
      const parsedInt = parsePythonInt(value);
      if (parsedInt == null) {
        throw new UsageError(ctx.usage, ctx.prog, `argument --${canonical}: invalid int value: '${value}'`);
      }
      flags[canonical] = parsedInt;
    } else if (ctx.scope.append.includes(canonical)) {
      (flags[canonical] ??= []).push(value);
    } else {
      flags[canonical] = value;
    }
  }
  return { flags, index: argv.length, unrecognized };
}

export function parseQuestArgs(argv) {
  try {
    return parseQuestArgsInner(argv);
  } catch (err) {
    if (err instanceof UsageError && err.detail != null) {
      err.detail = redactCredentials(err.detail, credentialValues(argv));
    }
    throw err;
  }
}

function parseQuestArgsInner(argv) {
  const globalScope = {
    value: GLOBAL_VALUE,
    bool: GLOBAL_BOOL,
    append: [],
    int: [],
    ordered: ['base-url', 'token', 'token-file', 'json'],
  };
  const groupPositional = `{${Object.keys(GROUPS).join(',')}}`;
  const topCtx = makeParserContext('quest', globalScope, {
    description: 'Quest service client',
    positional: groupPositional,
  });
  const top = parseFlagSegment(argv, 0, topCtx, 'top');
  const quoted = (values) => values.map((v) => `'${v}'`).join(', ');
  if (top.index >= argv.length) {
    if (top.unrecognized.length) {
      throw new UsageError(topCtx.usage, 'quest', `unrecognized arguments: ${top.unrecognized.join(' ')}`);
    }
    // Bare `quest`: Python's main prints usage to stderr, exit 2.
    throw new UsageError(topCtx.usage, null, null);
  }
  const group = argv[top.index];
  if (!(group in GROUPS)) {
    throw new UsageError(
      topCtx.usage,
      'quest',
      `argument group: invalid choice: '${group}' (choose from ${quoted(Object.keys(GROUPS))})`,
    );
  }
  const actionPositional = `{${GROUPS[group].join(',')}}`;
  const groupCtx = makeParserContext(`quest ${group}`, {
    value: [], bool: [], append: [], int: [], ordered: [],
  }, { positional: actionPositional });

  // Between group and action only help / unrecognized flags may appear;
  // the action is the first remaining positional.
  const unrecognized = [...top.unrecognized];
  let action = null;
  let actionIndex = -1;
  let separator = false;
  for (let j = top.index + 1; j < argv.length; j += 1) {
    const token = argv[j];
    if (!separator && token === '--') { separator = true; continue; }
    if (!separator && isHelpShort(token)) throw new HelpRequested(groupCtx.helpText);
    if (!separator && token.length > 1 && token.startsWith('-')) {
      if (token.startsWith('--')) {
        const { name, inline, hasInline } = splitFlag(token);
        const canonical = resolveFlag(name, groupCtx);
        if (canonical === 'help') {
          if (hasInline) {
            throw new UsageError(groupCtx.usage, groupCtx.prog, `argument -h/--help: ignored explicit argument '${inline}'`);
          }
          throw new HelpRequested(groupCtx.helpText);
        }
      }
      unrecognized.push(token);
      continue;
    }
    action = token;
    actionIndex = j;
    break;
  }
  if (action == null) {
    if (unrecognized.length) {
      throw new UsageError(topCtx.usage, 'quest', `unrecognized arguments: ${unrecognized.join(' ')}`);
    }
    throw new UsageError(
      groupCtx.usage,
      `quest ${group}`,
      `argument action: expected a command for ${group} (choose from ${quoted(GROUPS[group])})`,
    );
  }
  if (!GROUPS[group].includes(action)) {
    throw new UsageError(
      groupCtx.usage,
      `quest ${group}`,
      `argument action: invalid choice: '${action}' (choose from ${quoted(GROUPS[group])})`,
    );
  }
  const leafCtx = makeParserContext(`quest ${group} ${action}`, leafScope(group, action));
  const leaf = parseFlagSegment(argv, actionIndex + 1, leafCtx, 'leaf');
  const allUnrecognized = [...unrecognized, ...leaf.unrecognized];
  if (allUnrecognized.length) {
    throw new UsageError(topCtx.usage, 'quest', `unrecognized arguments: ${allUnrecognized.join(' ')}`);
  }
  return { group, action, flags: { ...top.flags, ...leaf.flags } };
}

// True only when argv parses as a `result submit` without --input
// (abbreviations resolved by the real parser), so callers can parse
// before deciding to read stdin — help and usage errors exit without
// ever touching stdin, matching cli.py's parse-then-read order.
export function shouldReadStdin(argv) {
  try {
    const parsed = parseQuestArgs(argv);
    return parsed.group === 'result' && parsed.action === 'submit' && !parsed.flags.input;
  } catch {
    return false;
  }
}

export function collectBody(flags, group, action) {
  // Python dict: insertion order matters on the wire, including
  // integer-like --set keys JS would enumerate numerically.
  const body = new PythonObject();
  for (const [attr, key] of BODY_ATTRS) {
    if (flags[attr] != null) setObjectValue(body, key, flags[attr]);
  }
  if (flags.enabled) setObjectValue(body, 'enabled', true);
  if (flags['hosted-scheduler']) setObjectValue(body, 'hosted_scheduler', true);
  if (group === 'routines' && action === 'create' && flags.id) setObjectValue(body, 'id', flags.id);
  if (flags.focus?.length) setObjectValue(body, 'focus', [...flags.focus]);
  for (const scope of flags.scope ?? []) {
    const scopes = objectGet(body, 'scopes') ?? [];
    scopes.push(scope);
    setObjectValue(body, 'scopes', scopes);
  }
  for (const item of flags.set ?? []) {
    const eq = item.indexOf('=');
<<<<<<< HEAD
    const key = item.slice(0, eq);
    const raw = item.slice(eq + 1);
    // Typed parse: a --set value of 1.0 / -0.0 / 1e2 stays a Python
    // float so it reaches the service with its wire type intact
    // (stringifyPreservingPythonFloats on send), as in Python.
    try { body[key] = parsePythonJson(raw); } catch { body[key] = raw; }
=======
    const key = eq >= 0 ? item.slice(0, eq) : item;
    const raw = eq >= 0 ? item.slice(eq + 1) : '';
    // Python: json.loads(raw) — 1.0 stays a float, 1 stays an int.
    try { setObjectValue(body, key, parsePythonJson(raw)); } catch { setObjectValue(body, key, raw); }
>>>>>>> origin/main
  }
  return body;
}

// Offline agent-result/1 validation with validation.py messages.
export function validateAgentResult(payload, schema) {
  return new SchemaValidator(schema).validate(payload, schema);
}

<<<<<<< HEAD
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
      method, headers, body: body == null ? undefined : stringifyPreservingPythonFloats(body),
    });
  } catch (err) {
    const wrapped = new Error(err?.cause?.message ?? err?.message ?? String(err));
    wrapped.transport = true;
    throw wrapped;
  }
  const text = await res.text();
  let parsed = null;
  // Typed parse, as in Python: printing this response must not
  // round big ints or collapse integral floats (1.0 -> 1) the way
  // a plain JSON.parse + JSON.stringify round-trip would.
  try { parsed = text ? parsePythonJson(text) : null; } catch {
    try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
  }
  if (res.status >= 400) {
    throw new ApiErrorInfo(res.status, parsed?.code ?? 'unknown', parsed?.message ?? '', parsed?.field ?? null);
  }
  return parsed;
}

function dispatchTable(group, action, flags, body) {
=======
async function dispatch(client, group, action, flags, body) {
>>>>>>> origin/main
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
      'run-end': () => client.runEnd(L, I, mergeObjects(body, {
        run: flags.run || objectGet(body, 'run') || null,
        state: flags.state || objectGet(body, 'state') || null,
      }), idem, exp),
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
    const rest = deleteObjectValue(body, 'leader');
    return client.putAutoStart(mergeObjects({ leader: L, enabled: Boolean(flags.enabled) }, rest), idem);
  }
  if (group === 'tokens') {
    if (action === 'create') {
      const tokenBody = flags['token-run'] ? mergeObjects(body, { run: flags['token-run'] }) : body;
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
      writeStdout(err.text);
      return 0;
    }
    if (err instanceof UsageError) {
      // parseQuestArgs already scrubs argv credential values; also
      // scrub a token supplied through the environment.
      const detail = err.detail == null
        ? null
        : redactCredentials(err.detail, credentialValues(argv, [env.QUEST_SERVICE_TOKEN]));
      writeStderr(detail == null
        ? `${err.usage}\n`
        : `${err.usage}\n${err.prog}: error: ${detail}\n`);
      return 2;
    }
    writeStderr(`${scrubCredentialText(err.message, credentialValues(argv, [env.QUEST_SERVICE_TOKEN]))}\n`);
    return 2;
  }
  const { group, action, flags } = parsed;
  // Live credential values for scrubbing non-usage diagnostics. The
  // token-file path itself is a path (kept in the dedicated read-error
  // message below); the secret is the token value / file content.
  const flagSecrets = [flags.token, env.QUEST_SERVICE_TOKEN];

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
        writeStderr(`quest: cannot read --token-file ${err.tokenFile}: ${scrubCredentialText(err.message, flagSecrets)}\n`);
      } else {
        writeStderr(`quest: ${scrubCredentialText(err.message, flagSecrets)}\n`);
      }
      return 2;
    }
    const secrets = [client.token, ...flagSecrets];
    try {
      const result = await work(client);
      // cli.py prints json.dumps(...): Python separators/escaping.
      writeStdout(`${pythonJsonDumps(result)}\n`);
      return 0;
    } catch (err) {
      if (err instanceof QuestApiError) {
        // Documented refusal shape on stdout, exit 1 — with any echoed
        // credential scrubbed from every printable field (code,
        // message and field alike), never just the message.
        const message = scrubCredentialText(err.message, secrets);
        const code = scrubCredentialValue(err.code, secrets);
        const field = scrubCredentialValue(err.field ?? null, secrets);
        writeStdout(`${pythonJsonDumps({ code, message, field })}\n`);
        return 1;
      }
      if (err instanceof QuestTransportError || err.transport) {
        writeStderr(`quest: ${scrubCredentialText(err.message, secrets)}\n`);
        return 2;
      }
      writeStderr(`quest: ${scrubCredentialText(err.message, secrets)}\n`);
      return 2;
    }
  };

  if (group === 'result') {
    let raw;
    try {
      raw = flags.input ? readFileSync(flags.input, 'utf8') : stdinText;
    } catch (err) {
      writeStderr(`quest: cannot read --input ${flags.input}: ${scrubCredentialText(err.message, flagSecrets)}\n`);
      return 2;
    }
    let payload;
    try {
      // Python json.loads: float spellings (1.0, 1e2) stay floats.
      payload = parsePythonJson(raw);
    } catch {
      writeStderr('invalid agent-result/1 at /: input is not valid JSON\n');
      return 2;
    }
    if (flags.check) {
      const schema = JSON.parse(readFileSync(RESULT_SCHEMA_PATH, 'utf8'));
      const errors = validateAgentResult(payload, schema);
      for (const e of errors) {
        writeStderr(`${scrubCredentialText(`invalid agent-result/1 at ${e.path}: ${e.message}`, flagSecrets)}\n`);
      }
      return errors.length ? 1 : 0;
    }
    const isObject = payload !== null && typeof payload === 'object' && !Array.isArray(payload) && !(payload instanceof PythonFloat);
    // Python path interpolation of a numeric run spells it as dumps
    // would (1.0 stays 1.0); falsy numbers count as no run.
    const runText = (v) => {
      if (v instanceof PythonFloat) return (v.value === 0 || Number.isNaN(v.value)) ? v : pythonJsonDumps(v);
      if (typeof v === 'bigint') return v === 0n ? v : String(v);
      return v;
    };
    const run = flags.run || (isObject ? runText(objectGet(payload, 'run')) : null);
    if (!run) {
      writeStderr('invalid agent-result/1 at /run: run required (--run or body.run)\n');
      return 2;
    }
<<<<<<< HEAD
    try {
      const result = await callApi({
        baseUrl, token, method: 'POST', path: `/v1/runs/${encodeURIComponent(run)}/result`,
        body: payload, flags, fetchImpl,
      });
      writeStdout(`${stringifyPreservingPythonFloats(result)}\n`);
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
    writeStdout(`${stringifyPreservingPythonFloats(result)}\n`);
    return 0;
  } catch (err) {
    if (err.transport) { writeStderr(`quest: ${err.message}\n`); return 2; }
    writeStdout(`${JSON.stringify({ code: err.code, message: err.message, field: err.field ?? null })}\n`);
    return 1;
  }
=======
    return serve((client) => client.submitResult(run, payload, flags['idempotency-key'] ?? null));
  }

  const body = collectBody(flags, group, action);
  return serve((client) => dispatch(client, group, action, flags, body));
>>>>>>> origin/main
}

export async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

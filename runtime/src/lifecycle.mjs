// Serve-mode objective lifecycle port of src/quest_service/service.py
// (NOT-1653): create (new / child / leftover / routine; form=request
// retired in NOT-1928 — refused unsupported_form, nothing stored),
// update, evidence, ask/answer, reported, hold/resume and
// handover/accept. Every handler runs in one repository transaction
// and is leader-scoped: an objective owned by another leader is a
// 404 in this leader's namespace, never its record, and a refusal
// commits no writes, events or revision move (atomic rollback).
//
// `insertRoutineObjective` is the shared routine-objective creation
// path ported from routines.py: the scheduled-routine port consumes
// it so a firing and a form=routine create share one route.

import { createHash } from 'node:crypto';
import { ApiError } from './errors.mjs';
import { parseIfMatchHeader } from './quest-lead.mjs';
import { normalizeAskedAt } from './asked-at.mjs';
import { mergeObjectiveFields } from './repository.mjs';
import { hasExplicitSession, sessionLabelOf } from './session-label.mjs';
import { STATUS_WRITE_FIELDS, dependencyEdgeProblem } from './status-invariants.mjs';

export { parseJsonText, stringifyJson } from './wireJson.mjs';

const err = (status, code, message, field = null) =>
  new ApiError(status, code, message, field);

export const PLACEHOLDERS = new Set(['', '?', '...', 'todo', 'tbd', 'wip', 'n/a', 'none', 'null']);

export function readable(value) {
  // Python _readable: any(c.isalnum() ...) — Unicode letters and
  // numbers count (e.g. a CJK-only title), not just ASCII.
  return typeof value === 'string'
    && !PLACEHOLDERS.has(value.trim().toLowerCase())
    && /[\p{L}\p{N}]/u.test(value.trim());
}

function requireOwnerQuote(body) {
  const b = body ?? {};
  if (!readable(b.owner_quote)) {
    throw err(422, 'owner_quote_required', 'owner_quote is required', 'owner_quote');
  }
  if (!readable(b.source)) {
    throw err(422, 'owner_quote_required', 'source is required', 'source');
  }
  return [b.owner_quote, b.source];
}

// service.py _REF_PATTERNS, verbatim.
const REF_PATTERNS = [
  /\b[A-Z][A-Z0-9]{1,}-\d+\b/,
  /#\d+/,
  /\bpull\s*(request)?\s*#?\d+/i,
  /https?:\/\/\S+/,
  /\bdealer\b/i,
];

export function checkNamesRef(record) {
  if (readable(record?.dealer_issue)) return true;
  const text = record?.done_check ?? '';
  return REF_PATTERNS.some((p) => p.test(String(text)));
}

function parseOffset(value) {
  if (typeof value !== 'string') return null;
  const v = value.replace(/Z$/, '+00:00');
  if (!/[+-]\d{2}:?\d{2}$/.test(v)) return null;
  return Number.isNaN(Date.parse(v)) ? null : Date.parse(v);
}

function nextNumbered(ids, prefix) {
  const nums = new Set();
  const re = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\d+)$`);
  for (const raw of ids) {
    const m = re.exec(raw ?? '');
    if (m) nums.add(Number(m[1]));
  }
  let n = 1;
  while (nums.has(n)) n += 1;
  return n;
}

// Python json.dumps(value, sort_keys=True, default=str) with default
// separators and ensure_ascii=True, for the create_hash stamp.
function pyJsonString(s) {
  let res = '"';
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    const code = s.charCodeAt(i);
    if (ch === '"') res += '\\"';
    else if (ch === '\\') res += '\\\\';
    else if (ch === '\n') res += '\\n';
    else if (ch === '\r') res += '\\r';
    else if (ch === '\t') res += '\\t';
    else if (ch === '\b') res += '\\b';
    else if (ch === '\f') res += '\\f';
    else if (code < 0x20 || code > 0x7f) res += `\\u${code.toString(16).padStart(4, '0')}`;
    else res += ch;
  }
  return `${res}"`;
}

// Python float repr (json.dumps uses float.__repr__): shortest
// round-trip digits, fixed notation for decimal exponents in
// [-4, 16), scientific outside it, and ".0" on integral values.
export function pyFloatRepr(v) {
  if (Number.isNaN(v)) return 'NaN';
  if (v === Infinity) return 'Infinity';
  if (v === -Infinity) return '-Infinity';
  if (v === 0) return Object.is(v, -0) ? '-0.0' : '0.0';
  const sign = v < 0 ? '-' : '';
  const s = String(Math.abs(v));
  let digits;
  let decpt;
  if (s.includes('e')) {
    const [mant, expStr] = s.split('e');
    digits = mant.replace('.', '');
    decpt = Number(expStr) + 1;
  } else if (s.includes('.')) {
    const [intPart, fracPart] = s.split('.');
    if (intPart !== '0') {
      digits = intPart + fracPart;
      decpt = intPart.length;
    } else {
      let i = 0;
      while (fracPart[i] === '0') i += 1;
      digits = fracPart.slice(i);
      decpt = -i;
    }
  } else {
    digits = s;
    decpt = s.length;
  }
  digits = digits.replace(/0+$/, '') || '0';
  const exponent = decpt - 1;
  if (exponent < -4 || exponent >= 16) {
    const mant = digits.length > 1 ? `${digits[0]}.${digits.slice(1)}` : digits;
    const expSign = exponent < 0 ? '-' : '+';
    return `${sign}${mant}e${expSign}${String(Math.abs(exponent)).padStart(2, '0')}`;
  }
  if (decpt <= 0) return `${sign}0.${'0'.repeat(-decpt)}${digits}`;
  if (decpt >= digits.length) return `${sign}${digits}${'0'.repeat(decpt - digits.length)}.0`;
  return `${sign}${digits.slice(0, decpt)}.${digits.slice(decpt)}`;
}

// Locate the number values written as JSON floats (a '.' or an
// exponent in the lexeme) in raw request text, by path. Python's
// json keeps int and float apart (1 vs 1.0 hash differently);
// a JS number cannot, so the HTTP boundary records which paths
// arrived as floats and the create_hash stamp follows the wire.
// Duplicate keys are last-wins, as in Python json.loads: a later
// occurrence replaces the recorded wire type of its whole subtree.
// The returned set also carries `intLexemes` (path -> lexeme) for
// integer values: a plain JSON.parse collapses integers beyond
// Number.MAX_SAFE_INTEGER to one Number, but Python keeps them
// distinct, so canonicalJson renders the recorded lexeme and
// neighbour payloads (9007199254740992 vs ...93) never replay.
// The HTTP boundary itself parses with wireJson.parseJsonText,
// which preserves those integers as BigInts, so the lexeme path
// also covers direct callers handing in JSON.parse'd bodies.
export function floatPathsFromJsonText(text) {
  const paths = new Set();
  const intLexemes = new Map();
  const isPrefix = (prefix, arr) =>
    prefix.length <= arr.length && prefix.every((v, idx) => v === arr[idx]);
  function clearAt(path) {
    for (const p of [...paths]) {
      if (isPrefix(path, JSON.parse(p))) paths.delete(p);
    }
    for (const p of [...intLexemes.keys()]) {
      if (isPrefix(path, JSON.parse(p))) intLexemes.delete(p);
    }
  }
  let i = 0;
  const skipWs = () => { while (i < text.length && ' \t\n\r'.includes(text[i])) i += 1; };
  function parseString() {
    let out = '';
    i += 1; // opening quote
    while (i < text.length) {
      const ch = text[i];
      if (ch === '"') { i += 1; return out; }
      if (ch === '\\') {
        const esc = text[i + 1];
        if (esc === 'u') {
          out += String.fromCharCode(parseInt(text.slice(i + 2, i + 6), 16));
          i += 6;
        } else {
          out += { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f' }[esc] ?? esc;
          i += 2;
        }
      } else {
        out += ch;
        i += 1;
      }
    }
    return out;
  }
  function parseValue(path) {
    skipWs();
    const ch = text[i];
    if (ch === '{') {
      i += 1;
      skipWs();
      if (text[i] === '}') { i += 1; return; }
      for (;;) {
        skipWs();
        const key = parseString();
        skipWs();
        i += 1; // ':'
        clearAt([...path, key]);
        parseValue([...path, key]);
        skipWs();
        if (text[i] === ',') { i += 1; continue; }
        i += 1; // '}'
        return;
      }
    }
    if (ch === '[') {
      i += 1;
      skipWs();
      if (text[i] === ']') { i += 1; return; }
      for (let idx = 0; ; idx += 1) {
        parseValue([...path, idx]);
        skipWs();
        if (text[i] === ',') { i += 1; continue; }
        i += 1; // ']'
        return;
      }
    }
    if (ch === '"') { parseString(); return; }
    if (ch === '-' || (ch >= '0' && ch <= '9')) {
      const start = i;
      while (i < text.length && /[-+0-9.eE]/.test(text[i])) i += 1;
      const lexeme = text.slice(start, i);
      if (/[.eE]/.test(lexeme)) paths.add(JSON.stringify(path));
      else intLexemes.set(JSON.stringify(path), lexeme === '-0' ? '0' : lexeme);
      return;
    }
    while (i < text.length && /[a-z]/.test(text[i])) i += 1;
  }
  try { parseValue([]); } catch { /* keep what was collected */ }
  paths.intLexemes = intLexemes;
  return paths;
}

// Python's sort_keys orders strings by Unicode code point, while
// JavaScript's default sort orders UTF-16 code units: U+E000 must
// come before U+10000, even though the latter's surrogate pair
// starts at U+D800. Iterating a string yields code points (lone
// surrogates as single units, matching Python's escaped forms).
export function compareCodePoints(a, b) {
  const ia = a[Symbol.iterator]();
  const ib = b[Symbol.iterator]();
  for (;;) {
    const na = ia.next();
    const nb = ib.next();
    if (na.done) return nb.done ? 0 : -1;
    if (nb.done) return 1;
    const ca = na.value.codePointAt(0);
    const cb = nb.value.codePointAt(0);
    if (ca !== cb) return ca - cb;
  }
}

// Canonical JSON for the create_hash stamp. `floatPaths` (from
// floatPathsFromJsonText) marks wire-float numbers. Without it
// (a direct in-memory caller) a number renders as JSON.stringify
// would put it on the wire — integral values as ints, the payload
// Python parses from `1` — while non-integral values can only be
// floats and keep the Python float rendering. Rendering integral
// in-memory numbers as floats would replay an int submission
// against a wire-float creation Python rejects as conflicting.
export function canonicalJson(value, floatPaths = null, path = []) {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'string') return pyJsonString(value);
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return pyFloatRepr(value);
    const pathKey = JSON.stringify(path);
    // A recorded wire integer lexeme wins over the parsed Number,
    // which may have rounded an unsafe integer to its neighbour.
    const lexeme = floatPaths?.intLexemes?.get?.(pathKey);
    if (lexeme !== undefined) return lexeme;
    const isFloat = floatPaths === null
      ? !Number.isInteger(value)
      : floatPaths.has(pathKey);
    return isFloat ? pyFloatRepr(value) : JSON.stringify(value);
  }
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (Array.isArray(value)) return `[${value.map((v, idx) => canonicalJson(v, floatPaths, [...path, idx])).join(', ')}]`;
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort(compareCodePoints);
  return `{${keys.map((k) => `${pyJsonString(k)}: ${canonicalJson(value[k], floatPaths, [...path, k])}`).join(', ')}}`;
}

function payloadHashFor(body, floatPaths) {
  return sha256Hex(canonicalJson(body, floatPaths ?? null));
}

// Replace the numbers a JSON.parse'd direct body collapsed beyond
// Number.MAX_SAFE_INTEGER with the exact integers their recorded
// wire lexemes name (BigInt outside the safe range, Number inside
// it — the parseJsonText shape), so the persisted record carries
// the wire value, not the rounded neighbour the hash correctly
// distinguishes. Only plain objects/arrays are rebuilt; anything
// else (and any path not recorded) passes through untouched.
const MAX_SAFE_BIGINT = 9007199254740991n;
export function restoreIntLexemes(value, floatPaths, path = []) {
  const lexemes = floatPaths?.intLexemes;
  if (!lexemes?.size) return value;
  const lexeme = lexemes.get(JSON.stringify(path));
  if (lexeme !== undefined && (typeof value === 'number' || typeof value === 'bigint')) {
    const bi = BigInt(lexeme);
    return bi <= MAX_SAFE_BIGINT && bi >= -MAX_SAFE_BIGINT ? Number(bi) : bi;
  }
  if (Array.isArray(value)) {
    return value.map((item, idx) => restoreIntLexemes(item, floatPaths, [...path, idx]));
  }
  if (value !== null && typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return value;
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      Object.defineProperty(out, k, {
        value: restoreIntLexemes(v, floatPaths, [...path, k]),
        enumerable: true, configurable: true, writable: true,
      });
    }
    return out;
  }
  return value;
}

// The single hash a replay must match: the wire-faithful rendering
// when floatPaths is known (1 and 1.0 are different Python payloads
// and conflict), otherwise the in-memory rendering canonicalJson
// stamps for direct callers. Accepting any other rendering would
// replay a payload Python rejects as conflicting.
function createHashMatches(body, floatPaths, stored) {
  return stored === payloadHashFor(body, floatPaths);
}

export function sha256Hex(text) {
  return createHash('sha256').update(text).digest('hex');
}

function clean(rec) {
  if (rec == null) return rec;
  const out = {};
  for (const [k, v] of Object.entries(structuredClone(rec))) {
    if (!k.startsWith('_')) {
      // defineProperty, not assignment, so a "__proto__" key stays
      // an ordinary own data property in the response.
      Object.defineProperty(out, k, {
        value: v, enumerable: true, configurable: true, writable: true,
      });
    }
  }
  return out;
}

// ---- shared validation (service.py) ----

export function validateGoalQuest(repo, leader, goalId, quest, noGoalReason) {
  if (goalId === 'none') {
    if (!readable(noGoalReason)) {
      throw err(422, 'validation_failed', 'goal_id none needs no_goal_reason', 'no_goal_reason');
    }
    if (quest !== 'misc') {
      throw err(422, 'invalid_quest', 'goal_id none requires quest misc', 'quest');
    }
    return null;
  }
  if (quest === 'misc') {
    if (goalId) {
      const goal = repo.getGoal(goalId);
      if (!goal || goal.leader !== leader) {
        throw err(422, 'invalid_quest', 'goal_id does not name a goal of this leader', 'goal_id');
      }
      if (goal.state !== 'active') {
        throw err(422, 'invalid_quest', 'goal is not active', 'goal_id');
      }
      return goal;
    }
    return null;
  }
  const questRec = repo.getQuest(quest ?? '');
  if (!questRec || questRec.leader !== leader) {
    throw err(422, 'invalid_quest', 'quest does not name a quest of this leader', 'quest');
  }
  if (questRec.state === 'done' || questRec.state === 'dropped') {
    throw err(422, 'closed_quest', 'a closed quest takes no new objective', 'quest');
  }
  if (questRec.state !== 'active') {
    throw err(422, 'invalid_quest', 'quest is not active', 'quest');
  }
  if (!goalId || goalId !== questRec.goal_id) {
    throw err(422, 'invalid_quest', 'quest is not under goal_id', 'goal_id');
  }
  const goal = repo.getGoal(goalId);
  if (!goal || goal.leader !== leader || goal.state !== 'active') {
    throw err(422, 'invalid_quest', 'goal_id does not name an active goal', 'goal_id');
  }
  return goal;
}

export function advisories(record) {
  const out = [];
  if (!readable(record?.label)) {
    out.push('missing_label: add a short label (verb + object)');
  }
  if (!record?.dealer_issue
      && (!readable(record?.done_tier) || !readable(record?.done_check))) {
    out.push('missing_done_check: add done_tier and done_check');
  }
  if (record?.action_class == null) {
    out.push('missing_action_class: no action_class (missing action_class never auto-starts)');
  }
  const ask = record?.ask;
  if (typeof ask === 'string' && ask.includes('?')) {
    out.push('ask_question: ask is a question; write an imperative or noun phrase');
  }
  return out;
}

function withAdvisories(record) {
  const out = clean(record);
  // Write warnings attached by commitObjectiveWrite (named wait /
  // merged-link codes) lead; the advisory strings follow. The
  // attached warnings are transient response data, never stored.
  const writeWarnings = Array.isArray(record?.warnings) ? record.warnings : [];
  out.warnings = [...writeWarnings, ...advisories(record)];
  return out;
}

// Named write warnings as plain strings ("<code>: <message>"), the
// shape responses carry in `warnings` (and, joined, in the settle
// record's plain `warning` string).
export function formatObjectiveWarnings(warnings) {
  return (warnings ?? []).map((w) => `${w.code}: ${w.message}`);
}

// Whether a write touches any status field. Explicit touchedFields
// (the patch keys a handler writes) win; otherwise the diff against
// the previous row decides; a create (no previous row) always counts
// as touching, so the full write rules apply.
function statusFieldsTouched(record, previous, touchedFields) {
  if (touchedFields != null) {
    const set = touchedFields instanceof Set ? touchedFields : new Set(touchedFields);
    return STATUS_WRITE_FIELDS.some((f) => set.has(f));
  }
  if (previous == null) return true;
  return STATUS_WRITE_FIELDS.some(
    (f) => JSON.stringify(previous[f] ?? null) !== JSON.stringify(record[f] ?? null),
  );
}

export function validateMergedObjective(repo, record, { previous = null, touchedFields = null } = {}) {
  const warnings = [];
  const warn = (code, message, field) => warnings.push({ code, message, field });
  const statusTouched = statusFieldsTouched(record, previous, touchedFields);
  if (record?.asked_at != null) {
    const iso = normalizeAskedAt(record.asked_at);
    if (iso == null) throw err(422, 'validation_failed', 'invalid asked_at', 'asked_at');
    record.asked_at = iso;
  }
  if (record?.quest == null) {
    throw err(422, 'invalid_quest', 'missing quest', 'quest');
  }
  if (record.status === 'hold' && record.waiting_on != null && record.waiting_on !== 'none') {
    throw err(422, 'validation_failed', 'status hold needs waiting_on none', 'waiting_on');
  }
  // NOT-1927 (extending NOT-1905): the wait rules and the merged-link
  // rule warn instead of refusing. An otherwise valid write stands
  // and carries a named warning; the work view recomputes the same
  // codes from the stored row. Hard refusals stay for what cannot be
  // stored faithfully: a new dependency edge to a missing/canceled
  // objective or one closing a cycle (`dependency_invalid`, below),
  // malformed fields, and proposals naming no ask — plus, outside
  // this validator, scope, version conflicts and invalid bodies.
  // The board review's pinned-ask `stale_ask` is a different signal:
  // it refuses a decision rendered for an ask instance that has
  // since changed (a real concurrency conflict), and stays a refusal
  // in board-server.mjs.
  if (statusTouched) {
    if (readable(record.ask)) {
      const asked = String(record.asked_at || record.extra?.ask_updated || '').slice(0, 10);
      if (asked) {
        // NOT-1927 repair: an answer-event read failure surfaces by
        // name with its cause (stale_ask_unverifiable, mirroring the
        // Python newer_answer_check) instead of refusing the write
        // or silently reading as "no newer answer".
        let answerEvents = null;
        let staleError = null;
        try {
          answerEvents = repo.listObjectiveEvents(record.id || '', 'answer') ?? [];
        } catch (e) {
          staleError = String(e?.message ?? e);
        }
        if (staleError != null) {
          warn('stale_ask_unverifiable',
            `could not check whether a newer answer exists: ${staleError}`, 'ask');
        } else {
          const answerDates = [];
          for (const ev of answerEvents) {
            const d = String(ev.extra?.date || ev.at || '').slice(0, 10);
            if (d) answerDates.push(d);
          }
          for (const ans of record.extra?.answers ?? []) {
            if (ans && typeof ans === 'object' && ans.date) answerDates.push(String(ans.date).slice(0, 10));
          }
          if (answerDates.some((d) => d > asked)) {
            warn('stale_ask',
              'ask is still set but a newer answer exists; clear ask instead of asking again', 'ask');
          }
        }
      }
    }
    // The ask/check_by rules guard open rows (the read-side
    // invariants are open-only too): a done/canceled row is history,
    // and its stored wait fields are inert — e.g. record-to-done
    // with a final owner ask (parity R42) carries no check_by duty.
    const open = !['done', 'canceled'].includes(record.status);
    if (open && ['owner', 'other'].includes(record.waiting_on) && !readable(record.check_by)) {
      warn('check_by_required', 'waiting_on owner/other needs check_by', 'check_by');
    }
    if (open && record.waiting_on === 'owner' && !readable(record.ask)) {
      warn('ask_required', 'waiting_on owner needs a concrete ask', 'ask');
    }
    if (readable(record.ask) && record.waiting_on !== 'owner'
      && !['done', 'canceled'].includes(record.status)) {
      warn('ask_needs_owner_wait', 'a concrete ask needs waiting_on owner', 'waiting_on');
    }
    const depProblem = dependencyEdgeProblem(record, (id) => repo.getObjective(id));
    if (depProblem) {
      throw err(422, 'dependency_invalid', depProblem.message, 'depends_on');
    }
  }
  const props = record.proposal_ids;
  // Python `props or []` then `if props:` — an empty list skips.
  if (props && !(Array.isArray(props) && props.length === 0)) {
    if (!Array.isArray(props) || new Set(props).size !== props.length) {
      throw err(422, 'proposal_ids_invalid', 'proposal_ids must be a unique list', 'proposal_ids');
    }
    if (parseOffset(record.asked_at) == null) {
      throw err(422, 'proposal_ids_invalid',
        'proposal_ids needs asked_at with a UTC offset', 'asked_at');
    }
    const ask = record.ask ?? '';
    for (const pid of props) {
      if (!String(ask).includes(String(pid))) {
        throw err(422, 'proposal_ids_invalid', 'the ask must list every proposal id', 'proposal_ids');
      }
    }
  }
  if (!['done', 'canceled'].includes(record.status)
      && record.done_tier === 'merged' && !checkNamesRef(record)) {
    warn('merged_check_unresolvable',
      'done_tier merged needs a done_check naming a ticket, PR or Dealer link', 'done_check');
  }
  return warnings;
}

// The single commit function for objective writes (NOT-1769,
// NOT-1927): validate the merged row, then store it. Every objective
// write path — lifecycle handlers, settle/record paths, fake-mode
// create/update and routine creation — stores through here, so a
// hard refusal (422: dependency_invalid, malformed fields) happens
// before anything is stored and no event is appended by the caller,
// while a wait/merged-link problem warns: the write stands and the
// returned record carries its named warnings in `warnings`.
// Imports are the one exemption: activation stages legacy rows as
// they are. `previous` is the stored row being replaced (null on
// create); `touchedFields` names the fields the write sets, and
// status-write warnings apply only when one of STATUS_WRITE_FIELDS
// is touched (or inferred by diff when omitted). `extraValidate`
// runs after the shared rules (the routine firing validator) and
// may return further warnings, merged in by code. The attached
// `warnings` live only on the returned clone — never in the store.
export function commitObjectiveWrite(repo, record, previous = null, { touchedFields = null, extraValidate = null } = {}) {
  const warnings = validateMergedObjective(repo, record, { previous, touchedFields });
  if (extraValidate) {
    const extraWarnings = extraValidate(record);
    if (Array.isArray(extraWarnings)) {
      const seen = new Set(warnings.map((w) => w.code));
      for (const w of extraWarnings) {
        if (w && !seen.has(w.code)) { warnings.push(w); seen.add(w.code); }
      }
    }
  }
  const saved = repo.upsertObjective(record);
  if (warnings.length && saved && typeof saved === 'object') {
    saved.warnings = formatObjectiveWarnings(warnings);
  }
  return saved;
}

// ---- base records ----

export function baseObjective(leader, body, oid, session) {
  const rec = {
    id: oid, leader, title: body?.title ?? '',
    label: body?.label ?? null,
    owner: body?.owner || `leader:${leader}`,
    session: session ?? null, raised_in: session ?? null,
    status: 'active', waiting_on: 'none', check_by: null,
    goal_id: null, quest: 'misc', no_goal_reason: null, parent: null,
    depends_on: [], keys: [], skip: false, action_class: null,
    done_tier: null, done_check: null, client: null, wake: false,
    handed_over: false, reported: false, ask: null, asked_at: null,
    proposal_ids: [], recommendations: null, dealer_issue: null,
    routine_id: null, routine_firing_id: null,
    form: body?.form ?? null, version: 1, extra: {},
  };
  return mergeObjectiveFields(rec, body ?? {});
}

// Port of routines.py insert_routine_objective: hash-replays a
// repeated given id, stamps create_hash, validates, upserts and
// emits objective.created. Callers hold repo.atomic() so a firing
// commits together or not at all. Returns [status, record, created].
export function insertRoutineObjective(repo, clock, leader, body, session, { validateMerged = null, floatPaths = null } = {}) {
  const givenId = body?.id;
  const payloadHash = payloadHashFor(body, floatPaths);
  const existing = repo.getObjective(givenId);
  if (existing) {
    if (existing.leader !== leader) {
      throw err(404, 'not_found', 'objective not found', 'id');
    }
    if (createHashMatches(body, floatPaths, existing.extra?.create_hash)) return [200, existing, false];
    throw err(409, 'payload_conflict', 'id already exists with a different payload', 'id');
  }
  // Persist the lexeme-restored body: with a JSON.parse'd direct
  // body the hash above already names the exact wire integers, and
  // the stored record must carry those values, not their rounded
  // Number neighbours.
  const rec = baseObjective(leader, restoreIntLexemes(body, floatPaths), givenId, session);
  rec.extra = { ...(rec.extra ?? {}), create_hash: payloadHash };
  const saved = commitObjectiveWrite(repo, rec, null, { extraValidate: validateMerged });
  repo.appendEvent({
    type: 'objective.created', leader, entity_id: givenId,
    at: clock.nowIso(), body: { form: body?.form || 'routine' },
  });
  return [201, saved, true];
}

// ---- handlers ----

export const SERVE_LIFECYCLE_OPERATIONS = Object.freeze([
  'createObjective', 'updateObjective', 'addEvidence', 'answerObjective',
  'askObjective', 'reportObjective', 'holdObjective', 'resumeObjective',
  'handoverObjective', 'acceptObjective',
]);

export function createServeLifecycleHandlers(repo, clock) {
  const appendEvent = (type, leader, entityId, body = {}) =>
    repo.appendEvent({ type, leader, entity_id: entityId, at: clock.nowIso(), body });

  function objectiveInLeader(ctx) {
    const obj = repo.getObjective(ctx.params.id);
    if (!obj) throw err(404, 'not_found', `objective ${ctx.params.id} not found`, 'id');
    const leader = ctx.params.l;
    if (leader && obj.leader !== leader) {
      throw err(404, 'not_found', 'objective not found', 'id');
    }
    return obj;
  }

  function explicitOid(leader, body) {
    const raw0 = body?.id;
    if (!readable(raw0)) return null;
    const raw = String(raw0).trim();
    return raw.includes('/') ? raw : `${leader}/${raw}`;
  }

  function nextOid(leader) {
    return `${leader}/O${nextNumbered(repo.listObjectives(leader).map((o) => o.id), `${leader}/O`)}`;
  }

  function anchor(leader, body) {
    const parentId = body?.parent;
    if (!readable(parentId)) {
      throw err(422, 'invalid_parent', 'parent is required', 'parent');
    }
    const parent = repo.getObjective(parentId);
    if (!parent || parent.leader !== leader) {
      throw err(422, 'invalid_parent', 'parent does not name an objective of this leader', 'parent');
    }
    if (parent.status === 'canceled') {
      throw err(422, 'canceled_anchor', 'a canceled anchor is refused', 'parent');
    }
    return parent;
  }

  function nextEventId(obj) {
    const existing = repo.listObjectiveEvents(obj.id).map((e) => e.id);
    return `${obj.id}/E${nextNumbered(existing, `${obj.id}/E`)}`;
  }

  function history(record, entry) {
    const out = structuredClone(record);
    const extra = { ...(out.extra ?? {}) };
    extra.history = [...(extra.history ?? []), entry];
    out.extra = extra;
    return out;
  }

  function appendObjectiveEvent(obj, kind, text, extra = null) {
    const ev = {
      id: nextEventId(obj), objective_id: obj.id,
      leader: obj.leader ?? null, kind, body: text,
      at: clock.nowIso(),
    };
    if (extra) ev.extra = extra;
    return ev;
  }

  function stampKept(rec, obj) {
    rec.session = obj.session ?? null;
    rec.raised_in = obj.raised_in ?? null;
    return rec;
  }

  function createRoutine(ctx, leader, body, token) {
    const givenId = body.id;
    if (!readable(givenId)) {
      throw err(422, 'validation_failed', 'routine creation needs the given id', 'id');
    }
    const quest = body.quest || 'misc';
    const canonicalBody = { ...structuredClone(body), quest, form: 'routine' };
    const floatPaths = ctx.floatPaths ?? null;
    const existing = repo.getObjective(givenId);
    if (existing) {
      if (existing.leader !== leader) {
        throw err(404, 'not_found', 'objective not found', 'id');
      }
      if (createHashMatches(canonicalBody, floatPaths, existing.extra?.create_hash)) return [200, clean(existing), {}];
      throw err(409, 'payload_conflict', 'id already exists with a different payload', 'id');
    }
    if (quest !== 'misc') {
      validateGoalQuest(repo, leader, body.goal_id, quest, body.no_goal_reason);
    }
    const [, saved] = insertRoutineObjective(repo, clock, leader, canonicalBody, sessionLabelOf(body, token), {
      validateMerged: (rec) => validateMergedObjective(repo, rec),
      floatPaths,
    });
    return [201, clean(saved), {}];
  }

  function createChild(leader, body, token) {
    const parent = anchor(leader, body);
    // HF-1: the resolved label (explicit body session wins over the
    // token session) is the child's chat; the Dealer-link rule compares
    // that label to the parent's chat.
    const label = sessionLabelOf(body, token);
    const dealerNamed = readable(body.dealer_issue);
    if (dealerNamed && label !== (parent.session ?? null)) {
      throw err(422, 'other_session',
        "Dealer links move only from a session that is the parent's", 'dealer_issue');
    }
    const oid = explicitOid(leader, body) || nextOid(leader);
    if (repo.getObjective(oid)) {
      throw err(409, 'payload_conflict', `objective ${oid} already exists`, 'id');
    }
    const rec = baseObjective(leader, body, oid, label);
    rec.goal_id = parent.goal_id ?? null;
    rec.quest = parent.quest ?? 'misc';
    rec.owner = parent.owner ?? null;
    rec.parent = parent.id;
    rec.dealer_issue = dealerNamed ? body.dealer_issue : null;
    rec.session = label;
    rec.raised_in = label;
    const saved = commitObjectiveWrite(repo, rec);
    appendEvent('objective.created', leader, oid, { form: 'child', parent: parent.id });
    return [201, withAdvisories(saved), {}];
  }

  function createLeftover(leader, body, token) {
    const anchorRec = anchor(leader, body);
    const oid = nextOid(leader);
    const label = sessionLabelOf(body, token);
    const rec = baseObjective(leader, body, oid, label);
    rec.goal_id = anchorRec.goal_id ?? null;
    rec.quest = anchorRec.quest ?? 'misc';
    rec.owner = anchorRec.owner ?? null;
    rec.parent = anchorRec.id;
    rec.session = label;
    rec.raised_in = label;
    const saved = commitObjectiveWrite(repo, rec);
    appendEvent('objective.created', leader, oid, { form: 'leftover', parent: anchorRec.id });
    return [201, withAdvisories(saved), {}];
  }

  return {
    createObjective(ctx) {
      const leader = ctx.params.l;
      // Direct callers may hand in a JSON.parse'd body whose unsafe
      // integers collapsed to neighbouring Numbers; ctx.floatPaths
      // carries the wire lexemes, so restore them before any create
      // form builds its record (new/child/leftover included, not
      // only the routine path through insertRoutineObjective).
      const body = restoreIntLexemes(ctx.body ?? {}, ctx.floatPaths ?? null);
      const token = ctx.token ?? {};
      const form = body.form || 'new';
      if (!readable(body.title) && !readable(body.label)) {
        throw err(422, 'title_required', 'a readable label or title is required', 'title');
      }
      return repo.atomic(() => {
        if (form === 'request') {
          // NOT-1928: retired creation path (the HTTP boundary refuses
          // first; direct handler callers get the same explicit answer).
          // Nothing is stored and no delivered/created event is recorded.
          throw err(422, 'unsupported_form',
            'form=request is unsupported and retired: nothing was stored; deliver cross-leader messages through the host wake/inbox instead', 'form');
        }
        if (form === 'routine') {
          return createRoutine(ctx, leader, body, token);
        }
        if (form === 'child') return createChild(leader, body, token);
        if (form === 'leftover') return createLeftover(leader, body, token);
        const goalId = body.goal_id ?? null;
        const quest = body.quest || 'misc';
        validateGoalQuest(repo, leader, goalId, quest, body.no_goal_reason);
        const oid = explicitOid(leader, body) || nextOid(leader);
        if (repo.getObjective(oid)) {
          throw err(409, 'payload_conflict', `objective ${oid} already exists`, 'id');
        }
        const label = sessionLabelOf(body, token);
        const rec = baseObjective(leader, body, oid, label);
        rec.goal_id = goalId;
        rec.quest = quest;
        rec.session = label;
        rec.raised_in = label;
        const saved = commitObjectiveWrite(repo, rec);
        appendEvent('objective.created', leader, oid, { form: 'new' });
        return [201, withAdvisories(saved), {}];
      });
    },

    updateObjective(ctx) {
      const leader = ctx.params.l;
      const patch = { ...restoreIntLexemes(ctx.body ?? {}, ctx.floatPaths ?? null) };
      return repo.atomic(() => {
        const obj = objectiveInLeader(ctx);
        // Compare inside the write transaction (BEGIN IMMEDIATE on SQLite).
        // A lead-bearing patch always requires the expected version.
        // Any other patch that presents an If-Match is likewise a
        // conditional write: the HTTP boundary pre-check races with a
        // concurrent commit, so the expectation must be re-checked
        // against the row re-read here — otherwise two writers that
        // read the same version both succeed and the later
        // replacement patch (e.g. a knowledge_uploads array built from
        // the stale read) silently overwrites the earlier writer's
        // registration while its caller was told success. A patch
        // presenting no If-Match keeps the unconditional behaviour.
        const ifMatchHeader = ctx.headers?.['if-match'];
        const ifMatchPresented = ifMatchHeader != null && String(ifMatchHeader).trim() !== '';
        if (('lead' in patch || ifMatchPresented)
          && parseIfMatchHeader(ifMatchHeader) !== obj.version) {
          throw err(409, 'version_conflict', 'Objective version changed', 'If-Match');
        }
        for (const bad of ['handed_over', 'evidence', 'answers', 'answer']) {
          if (bad in patch) throw err(422, 'immutable_field', `${bad} cannot change via update`, bad);
        }
        if ('id' in patch && patch.id !== obj.id) {
          throw err(422, 'immutable_field', 'id cannot change', 'id');
        }
        if ('form' in patch && patch.form != null && patch.form !== obj.form) {
          throw err(422, 'immutable_field', 'form cannot change', 'form');
        }
        if (['done', 'canceled'].includes(patch.status)) {
          throw err(422, 'direct_close', 'status done/canceled cannot be set directly', 'status');
        }
        if ('proposal_ids' in patch && patch.proposal_ids != null) {
          const props = patch.proposal_ids;
          if (!Array.isArray(props) || new Set(props).size !== props.length) {
            throw err(422, 'proposal_ids_invalid', 'proposal_ids must be a unique list', 'proposal_ids');
          }
        }
        const merged = mergeObjectiveFields(obj, patch);
        // HF-1: an explicit session label restamps the chat (raised_in
        // never moves); an absent label preserves the stored chat.
        merged.session = hasExplicitSession(patch)
          ? sessionLabelOf(patch, ctx.token ?? {})
          : obj.session ?? null;
        merged.raised_in = obj.raised_in ?? null;
        merged.id = obj.id;
        merged.leader = obj.leader ?? null;
        if (merged.quest != null) {
          validateGoalQuest(repo, leader, merged.goal_id, merged.quest || 'misc', merged.no_goal_reason);
        }
        const saved = commitObjectiveWrite(repo, merged, obj, { touchedFields: Object.keys(patch) });
        appendEvent('objective.updated', leader, saved.id, {
          fields: Object.keys(patch).sort(),
          ...('lead' in patch ? { lead_from: obj.lead ?? null, lead_to: saved.lead } : {}),
        });
        return [200, withAdvisories(saved), {}];
      });
    },

    addEvidence(ctx) {
      const body = ctx.body ?? {};
      const text = body.body ?? '';
      if (typeof text !== 'string' || !readable(text)) {
        throw err(422, 'validation_failed', 'evidence body is required', 'body');
      }
      return repo.atomic(() => {
        const obj = objectiveInLeader(ctx);
        const ev = appendObjectiveEvent(obj, 'evidence', text);
        appendEvent('objective.evidence', obj.leader ?? null, obj.id, { body: text, event_id: ev.id });
        ev.seq = repo.revision;
        ev.revision = repo.revision;
        repo.putObjectiveEvent(ev);
        return [200, clean(ev), {}];
      });
    },

    answerObjective(ctx) {
      const body = restoreIntLexemes(ctx.body ?? {}, ctx.floatPaths ?? null);
      let text = body.body;
      if (text === undefined) text = body.text ?? '';
      if (typeof text !== 'string' || text.includes('\n') || text.includes('\r')) {
        throw err(422, 'validation_failed', 'an answer is one line', 'body');
      }
      if (!readable(text)) {
        throw err(422, 'validation_failed', 'an answer is required', 'body');
      }
      const deferred = Boolean(body.deferred);
      const extra = { date: clock.todayIso(), deferred };
      if (body.correction != null) extra.correction = body.correction;
      return repo.atomic(() => {
        const obj = objectiveInLeader(ctx);
        // NOT-1769: validate the merged objective before appending
        // the answer events — a refusal must store nothing at all.
        let merged = null;
        if (obj.ask != null) {
          merged = mergeObjectiveFields(obj, { ask: null, waiting_on: 'none', proposal_ids: [] });
          merged.session = obj.session ?? null;
          merged.raised_in = obj.raised_in ?? null;
          merged.extra = { ...(merged.extra ?? {}), ask_updated: clock.todayIso() };
          validateMergedObjective(repo, merged, { previous: obj, touchedFields: ['ask', 'waiting_on'] });
        }
        const ev = appendObjectiveEvent(obj, 'answer', text, extra);
        appendEvent('objective.answer', obj.leader ?? null, obj.id,
          { body: text, deferred, event_id: ev.id });
        ev.seq = repo.revision;
        ev.revision = repo.revision;
        repo.putObjectiveEvent(ev);
        let saved = null;
        if (merged) {
          saved = commitObjectiveWrite(repo, merged, obj, { touchedFields: ['ask', 'waiting_on'] });
        }
        const out = clean(ev);
        // An answer is never refused for a wait/merged problem on
        // the row it touches (NOT-1927); any named warnings ride
        // the answer response (the stored answer is unaffected).
        if (Array.isArray(saved?.warnings) && saved.warnings.length) {
          out.warnings = [...saved.warnings];
        }
        return [200, out, {}];
      });
    },

    askObjective(ctx) {
      const body = restoreIntLexemes(ctx.body ?? {}, ctx.floatPaths ?? null);
      if (!readable(body.ask)) {
        throw err(422, 'ask_required', 'ask is required', 'ask');
      }
      return repo.atomic(() => {
        const obj = objectiveInLeader(ctx);
        // NOT-1769: the ask route sets waiting_on owner itself, so
        // asking stays one call; check_by is required (stored or
        // supplied, enforced by the commit write rules).
        const patch = { ask: body.ask, asked_at: clock.nowIso(), waiting_on: 'owner' };
        if ('check_by' in body) patch.check_by = body.check_by;
        const merged = stampKept(mergeObjectiveFields(obj, patch), obj);
        const saved = commitObjectiveWrite(repo, merged, obj, { touchedFields: Object.keys(patch) });
        appendEvent('objective.asked', ctx.params.l, saved.id, { ask: body.ask });
        return [200, clean(saved), {}];
      });
    },

    reportObjective(ctx) {
      const body = ctx.body ?? {};
      return repo.atomic(() => {
        const obj = objectiveInLeader(ctx);
        const merged = stampKept(
          mergeObjectiveFields(obj, { reported: 'reported' in body ? body.reported : true }), obj);
        const saved = commitObjectiveWrite(repo, merged, obj, { touchedFields: ['reported'] });
        appendEvent('objective.reported', ctx.params.l, saved.id, { reported: saved.reported ?? null });
        return [200, clean(saved), {}];
      });
    },

    holdObjective(ctx) {
      return repo.atomic(() => {
        const obj = objectiveInLeader(ctx);
        if (['done', 'canceled'].includes(obj.status)) {
          throw err(422, 'validation_failed', 'a closed objective cannot be held', 'status');
        }
        const merged = stampKept(mergeObjectiveFields(obj, {
          status: 'hold', waiting_on: 'none', ask: null, proposal_ids: [],
        }), obj);
        const saved = commitObjectiveWrite(repo, merged, obj, {
          touchedFields: ['status', 'waiting_on', 'ask'],
        });
        appendEvent('objective.held', ctx.params.l, saved.id);
        return [200, clean(saved), {}];
      });
    },

    resumeObjective(ctx) {
      const [ownerQuote, source] = requireOwnerQuote(ctx.body ?? {});
      return repo.atomic(() => {
        const obj = objectiveInLeader(ctx);
        if (obj.status !== 'hold') {
          throw err(409, 'validation_failed', 'only a held objective can resume', 'status');
        }
        let merged = stampKept(mergeObjectiveFields(obj, { status: 'active' }), obj);
        merged = history(merged, {
          action: 'resume', owner_quote: ownerQuote, source, at: clock.nowIso(),
        });
        const saved = commitObjectiveWrite(repo, merged, obj, { touchedFields: ['status'] });
        appendEvent('objective.resumed', ctx.params.l, saved.id, { owner_quote: ownerQuote, source });
        return [200, clean(saved), {}];
      });
    },

    handoverObjective(ctx) {
      const body = restoreIntLexemes(ctx.body ?? {}, ctx.floatPaths ?? null);
      return repo.atomic(() => {
        const obj = objectiveInLeader(ctx);
        if (['done', 'canceled'].includes(obj.status)) {
          throw err(422, 'validation_failed', 'a closed objective cannot be handed over', 'status');
        }
        const patch = { handed_over: true };
        const to = 'to' in body ? body.to : '';
        const note = 'note' in body ? body.note : null;
        if (typeof to === 'string' && /^leader:.+$/.test(to)) patch.owner = to;
        let merged = stampKept(mergeObjectiveFields(obj, patch), obj);
        if (to && !String(to).startsWith('leader:')) {
          merged.extra = { ...(merged.extra ?? {}), handed_to: to };
        }
        merged = history(merged, { action: 'handover', to, note, at: clock.nowIso() });
        const saved = commitObjectiveWrite(repo, merged, obj, { touchedFields: Object.keys(patch) });
        appendEvent('objective.handed_over', ctx.params.l, saved.id, { to, note });
        return [200, clean(saved), {}];
      });
    },

    acceptObjective(ctx) {
      return repo.atomic(() => {
        const obj = objectiveInLeader(ctx);
        if (!obj.handed_over) {
          throw err(409, 'not_handed_over', 'objective is not handed over', 'handed_over');
        }
        let merged = stampKept(mergeObjectiveFields(obj, { handed_over: false }), obj);
        merged.extra = { ...(merged.extra ?? {}), accepted_at: clock.nowIso() };
        merged = history(merged, { action: 'accept', at: clock.nowIso() });
        const saved = commitObjectiveWrite(repo, merged, obj, { touchedFields: ['handed_over'] });
        appendEvent('objective.accepted', ctx.params.l, saved.id);
        return [200, clean(saved), {}];
      });
    },
  };
}

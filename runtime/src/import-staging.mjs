// Import staging and normalization: port of the staging half of
// src/quest_service/service.py (`_stage_import`, `_normalize_row`,
// `_import_objective`, `_base_objective`).
//
// Staging is a pure read over the repository (it consults the
// committed goals/quests to judge quest rows): it normalizes
// legacy spellings into canonical field names, records every fix
// in the report, lists rows that must never reach live storage in
// `invalid` (including action_class values outside the OpenAPI
// enum — an unsupported class stored live would fail response
// validation on every leader read), and refuses whole-manifest
// problems (missing/partial payloads, duplicate ids) with the
// Python wire errors. The staged record keeps the Python store
// format: normalized payload, per-leader counts, and an `extra`
// carrying original_bytes (json.dumps with sort_keys), the report,
// invalid_ids, leaders and history — written by the handlers in
// handlers.mjs.

import { ApiError } from './errors.mjs';
import { PythonFloat, pythonFloatRepr } from './python-json.mjs';
import { mergeObjectiveFields } from './repository.mjs';

const err = (status, code, message, field = null) => new ApiError(status, code, message, field);

const PLACEHOLDERS = new Set(['', '?', '...', 'todo', 'tbd', 'wip', 'n/a', 'none', 'null']);

// service.py `_readable`: a string that is more than a placeholder
// and carries at least one alphanumeric character.
export function readableValue(value) {
  return typeof value === 'string'
    && !PLACEHOLDERS.has(value.trim().toLowerCase())
    && /[\p{L}\p{N}]/u.test(value.trim());
}

const OBJECTIVE_LEGACY = {
  goal: 'goal_id', quest_id: 'quest', waitingOn: 'waiting_on',
  checkBy: 'check_by', parent_id: 'parent', dependsOn: 'depends_on',
  doneTier: 'done_tier', doneCheck: 'done_check',
  noGoalReason: 'no_goal_reason', actionClass: 'action_class',
  routineId: 'routine_id', routineFiringId: 'routine_firing_id',
  dealerIssue: 'dealer_issue', proposalIds: 'proposal_ids',
  askedAt: 'asked_at', handedOver: 'handed_over', name: 'title',
};
const QUEST_LEGACY = { status: 'state', goal: 'goal_id', doneWhen: 'done_when', name: 'title' };
const GOAL_LEGACY = { name: 'title', status: 'state' };
const STATUS_SYNONYMS = {
  'in-progress': 'active', in_progress: 'active', pending: 'active',
  complete: 'done', completed: 'done', cancelled: 'canceled',
  paused: 'hold', 'on-hold': 'hold', on_hold: 'hold',
};
const GOAL_STATE_SYNONYMS = { paused: 'inactive', archived: 'inactive', complete: 'inactive' };
const OBJECTIVE_STATUSES = new Set(['active', 'waiting', 'review', 'hold', 'done', 'canceled']);
const WAITING = new Set(['owner', 'run', 'other', 'none']);

// The OpenAPI enum for Objective.action_class (null/absent stay
// valid). Derived from the document when the caller supplies one,
// exactly as service.py derives it from OPENAPI; the fallback is
// the currently frozen document's enum.
export const FALLBACK_ACTION_CLASSES = Object.freeze([
  'internal', 'money', 'owner-time', 'goal-scope', 'outward-facing', 'deploy',
]);

export function actionClassesFromDoc(doc) {
  const enumValues = doc?.components?.schemas?.Objective?.properties?.action_class?.enum;
  if (!Array.isArray(enumValues)) return [...FALLBACK_ACTION_CLASSES];
  return enumValues.filter((v) => v !== null);
}

const isPlainObject = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
const has = (obj, k) => Object.prototype.hasOwnProperty.call(obj ?? {}, k);
// dict.get(k, default): the default applies only when the key is
// absent, never when it is present with a null value.
const getOr = (obj, k, fallback) => (has(obj, k) ? obj[k] : fallback);

// Assign an own enumerable property even for "__proto__", where a
// plain assignment would retarget the receiver's prototype and
// silently drop the entry. User-supplied keys (leader names, row
// fields) can be "__proto__"; Python dicts preserve them. The
// receiver stays a plain object, so JSON serialization, structured
// cloning and deep-equal against ordinary literals all keep working.
export function setOwn(obj, key, value) {
  if (key === '__proto__') {
    Object.defineProperty(obj, key, {
      value, writable: true, enumerable: true, configurable: true,
    });
  } else {
    obj[key] = value;
  }
  return obj;
}

// Python number formatting for json.dumps. Plain JS numbers carry
// no int/float distinction, so integral values below 1e16 take the
// Python int form (manifest ints — counts, priorities, versions —
// are all in this range; rendering them via BigInt also avoids
// JSON.stringify's exponent switch), while larger magnitudes that
// are integer-valued doubles and all non-integers take Python's
// float repr (pythonFloatRepr), since no manifest int reaches
// them and Python floats there use exponent form. Values parsed
// through parsePythonJson keep the distinction the wire carried:
// a PythonFloat is always a Python float, however integral its
// value (1.0 -> "1.0", -0.0 -> "-0.0", 1e2 -> "100.0").
function pythonNumber(value) {
  if (!Number.isFinite(value)) return 'null';
  if (Number.isInteger(value) && Math.abs(value) < 1e16) return BigInt(value).toString();
  return pythonFloatRepr(value);
}

// Python sort_keys orders strings by Unicode codepoint; JS's
// default sort orders by UTF-16 code unit, which disagrees
// when an astral character (lead surrogate below U+FFFD) meets
// a high BMP character. Compare codepoint by codepoint so the
// canonical dumps — original_bytes and the idempotency hash —
// match CPython byte for byte on such keys too.
function pythonKeyCompare(a, b) {
  const ac = [...a];
  const bc = [...b];
  const n = Math.min(ac.length, bc.length);
  for (let i = 0; i < n; i += 1) {
    const d = ac[i].codePointAt(0) - bc[i].codePointAt(0);
    if (d !== 0) return d;
  }
  return ac.length - bc.length;
}

// Python json.dumps(value, sort_keys=True, default=str) for the
// JSON-shaped payloads an import carries: sorted keys, ", " /
// ": " separators, ensure_ascii escaping.
export function pythonJsonDumpsSorted(value) {
  if (value === null) return 'null';
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'string') return pythonJsonString(value);
  // A PythonFloat (or any Number object carrying one) keeps the
  // float type the wire literal had, however integral its value.
  if (value instanceof PythonFloat || value instanceof Number) {
    return pythonFloatRepr(value.valueOf());
  }
  if (typeof value === 'number') return pythonNumber(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (Array.isArray(value)) return `[${value.map(pythonJsonDumpsSorted).join(', ')}]`;
  if (isPlainObject(value)) {
    const parts = Object.keys(value).sort(pythonKeyCompare)
      .map((k) => `${pythonJsonString(k)}: ${pythonJsonDumpsSorted(value[k])}`);
    return `{${parts.join(', ')}}`;
  }
  return pythonJsonString(String(value));
}

function pythonJsonString(s) {
  let out = '"';
  for (const ch of s) {
    const code = ch.codePointAt(0);
    if (ch === '"') out += '\\"';
    else if (ch === '\\') out += '\\\\';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (ch === '\b') out += '\\b';
    else if (ch === '\f') out += '\\f';
    else if (code < 0x20) out += `\\u${code.toString(16).padStart(4, '0')}`;
    else if (code < 0x80) out += ch;
    else if (code <= 0xffff) out += `\\u${code.toString(16).padStart(4, '0')}`;
    else {
      const fixed = code - 0x10000;
      const hi = 0xd800 + (fixed >> 10);
      const lo = 0xdc00 + (fixed & 0x3ff);
      out += `\\u${hi.toString(16).padStart(4, '0')}\\u${lo.toString(16).padStart(4, '0')}`;
    }
  }
  return `${out}"`;
}

// Port of service.py `_normalize_row`: legacy aliases and status
// synonyms are rewritten to canonical values and every rewrite is
// appended to the report. An alias never overwrites a canonical
// key the row also carries (the canonical value wins, silently,
// matching Python).
export function normalizeRow(kind, row, leader, report) {
  const legacy = { objective: OBJECTIVE_LEGACY, quest: QUEST_LEGACY, goal: GOAL_LEGACY }[kind];
  const src = isPlainObject(row) ? row : {};
  const rowId = src.id || `<${kind}@${leader}>`;
  const out = {};
  for (const [key, value] of Object.entries(src)) {
    if (has(legacy, key)) {
      const canonical = legacy[key];
      report.push({
        id: rowId, kind, field: key, to: canonical, from: structuredClone(value), to_value: structuredClone(value),
      });
      if (!has(src, canonical)) setOwn(out, canonical, structuredClone(value));
      continue;
    }
    if (kind === 'objective' && key === 'status' && has(STATUS_SYNONYMS, value)) {
      const mapped = STATUS_SYNONYMS[value];
      report.push({ id: rowId, kind, field: 'status', to: 'status', from: value, to_value: mapped });
      out[key] = mapped;
      continue;
    }
    if (kind === 'goal' && key === 'state' && has(GOAL_STATE_SYNONYMS, value)) {
      const mapped = GOAL_STATE_SYNONYMS[value];
      report.push({ id: rowId, kind, field: 'state', to: 'state', from: value, to_value: mapped });
      out[key] = mapped;
      continue;
    }
    setOwn(out, key, structuredClone(value));
  }
  if (kind === 'objective') {
    const rowLeader = out.leader || leader;
    out.leader = rowLeader;
    if (!out.owner) {
      out.owner = `leader:${rowLeader}`;
      report.push({
        id: rowId, kind, field: 'owner', to: 'owner', from: null, to_value: out.owner,
      });
    }
  }
  return out;
}

// Port of service.py `_stage_import`. Returns
// {normalized, report, invalid, counts} or throws the Python
// ApiError for whole-manifest refusals.
export function stageImport(repo, payload, defaultLeader, { actionClasses = FALLBACK_ACTION_CLASSES } = {}) {
  if (!isPlainObject(payload) || Object.keys(payload).length === 0) {
    throw err(422, 'validation_failed', 'a complete manifest payload is required', 'payload');
  }
  let sectionsByLeader;
  if (isPlainObject(payload.leaders) && Object.keys(payload.leaders).length > 0) {
    sectionsByLeader = payload.leaders;
  } else {
    if (!defaultLeader) {
      throw err(422, 'validation_failed', 'import leader is required', 'leader');
    }
    sectionsByLeader = { [defaultLeader]: payload };
  }
  // Duplicate ids inside one kind/leader reject the whole manifest.
  for (const [leader, sections] of Object.entries(sectionsByLeader)) {
    if (!isPlainObject(sections) || !['goals', 'quests', 'objectives'].some((k) => has(sections, k))) {
      throw err(422, 'validation_failed',
        'a complete manifest lists goals, quests or objectives per leader', 'payload');
    }
    for (const kind of ['goals', 'quests', 'objectives']) {
      const ids = (sections[kind] ?? []).filter((r) => isPlainObject(r) && r.id).map((r) => r.id);
      if (ids.length !== new Set(ids).size) {
        throw err(409, 'payload_conflict', `duplicate ${kind} ids in manifest for ${leader}`, 'id');
      }
    }
  }
  const report = [];
  const invalid = [];
  const normalized = { leaders: {} };
  const counts = {};
  const allowedActionClasses = new Set(actionClasses);
  for (const [leader, sections] of Object.entries(sectionsByLeader)) {
    const norm = { goals: [], quests: [], objectives: [] };
    for (const row of sections.goals ?? []) norm.goals.push(normalizeRow('goal', row, leader, report));
    for (const row of sections.quests ?? []) norm.quests.push(normalizeRow('quest', row, leader, report));
    for (const row of sections.objectives ?? []) norm.objectives.push(normalizeRow('objective', row, leader, report));
    if (has(sections, 'focus')) norm.focus = structuredClone(sections.focus);
    // User-supplied leader keys: a "__proto__" leader must become an
    // own entry (as in Python), not retarget these prototypes.
    setOwn(normalized.leaders, leader, norm);
    setOwn(counts, leader, { goals: norm.goals.length, quests: norm.quests.length, objectives: norm.objectives.length });
    const goalIds = new Set([
      ...norm.goals.map((g) => g.id),
      ...repo.listGoals(leader).map((g) => g.id),
    ]);
    // quest_ids mirrors Python (used implicitly via goal checks
    // below); kept for parity of the staged validation reads.
    const questIds = new Set([
      ...norm.quests.map((q) => q.id),
      ...repo.listQuests(leader).map((q) => q.id),
    ]);
    void questIds;
    for (const g of norm.goals) {
      if (!readableValue(g.id) || !readableValue(g.title)) {
        invalid.push(g.id || `${leader}/goal`);
      }
    }
    for (const q of norm.quests) {
      const qid = q.id || `${leader}/quest`;
      if (!readableValue(q.id) || !readableValue(q.title) || !goalIds.has(q.goal_id)) {
        invalid.push(qid);
      }
    }
    for (const o of norm.objectives) {
      const oid = o.id || `${leader}/objective`;
      let bad = false;
      if (!readableValue(o.id) || !(readableValue(o.title) || readableValue(o.label))) bad = true;
      if (!(typeof o.owner === 'string' && /^leader:.+$/.test(o.owner))) bad = true;
      if (!OBJECTIVE_STATUSES.has(getOr(o, 'status', 'active'))) bad = true;
      if (!WAITING.has(getOr(o, 'waiting_on', 'none'))) bad = true;
      // action_class (after legacy-alias normalization) must stay
      // inside the OpenAPI enum; absent/null are valid.
      if (o.action_class != null && !allowedActionClasses.has(o.action_class)) bad = true;
      // Referential rules (quest exists, quest under goal, goal
      // active, `none` reason) are record-validity rules enforced
      // by create/update, not import staging.
      if (bad) invalid.push(oid);
    }
  }
  const declared = payload.counts;
  if (isPlainObject(declared)) {
    for (const kind of ['goals', 'quests', 'objectives']) {
      // Declared counts arrive from the typed wire parse: an int
      // in range is a JS number, beyond it a BigInt (Python int).
      if (has(declared, kind) && (Number.isInteger(declared[kind]) || typeof declared[kind] === 'bigint')) {
        const actual = Object.values(counts).reduce((sum, c) => sum + c[kind], 0);
        if (BigInt(actual) !== BigInt(declared[kind])) {
          throw err(422, 'validation_failed',
            `partial manifest: counts.${kind}=${declared[kind]} but ${actual} rows staged`, 'counts');
        }
      }
    }
  }
  return { normalized, report, invalid, counts };
}

// Port of service.py `_base_objective`: canonical defaults merged
// with the row (unknown fields preserved in `extra`).
export function baseObjective(leader, body, oid, session) {
  const src = body ?? {};
  const rec = {
    id: oid, leader, title: has(src, 'title') ? src.title : '',
    label: body?.label ?? null, owner: body?.owner || `leader:${leader}`,
    session, raised_in: session,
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

const SESSION_RE = /^(claude-rc|claude|codex|orca):.+$/;

// Port of service.py `_import_objective`: a legacy session string
// that does not match the stamped-session pattern is dropped to
// null (never trusted into storage), raised_in is preserved only
// alongside a valid session, and the known legacy fields win.
export function importObjective(leader, row) {
  const session = row?.session;
  const sess = (typeof session === 'string' && SESSION_RE.test(session)) ? session : null;
  const rec = baseObjective(leader, row, row.id, sess);
  rec.session = sess;
  rec.raised_in = (typeof row?.raised_in === 'string' && sess) ? row.raised_in : sess;
  rec.form = row?.form || 'import';
  for (const known of ['goal_id', 'quest', 'no_goal_reason', 'parent', 'depends_on', 'keys',
    'status', 'waiting_on', 'check_by', 'done_tier', 'done_check',
    'dealer_issue', 'owner', 'title', 'label']) {
    if (has(row, known)) rec[known] = structuredClone(row[known]);
  }
  if (!rec.quest && !has(row, 'quest')) rec.quest = 'misc';
  rec.extra ??= {};
  return rec;
}

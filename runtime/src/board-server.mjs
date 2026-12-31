// HTTP server: serves the board page, its assets, and action
// proxying. Port of src/quest_board/server.py.
//
// Two snapshot sources, exactly one per server:
// - live: questUrl + leader(s) -- every page request performs one
//   scoped GET /v1/leaders/<leader>/board per in-scope grant
//   (tack.scope.v1: configured leaders each read with their own
//   token, keyed by leader+object ID) against the quest service.
//   Nothing stale is served and no fallback copy is kept, so
//   the first load after a service commit already shows it, and
//   an unavailable service answers an explicit 502 instead of a
//   stale page. The fetch carries If-None-Match with the last 200's
//   ETag; only a 304 for that revision reuses its parsed board, so
//   the page is still exactly the service's current revision. No
//   subprocess runs in live GETs.
// - pre-cutover (legacy, isolated): snapshotCmd -- a command (no
//   shell) whose stdout is the snapshot document, run on every
//   page request.
//
// Actions are proxied to an action command in both modes:
// POST /actions/<name> with a JSON body runs `<action-cmd> <name>`
// with the envelope JSON on stdin and returns the command's JSON
// stdout. Commands are split with POSIX shlex rules and run
// without a shell. The server binds loopback by default, and the
// quest-service bearer token is only ever sent to the quest
// service -- it never appears in a page, header, or log line.

import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderPage, scriptJson } from './board-render.mjs';
import { journalModel, needsCount, isAsk as journalIsAsk, isLive as journalIsLive, isPlanned as journalIsPlanned } from './board-journal.mjs';
import { isOwnerRequest, normalizeStatusSnapshot } from './status-invariants.mjs';
import { pythonFloatRepr } from './python-json.mjs';
import {
  SNAPSHOT_SCHEMA,
  SnapshotError,
  fetchBoardSnapshot,
  runCommandCapture,
  runSnapshotCmd,
  shlexSplit,
} from './board-snapshot.mjs';
// The quest service's own schedule maths (routines.mjs): the
// Routines surface previews and labels trigger times with the
// same parser and due-instant computation the scheduler fires
// with, so the board never invents a cadence of its own.
import { parseSchedule, latestDue, isValidTimeZone } from './routines.mjs';
import { ptDateOfTimestamp } from './clock.mjs';
// The service's settlement ledger comparison (session-label.mjs):
// a stored result ledger may name its objective qualified
// (`<leader>/<id>`) or bare (`<id>`); either names the same
// objective. Anything else is another objective's result.
import { ledgerMatchesObjective } from './session-label.mjs';

import { RUNTIME_VERSION } from './version.mjs';

export const BOARD_VERSION = RUNTIME_VERSION;

// Tack shell contract: the installed board's shared Tack design
// system (lemon header, sky navigation, contextual rail), served
// only when the server is started with tack enabled (--tack).
// Without it the standalone journal is unchanged at /.
export const TACK_CONTRACT = 'tack.shell.v1';

// Tack scope contract (tack.scope.v1): one installed board reads
// every configured leader grant server-side, keyed by leader plus
// object ID so two leaders sharing a bare goal/quest/objective ID
// stay distinct. A grant that fails (expired/refused) degrades to
// an explicit unavailable section for that leader only.
export const TACK_SCOPE_CONTRACT = 'tack.scope.v1';

// Tack board contract (tack.board.v1): goals and running work
// first on the Board — Needs-you strip, then goal cards with quest
// progress and state pips, Misc below the goals; Running, Stuck
// and upcoming Routines in the rail. Counts, rail, links and empty
// states follow the leader selection (tack.scope.v1).
export const TACK_BOARD_CONTRACT = 'tack.board.v1';

// Tack routine contract (tack.routine.v1): preview and manage
// installed routines through the live Node board. Reads are
// scoped server-side per grant via the quest service's
// GET /v1/leaders/{l}/routines; writes (create/pause/resume/
// fire) are audited server-side through the same owner's
// /v1/leaders/{l}/routines operations with that leader's own
// grant token — tokens never reach the page. Preview is pure:
// it validates and describes a draft without contacting the
// quest service, so it writes nothing.
export const TACK_ROUTINE_CONTRACT = 'tack.routine.v1';

// Tack skills contract (tack.skills.v1): inspect skill groups and
// adopt a version for future runs through the live Node board.
// Reads are scoped server-side per grant via the quest service's
// GET /v1/leaders/{l}/skills (groups with their tools and assigned
// leaders, each skill's current/proposed versions, version
// history, uses/worked/misfired stats and any in-flight pin).
// Writes (import from the owner's agent, adopt a proposed version,
// undo an adoption) are audited server-side through the same
// owner's /v1/leaders/{l}/skills operations with that leader's own
// grant token — tokens never reach the page. Import preview is
// pure: it validates and describes a draft without contacting the
// quest service, so it writes nothing. Adopting changes only the
// version future runs start with; a run already in flight keeps
// the version it pinned when it started.
export const TACK_SKILLS_CONTRACT = 'tack.skills.v1';

// Tack goal contract (tack.goal.v1): open a goal with its focused
// quest and objective checks. One scoped grant reads server-side
// (GET /goal?leader=&goal=<leader>::<id>&quest=<leader>::<id>); the
// page shows Owner/Why/Measure/Limits/Progress, the goal's quests in order
// with Done-when lines, and Objective/Check/State/Runs rows. A
// requested quest is the only section marked focused (and the only
// one tack.js scrolls to). New objective posts in context through
// the existing scoped Quest write (/actions/create) — never with a
// token or a write for a leader outside the configured grants.
export const TACK_GOAL_CONTRACT = 'tack.goal.v1';
// Tack run contract (tack.run.v1): inspect a checked result by
// objective and run. One scoped grant reads server-side
// (GET /objective?leader=&objective=<leader>::<id>&run=<run>):
// breadcrumbs, status and decision, run tabs, brief, result,
// passed/failed check, evidence, timeline and execution details.
// Attempts, evidence and the stored result come from the owner's
// scoped objective-context and run-result reads with that leader's
// own token; evidence, account/session and duration follow the
// selected attempt, and a missing result, a waiting run and no
// runs are explicit states — never fabricated from another run.
export const TACK_RUN_CONTRACT = 'tack.run.v1';
// Tack review contract (tack.review.v1): resolve Needs you beside
// Stuck and Finished on the installed board. One scoped board read
// per configured grant server-side (GET /review?leader=<scope>);
// the page shows Needs-you decisions first (answer, change or
// defer an ask in place through the owner's scoped objective
// answer/ask operations with that leader's grant token, receipt
// only after confirmation, existing answer protection kept), then
// Stuck with its reason and a refresh retry, then Finished with
// check evidence from the owner's objective-context read. A write
// re-reads the objective server-side and refuses definitively
// (stale_ask) when the ask on record is no longer the ask instance
// the form was rendered for — its wording, its recorded asked_at,
// or the objective version pinned at render time has moved (the
// version changes for every ask instance, including a same-second
// re-ask whose whole-second asked_at stamp collides) — so a stale
// decision cannot modify a new ask, including one that repeats
// the old wording.
export const TACK_REVIEW_CONTRACT = 'tack.review.v1';
// Tack tools contract (tack.tools.v1): local tool connections and
// AI subscription readiness on the installed board. Reads are
// scoped server-side per grant from the board snapshot's signals
// (client-cap signals are the Runner usage caps; session signals
// keyed for the local agent, Orca and the box are local health).
// Disconnect/reconnect are audited server-side through the
// owner's PUT /v1/signals/client-cap/{tool} operation with that
// leader's own grant token, so a disconnected tool also holds its
// actions at the service. The write route re-reads the tool's
// derived state with that grant and only disconnects a connected
// tool or reconnects a disconnected one — a direct POST cannot
// release a held tool's cap or pair a new tool; a successful
// write's idempotency key replays its recorded result. Only an allowlist of signal fields ever
// reaches the page — a tool credential stored on a signal body is
// dropped server-side and never rendered or returned.
export const TACK_TOOLS_CONTRACT = 'tack.tools.v1';
// Tack leaders contract (tack.leaders.v1): switch projects from
// Leaders on the installed board. One scoped board read (plus its
// routines read) per configured grant server-side
// (GET /leaders?leader=<scope>); each available leader renders a
// project card with its recorded purpose (its first active goal's
// `why`, explicit when unrecorded), Needs-you / running / goals /
// routines counts from that leader's own reads, and goal group
// chips keyed by leader+goal. "Show on board" and Review carry
// that leader's scope, so two projects open distinct board and
// review filters and returning to All restores both. A missing
// leader (expired/refused grant or unconfigured name) renders an
// explicit unavailable card with a refresh retry — never another
// scope's data, and no board switch into a missing project. Chat
// stays in Orca: this page only switches projects. The shared
// header selector (tack.js #tack-leader) drives the filter, so
// returning to a project keeps its context exactly as on the
// Board.
export const TACK_LEADERS_CONTRACT = 'tack.leaders.v1';

// Tack knowledge contract (tack.knowledge.v1): browse local sources
// and inspect what each run cited. Reads are scoped server-side per
// grant through the owner's own APIs — the board snapshot plus
// every in-scope objective context (attempts and evidence) and the
// stored run results, each with that leader's own grant token — so
// a private source only ever renders under its own leader. A run's
// citations are the sources its attempt, linked evidence and
// stored result record (the same recorded fields the run inspector
// reads); prose mentions never link a source to a run. Uploading a
// local file registers its name and size under the chosen objective
// through the owner's objective update with the grant token, the
// client's Idempotency-Key and the current version (If-Match) —
// the file content itself never leaves this machine or reaches the
// snapshot. Counts derive from committed reads only (distinct
// citing runs per source), so a refused ingest and a replayed
// duplicate cannot inflate them.
export const TACK_KNOWLEDGE_CONTRACT = 'tack.knowledge.v1';

// Upload registration limits: a local source larger than this is
// refused definitively before any write, and one objective carries
// at most this many registered uploads.
export const KNOWLEDGE_UPLOAD_MAX_BYTES = 100 * 1024 * 1024;
const KNOWLEDGE_UPLOADS_MAX = 200;

const ROUTINE_TRIGGER_KINDS = ['schedule', 'event', 'manual'];
const ROUTINE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const ROUTINE_WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const ROUTINE_WEEKDAY_NAMES = {
  mon: 'Monday', tue: 'Tuesday', wed: 'Wednesday', thu: 'Thursday',
  fri: 'Friday', sat: 'Saturday', sun: 'Sunday',
};

// Which of the three board trigger kinds a routine record is:
// the kind the Routines composer saved (extra.tack_trigger),
// falling back to the service's own meaning — a routine with a
// schedule the local tick fires is a scheduled routine.
export function routineTriggerKind(record) {
  const raw = String(record?.extra?.tack_trigger || '').toLowerCase();
  if (raw === 'event') return 'event';
  if (raw === 'manual' || raw === 'by-hand' || raw === 'byhand') return 'manual';
  if (raw === 'schedule' || raw === 'scheduled') return 'schedule';
  return 'schedule';
}

function quoteRoutineLeader(leader) {
  return encodeURIComponent(leader).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

// Human label for a service schedule string, parsed by the
// service's own parser so a stored 'weekly Monday 06:00' and a
// composed 'weekly mon 06:00' read the same.
export function routineScheduleLabel(schedule) {
  try {
    const spec = parseSchedule(schedule);
    const hhmm = `${String(spec.hour).padStart(2, '0')}:${String(spec.minute).padStart(2, '0')}`;
    if (spec.kind === 'daily') return `Every day at ${hhmm}`;
    if (spec.kind === 'weekly') {
      const day = [...spec.weekdays][0];
      return `Weekly on ${ROUTINE_WEEKDAY_NAMES[ROUTINE_WEEKDAYS[day]]} at ${hhmm}`;
    }
    return `Cron ${spec.canonical}`;
  } catch {
    return String(schedule ?? '');
  }
}

// The first due instant strictly after nowMs for a parsed
// schedule in its zone, derived from the scheduler's own
// latestDue: take the most recent due at or before now+8d, then
// walk back occurrence by occurrence until the previous one is
// at or before now. Occurrences are at most weekly for every
// schedule form the service accepts, so the walk is short.
export function nextRoutineDue(spec, timezone, nowMs) {
  const horizon = latestDue(spec, timezone, nowMs + 8 * 86400000);
  if (horizon == null) return null;
  let due = horizon;
  for (let i = 0; i < 20; i += 1) {
    const prev = latestDue(spec, timezone, due - 60000);
    if (prev == null || prev >= due || prev <= nowMs) break;
    due = prev;
  }
  return due > nowMs ? due : null;
}

function routineDueLabel(ms, timezone) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone, weekday: 'short', year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(new Date(ms));
  const get = (t) => parts.find((p) => p.type === t)?.value || '';
  return `${get('weekday')} ${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')} ${timezone}`;
}

function slugifyRoutineId(title) {
  return String(title ?? '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
    .slice(0, 48).replace(/-+$/g, '');
}

function routineStepList(instructions) {
  const steps = [];
  for (const chunk of String(instructions ?? '').split(/\r?\n+/)) {
    for (const sentence of chunk.split(/(?<=[.!?])\s+/)) {
      const step = sentence.trim();
      if (step) steps.push(step);
    }
  }
  return steps;
}

// Compose the service schedule string for a scheduled draft.
// Returns {schedule} or {error} (field 'schedule').
function composeSchedule(draft) {
  const frequency = String(draft.frequency || 'daily').toLowerCase();
  if (frequency === 'cron') {
    return { schedule: String(draft.cron || '').trim() };
  }
  const time = String(draft.time || '').trim();
  if (frequency === 'weekly') {
    const dow = String(draft.weekday || 'mon').toLowerCase().slice(0, 3);
    return { schedule: `weekly ${dow} ${time}` };
  }
  return { schedule: `daily ${time}` };
}

// Validate and describe a routine draft without touching the
// quest service (preview writes nothing). Ambiguous or invalid
// input comes back as per-field errors so the draft stays
// editable in the composer; a valid draft returns the trigger
// interpretation, the steps read from the described work, and
// the first firing. A scheduled draft saved off (enabled false)
// is skipped as paused by the local tick, so its preview promises
// no automatic firing until resumed and carries no firing
// instant. Event and by-hand routines have no local
// schedule: they are saved disabled with their trigger kind in
// extra.tack_trigger, so the local tick never fires them and
// only an explicit Run once (manual fire) creates an objective.
export function previewRoutineDraft(draft = {}, { grants = null, nowMs = Date.now() } = {}) {
  const errors = [];
  const fail = (field, message) => errors.push({ field, message });
  const leader = String(draft.leader || '');
  if (grants && grants.length && !grants.some((g) => String(g.leader || g) === leader)) {
    fail('leader', 'leader is not authorized on this board');
  }
  const title = String(draft.title || '').trim();
  if (!title) fail('title', 'give the routine a name');
  let id = String(draft.id || '').trim();
  if (!id && title) id = slugifyRoutineId(title);
  if (!id) fail('id', 'a routine id like \'morning-check\' is required');
  else if (!ROUTINE_ID_RE.test(id)) fail('id', 'routine id must start alphanumeric and contain only letters, digits, - and _');
  const instructions = String(draft.instructions || '').trim();
  if (!instructions) fail('instructions', 'describe the work the routine should do');
  const kindRaw = String(draft.trigger_kind || draft.triggerKind || 'schedule').toLowerCase();
  const triggerKind = kindRaw === 'scheduled' ? 'schedule'
    : kindRaw === 'by-hand' ? 'manual' : kindRaw;
  if (!ROUTINE_TRIGGER_KINDS.includes(triggerKind)) {
    fail('trigger_kind', 'choose a trigger: scheduled, event, or by hand');
  }
  const timezone = String(draft.timezone || 'America/Los_Angeles').trim();
  if (!isValidTimeZone(timezone)) fail('timezone', `unknown time zone ${JSON.stringify(timezone)}`);
  const filesUnder = String(draft.files_under || draft.filesUnder || 'misc').trim() || 'misc';
  let schedule = null;
  let spec = null;
  if (triggerKind === 'schedule' && ROUTINE_TRIGGER_KINDS.includes(triggerKind)) {
    const composed = composeSchedule(draft);
    try {
      spec = parseSchedule(composed.schedule);
      schedule = spec.canonical;
    } catch (e) {
      fail('schedule', e.message);
    }
  }
  const eventDescription = String(draft.event_description || draft.eventDescription || '').trim();
  if (triggerKind === 'event' && !eventDescription) {
    fail('event_description', 'say what event this routine waits for');
  }
  if (errors.length) return { errors, preview: null };
  const enabled = triggerKind === 'schedule' ? draft.enabled !== false : false;
  let triggerLabel;
  let firstFiring;
  if (triggerKind === 'schedule') {
    triggerLabel = `${routineScheduleLabel(schedule)} (${timezone})`;
    if (!enabled) {
      // Saved off, the tick skips this routine as paused, so no
      // automatic firing occurs until it is resumed (resume
      // re-stamps enabled_at, which can move the next due time).
      // Promise no dated firing and carry no firing instant.
      firstFiring = {
        kind: 'paused', at: null,
        label: 'No automatic firing until resumed',
      };
    } else {
      const due = nextRoutineDue(spec, timezone, nowMs);
      const at = due == null ? null : new Date(due).toISOString();
      firstFiring = {
        kind: 'scheduled', at,
        label: due == null
          ? 'No upcoming firing time'
          : `First firing ${routineDueLabel(due, timezone)}`,
      };
    }
  } else if (triggerKind === 'event') {
    triggerLabel = `Event: ${eventDescription}`;
    firstFiring = {
      kind: 'event', at: null,
      label: `When ${eventDescription} happens — run it by hand until an event source is connected`,
    };
  } else {
    triggerLabel = 'By hand';
    firstFiring = {
      kind: 'manual', at: null,
      label: 'By hand — when you press Run once',
    };
  }
  return {
    errors,
    preview: {
      id, title, leader, triggerKind, triggerLabel,
      schedule, timezone, instructions, filesUnder,
      goalId: draft.goal_id ?? null,
      quest: String(draft.quest || 'misc'),
      eventDescription: triggerKind === 'event' ? eventDescription : null,
      enabled, on: enabled,
      steps: routineStepList(instructions),
      firstFiring,
    },
  };
}

// The quest-service create body for a validated draft. Event
// and by-hand kinds carry a placeholder daily schedule the tick
// can never reach because the routine is saved disabled; the
// authoritative trigger kind rides in extra (unknown create
// keys are stored there by the service).
export function buildRoutineCreateBody(preview) {
  const body = {
    id: preview.id,
    title: preview.title,
    schedule: preview.triggerKind === 'schedule' ? preview.schedule : 'daily 00:00',
    timezone: preview.timezone,
    instructions: preview.instructions,
    enabled: preview.enabled,
    // A draft may aim at a goal/quest; forward it verbatim so
    // the service's own goal/quest validation adjudicates (a
    // refused aim stays a definitive refusal, never silently
    // dropped to misc by the board).
    quest: preview.quest || 'misc',
    goal_id: preview.goalId ?? null,
    files_under: preview.filesUnder,
    tack_trigger: preview.triggerKind,
  };
  if (preview.triggerKind === 'event') {
    body.event_description = preview.eventDescription;
  }
  return body;
}

// ---- tack.skills.v1: skill groups, versions and adoption ----
// The owner API's skill records are reduced server-side to the
// fields this surface shows — never raw records. Field spellings
// tolerate the installed service's variants (body/content/
// instructions, current/active, proposed/pending, stats/usage),
// but a stat that arrives absent or null stays null here and
// renders as "Unknown": the board never invents a zero.

function skillBodyOf(record) {
  if (!record || typeof record !== 'object') return '';
  return String(record.body ?? record.content ?? record.instructions ?? record.text ?? '');
}

function skillVersionOf(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'object') {
    const version = value.version ?? value.v ?? null;
    if (version === null || version === '') return null;
    return {
      version,
      body: skillBodyOf(value),
      note: String(value.note ?? value.summary ?? value.change ?? ''),
      at: String(value.at ?? value.adopted_at ?? value.created_at ?? ''),
    };
  }
  return { version: value, body: '', note: '', at: '' };
}

function skillNameList(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const entry of list) {
    const name = typeof entry === 'string'
      ? entry
      : String(entry?.name ?? entry?.title ?? entry?.id ?? entry?.leader ?? '');
    if (name && !out.includes(name)) out.push(name);
  }
  return out;
}

function skillStatOf(stats, record, keys) {
  for (const source of [stats, record]) {
    if (!source || typeof source !== 'object') continue;
    for (const key of keys) {
      const value = source[key];
      if (value === null || value === undefined || value === '') continue;
      const num = Number(value);
      return Number.isFinite(num) ? num : null;
    }
  }
  return null;
}

// Validate and describe a skill import draft without touching the
// quest service (preview writes nothing). An import stages a new
// proposed version for the skill; nothing becomes the version
// future runs use until the owner adopts it after comparing.
export function previewSkillImport(draft = {}, { grants = null } = {}) {
  const errors = [];
  const fail = (field, message) => errors.push({ field, message });
  const leader = String(draft.leader || '');
  if (grants && grants.length && !grants.some((g) => String(g.leader || g) === leader)) {
    fail('leader', 'leader is not authorized on this board');
  }
  const title = String(draft.title || '').trim();
  if (!title) fail('title', 'give the skill a name');
  let id = String(draft.id || '').trim();
  if (!id && title) id = slugifyRoutineId(title);
  if (!id) fail('id', 'a skill id like \'fixture-review\' is required');
  else if (!ROUTINE_ID_RE.test(id)) fail('id', 'skill id must start alphanumeric and contain only letters, digits, - and _');
  const body = String(draft.body ?? draft.content ?? draft.instructions ?? '').trim();
  if (!body) fail('body', 'paste the skill instructions from your agent');
  const group = String(draft.group || draft.group_name || '').trim() || 'Ungrouped';
  const toolsRaw = draft.tools;
  const tools = Array.isArray(toolsRaw)
    ? skillNameList(toolsRaw)
    : String(toolsRaw || '').split(',').map((t) => t.trim()).filter(Boolean);
  if (errors.length) return { errors, preview: null };
  return {
    errors,
    preview: { id, title, leader, group, tools, body },
  };
}

export function buildSkillImportBody(preview) {
  return {
    id: preview.id,
    title: preview.title,
    group: preview.group,
    tools: preview.tools,
    body: preview.body,
  };
}

// Reduce owner-API skill records (flat items, or groups carrying
// their skills) to sanitized groups + skills for one scoped
// leader. A record naming another leader — in `leader`, or as
// `owner: leader:<other>` — is rejected outright, so a response
// from this grant's endpoint can never render another scope's
// skill. Group metadata (tools, assigned leaders) unions what
// the group record and its skills each declare.
export function sanitizeSkills(items, leader = '', groups = []) {
  const expected = leader ? String(leader) : '';
  const groupMeta = new Map();
  const noteGroup = (name, tools, leaders) => {
    const key = String(name || 'Ungrouped');
    const meta = groupMeta.get(key) || { name: key, tools: [], leaders: [] };
    for (const t of skillNameList(tools)) if (!meta.tools.includes(t)) meta.tools.push(t);
    for (const l of skillNameList(leaders)) if (!meta.leaders.includes(l)) meta.leaders.push(l);
    groupMeta.set(key, meta);
    return meta;
  };
  for (const g of groups || []) {
    if (!g || typeof g !== 'object') continue;
    noteGroup(g.name ?? g.group ?? g.title ?? g.id, g.tools, g.leaders ?? g.assigned_leaders ?? g.assignments);
  }
  const belongsHere = (r0) => {
    if (!r0 || typeof r0 !== 'object') return false;
    if (expected && r0.leader && String(r0.leader) !== expected) return false;
    if (expected && typeof r0.owner === 'string' && r0.owner.startsWith('leader:')
      && r0.owner.slice('leader:'.length) !== expected) return false;
    return true;
  };
  const skills = [];
  const visit = (r0, inherited = {}) => {
    if (!belongsHere(r0)) return;
    // A group record carries its skills; a skill record is a leaf.
    if (Array.isArray(r0.skills) && !r0.current && !r0.active && !r0.current_version) {
      const meta = noteGroup(
        r0.group ?? r0.name ?? r0.title ?? 'Ungrouped',
        r0.tools, r0.leaders ?? r0.assigned_leaders ?? r0.assignments,
      );
      for (const child of r0.skills) {
        visit(child, { group: meta.name, tools: meta.tools, leaders: meta.leaders });
      }
      return;
    }
    const id = String(r0.id ?? r0.skill_id ?? '');
    if (!id) return;
    const rleader = expected || String(r0.leader || '');
    const groupName = String(r0.group ?? r0.group_name ?? r0.category ?? inherited.group ?? 'Ungrouped');
    const meta = noteGroup(groupName, r0.tools ?? inherited.tools, r0.leaders ?? r0.assigned_leaders ?? r0.assignments ?? inherited.leaders);
    const current = skillVersionOf(r0.current ?? r0.active ?? r0.current_version ?? null);
    const proposed = skillVersionOf(r0.proposed ?? r0.pending ?? r0.proposed_version ?? null);
    const rawVersions = Array.isArray(r0.versions) ? r0.versions
      : Array.isArray(r0.history) ? r0.history
        : Array.isArray(r0.version_history) ? r0.version_history : [];
    const versions = [];
    const seenVersions = new Set();
    for (const entry of [...rawVersions.map(skillVersionOf), current, proposed].filter(Boolean)) {
      const key = `${String(entry.version)}::${entry.body}`;
      if (seenVersions.has(key)) continue;
      seenVersions.add(key);
      versions.push(entry);
    }
    const stats = (r0.stats && typeof r0.stats === 'object') ? r0.stats
      : (r0.usage && typeof r0.usage === 'object') ? r0.usage : {};
    const pinnedRaw = (r0.pinned && typeof r0.pinned === 'object') ? r0.pinned
      : (r0.in_flight && typeof r0.in_flight === 'object') ? r0.in_flight
        : (r0.inflight && typeof r0.inflight === 'object') ? r0.inflight : null;
    const pinnedVersion = pinnedRaw ? (pinnedRaw.version ?? pinnedRaw.v ?? null) : null;
    skills.push({
      key: scopedKey(rleader, id),
      leader: rleader,
      id,
      title: String(r0.title || r0.name || id),
      group: groupName,
      tools: meta.tools.length ? [...meta.tools] : skillNameList(r0.tools),
      assignedLeaders: meta.leaders.length ? [...meta.leaders] : [rleader].filter(Boolean),
      currentVersion: current ? current.version : null,
      currentBody: current ? current.body : '',
      proposedVersion: proposed ? proposed.version : null,
      proposedBody: proposed ? proposed.body : '',
      proposedNote: proposed ? proposed.note : '',
      versions,
      uses: skillStatOf(stats, r0, ['uses', 'use_count', 'used']),
      worked: skillStatOf(stats, r0, ['worked', 'worked_count', 'succeeded']),
      misfired: skillStatOf(stats, r0, ['misfired', 'misfired_count', 'misused']),
      pinnedVersion: (pinnedVersion === null || pinnedVersion === '' || pinnedVersion === undefined) ? null : pinnedVersion,
      pinnedRun: pinnedRaw ? String(pinnedRaw.run_id ?? pinnedRaw.run ?? pinnedRaw.id ?? pinnedRaw.label ?? '') : '',
      canUndo: Boolean(r0.can_undo ?? r0.canUndo ?? r0.undo_available ?? (r0.previous_version !== undefined && r0.previous_version !== null)),
      version: r0.version ?? '',
    });
  };
  for (const item of items || []) visit(item);
  return { groups: [...groupMeta.values()], skills };
}

// One scoped skills read for one grant (tack.skills.v1):
// GET /v1/leaders/<leader>/skills with that grant's own token.
// Best-effort by design like the routines read: transport, non-200,
// malformed-body and envelope-leader mismatches all degrade to an
// explicit error, never a fabricated empty list. Nothing is cached.
export async function fetchQuestSkills(questUrl, grant, questTimeout = 5) {
  if (!questUrl || !grant?.leader) return { groups: [], skills: [], items: [], error: null };
  const url = `${String(questUrl).replace(/\/+$/, '')}/v1/leaders/${quoteRoutineLeader(grant.leader)}/skills`;
  const headers = { Accept: 'application/json' };
  if (grant.token) headers.Authorization = `Bearer ${grant.token}`;
  try {
    const resp = await fetch(url, {
      method: 'GET', headers, redirect: 'error',
      signal: AbortSignal.timeout(questTimeout * 1000),
    });
    if (resp.status !== 200) {
      return { groups: [], skills: [], items: [], error: `quest service skills request failed with HTTP ${resp.status}` };
    }
    const data = await resp.json();
    if (data && !Array.isArray(data) && typeof data === 'object'
      && data.leader !== undefined && data.leader !== null
      && String(data.leader) !== String(grant.leader)) {
      return {
        groups: [], skills: [], items: [],
        error: `quest service skills response was malformed (envelope leader ${String(data.leader)} does not match scoped leader ${String(grant.leader)})`,
      };
    }
    const items = Array.isArray(data) ? data
      : Array.isArray(data?.items) ? data.items
        : Array.isArray(data?.skills) ? data.skills : null;
    if (items === null) {
      return {
        groups: [], skills: [], items: [],
        error: 'quest service skills response was malformed (expected an array or an items array)',
      };
    }
    const rawGroups = Array.isArray(data?.groups) ? data.groups : [];
    const { groups, skills } = sanitizeSkills(items, grant.leader, rawGroups);
    return { groups, skills, items: skills, error: null };
  } catch (err) {
    return { groups: [], skills: [], items: [], error: String(err?.message ?? err) };
  }
}

// Line diff between the current and proposed bodies for the
// compare view (LCS over lines; bodies are small skill texts).
function skillDiffLines(currentBody, proposedBody) {
  const a = String(currentBody || '').split('\n');
  const b = String(proposedBody || '').split('\n');
  if (a.length > 200 || b.length > 200) {
    return [
      ...a.map((text) => ({ type: 'del', text })),
      ...b.map((text) => ({ type: 'add', text })),
    ];
  }
  const dp = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const out = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { out.push({ type: 'same', text: a[i] }); i += 1; j += 1; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { out.push({ type: 'del', text: a[i] }); i += 1; }
    else { out.push({ type: 'add', text: b[j] }); j += 1; }
  }
  while (i < a.length) { out.push({ type: 'del', text: a[i] }); i += 1; }
  while (j < b.length) { out.push({ type: 'add', text: b[j] }); j += 1; }
  return out;
}

function skillStatLabel(value) {
  return value === null || value === undefined ? 'Unknown' : String(value);
}


// ---- tack.tools.v1 derivation ----
// Local health rows are the session signals a local producer
// keys for the machine's own pieces: the local agent, Orca and
// the box. A session signal naming one of these as its tool (in
// the key or the body's tool/client) is that piece's health.
const TOOL_HEALTH_ORDER = ['local-agent', 'orca', 'box'];
const TOOL_HEALTH_LABELS = {
  'local-agent': 'Local agent',
  orca: 'Orca',
  box: 'Box',
};
const TOOL_HELD_STATES = new Set(['capped', 'full', 'blocked', 'exhausted']);
const TOOL_DISCONNECTED_STATES = new Set(['disconnected', 'offline', 'off', 'gone']);
const TOOL_UNAVAILABLE_STATES = new Set(['unknown', 'unavailable', 'error', 'stale']);

// Reduce one snapshot signal to the only tool fields the page may
// ever show. Everything else on the signal (extra body fields in
// particular — a credential a producer recorded there) is
// dropped here, server-side, so it cannot reach HTML, the page
// JSON, or any response. A signal naming another leader is
// another scope's row and is rejected outright.
export function sanitizeToolSignal(entry, leader = '') {
  if (!entry || typeof entry !== 'object') return null;
  if (leader && entry.leader !== undefined && entry.leader !== null
    && String(entry.leader) !== String(leader)) {
    return null;
  }
  const key = String(entry.key || '');
  if (!key) return null;
  const body = entry.body && typeof entry.body === 'object' && !Array.isArray(entry.body)
    ? entry.body : {};
  const pickStr = (...names) => {
    for (const name of names) {
      const value = body[name] ?? entry[name];
      if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 120);
    }
    return null;
  };
  const pickNum = (...names) => {
    for (const name of names) {
      const value = body[name] ?? entry[name];
      if (typeof value === 'number' && Number.isFinite(value)) return value;
      if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) return Number(value);
    }
    return null;
  };
  const resetRaw = pickStr('reset_at', 'resets_at', 'resetAt', 'until', 'capped_until', 'blocked_until');
  const resetMs = resetRaw ? Date.parse(resetRaw) : null;
  // The hold-until is a different clock from the display reset:
  // only the fields the service's cap rule recognizes
  // (until/capped_until/until_at/blocked_until) can release a
  // held client. reset_at is informational (when the plan window
  // resets) and never by itself makes a capped tool spendable —
  // the service keeps holding it until the producer clears the
  // cap or writes a recognized until in the past.
  const holdRaw = pickStr('until', 'capped_until', 'until_at', 'blocked_until');
  const holdMs = holdRaw ? Date.parse(holdRaw) : null;
  // The service's cap rule also reads facts this projection used
  // to drop: a non-null `cap`, zero `slots`, and the mere
  // presence of a recognized hold-until field (a future until
  // holds the client by itself, whatever the flags say). Carry
  // only booleans/numbers for those — never the raw cap value,
  // which must not reach the page.
  const hasFact = (...names) => names.some((name) => {
    const value = body[name] ?? entry[name];
    return value !== null && value !== undefined
      && !(typeof value === 'string' && !value.trim());
  });
  const slots = pickNum('slots');
  // The service holds a client whenever body.cap is non-null —
  // an empty string counts too (hasFact would treat it as
  // absent), as do object/array values on an entry that bypassed
  // the snapshot projection. Presence only; never the raw value.
  const capValue = body.cap ?? entry.cap;
  const capPresent = capValue !== null && capValue !== undefined;
  // A numeric hold-until is epoch seconds (the service's parseDt
  // convention); pickStr drops numbers, so read it directly.
  let holdEpochMs = Number.isFinite(holdMs) ? holdMs : null;
  if (holdEpochMs === null) {
    for (const name of ['until', 'capped_until', 'until_at', 'blocked_until']) {
      const value = body[name] ?? entry[name];
      if (typeof value === 'number' && Number.isFinite(value)) {
        holdEpochMs = value * 1000;
        break;
      }
    }
  }
  const stateRaw = String(pickStr('state', 'status', 'phase') || entry.state || '').toLowerCase() || null;
  return {
    kind: String(entry.kind || ''),
    id: key,
    tool: pickStr('tool', 'client'),
    label: pickStr('label', 'name', 'tool', 'client') || key,
    plan: pickStr('plan', 'subscription', 'plan_name'),
    used: pickNum('used', 'usage_used', 'used_units'),
    limit: pickNum('limit', 'usage_limit', 'limit_units'),
    resetAtRaw: resetRaw,
    resetAtMs: Number.isFinite(resetMs) ? resetMs : null,
    holdUntilRaw: holdRaw,
    holdUntilMs: holdEpochMs,
    holdPresent: hasFact('until', 'capped_until', 'until_at', 'blocked_until'),
    capPresent,
    slots,
    slotsZero: slots === 0 || body.slots === 0 || entry.slots === 0,
    stateRaw,
    capped: body.capped === true || entry.capped === true
      || body.disabled === true || entry.disabled === true,
    disconnected: body.connected === false || entry.connected === false
      || body.disconnected === true || entry.disconnected === true,
    observedAt: typeof entry.observed_at === 'string' ? entry.observed_at.slice(0, 40) : null,
  };
}

// One tool's readiness state, mirroring the service's cap rule
// (work.mjs/attempt.mjs cappedClients) exactly, so the page never
// calls a tool spendable while the service still holds it:
// - disconnected wins first (the owner turned it off, whatever
//   the cap says);
// - when a service-recognized hold-until field is present, it
//   alone decides: a future instant holds, and a date-only until
//   holds through that whole PT calendar day (equal to PT today
//   is still held — never reset — even though Date.parse puts a
//   date-only value at midnight). An expired/unparseable hold
//   releases at the service, so a cap fact beside it reads reset;
// - with no hold-until, any cap fact holds: capped/disabled, a
//   held state, used >= limit, a non-null `cap`, or zero `slots`;
// - an unknown/unavailable reading is unavailable, distinct from
//   both; anything else is connected.
const TOOL_HOLD_FIELDS = ['until', 'capped_until', 'until_at', 'blocked_until'];
const TOOL_DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

function toolHoldRawOf(tool) {
  if (typeof tool.holdUntilRaw === 'string' && tool.holdUntilRaw) return tool.holdUntilRaw;
  if (typeof tool.holdRaw === 'string' && tool.holdRaw) return tool.holdRaw;
  for (const name of TOOL_HOLD_FIELDS) {
    const value = tool[name];
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return null;
}

export function toolStateOf(tool, nowMs = Date.now()) {
  if (!tool || typeof tool !== 'object') return 'unavailable';
  if (tool.disconnected || TOOL_DISCONNECTED_STATES.has(tool.stateRaw)
    || TOOL_DISCONNECTED_STATES.has(tool.state)) return 'disconnected';
  const exhaustedByNumbers = tool.used !== null && tool.used !== undefined
    && tool.limit !== null && tool.limit !== undefined
    && Number(tool.limit) > 0 && Number(tool.used) >= Number(tool.limit);
  const slotsZero = tool.slotsZero === true || tool.slots === 0
    || (typeof tool.slots === 'string' && tool.slots.trim() !== '' && Number(tool.slots) === 0);
  const capPresent = tool.capPresent === true
    || (tool.cap !== null && tool.cap !== undefined);
  const cappedFact = tool.capped === true || exhaustedByNumbers
    || TOOL_HELD_STATES.has(tool.stateRaw) || capPresent || slotsZero;
  const holdRaw = toolHoldRawOf(tool);
  const holdPresent = tool.holdPresent === true || holdRaw !== null
    || TOOL_HOLD_FIELDS.some((name) => tool[name] !== null && tool[name] !== undefined
      && !(typeof tool[name] === 'string' && !tool[name].trim()))
    || (typeof tool.holdUntilMs === 'number' && Number.isFinite(tool.holdUntilMs));
  if (holdPresent) {
    let holdMs = typeof tool.holdUntilMs === 'number' && Number.isFinite(tool.holdUntilMs)
      ? tool.holdUntilMs : null;
    if (holdMs === null && typeof holdRaw === 'number' && Number.isFinite(holdRaw)) {
      holdMs = holdRaw * 1000;
    }
    if (holdMs === null && typeof holdRaw === 'string') {
      const parsed = Date.parse(holdRaw);
      holdMs = Number.isNaN(parsed) ? null : parsed;
    }
    let heldByHold = false;
    if (typeof holdRaw === 'string' && TOOL_DATE_ONLY_RE.test(holdRaw)
      && ptDateOfTimestamp(holdRaw) === holdRaw) {
      const todayPt = ptDateOfTimestamp(new Date(nowMs));
      heldByHold = todayPt !== null
        ? holdRaw >= todayPt
        : holdMs !== null && holdMs > nowMs;
    } else {
      heldByHold = holdMs !== null && holdMs > nowMs;
    }
    if (heldByHold) return 'held';
    if (cappedFact || tool.stateRaw === 'reset') return 'reset';
    if (TOOL_UNAVAILABLE_STATES.has(tool.stateRaw)) return 'unavailable';
    return 'connected';
  }
  if (cappedFact) return 'held';
  if (tool.stateRaw === 'reset') return 'reset';
  if (TOOL_UNAVAILABLE_STATES.has(tool.stateRaw)) return 'unavailable';
  return 'connected';
}

// Derive one leader's subscription tools and local health rows
// from its board snapshot signals. Only this leader's signals
// count; another scope's signals are rejected in
// sanitizeToolSignal.
export function deriveTools(signals, leader = '', nowMs = Date.now()) {
  const tools = [];
  const health = [];
  for (const entry of signals || []) {
    const tool = sanitizeToolSignal(entry, leader);
    if (!tool) continue;
    if (tool.kind === 'client-cap') {
      tools.push({ ...tool, state: toolStateOf(tool, nowMs) });
    } else if (tool.kind === 'session') {
      const healthId = TOOL_HEALTH_ORDER.includes(tool.id) ? tool.id
        : TOOL_HEALTH_ORDER.includes(String(tool.tool || '').toLowerCase()) ? String(tool.tool).toLowerCase()
          : null;
      if (healthId) {
        health.push({
          ...tool, id: healthId,
          label: TOOL_HEALTH_LABELS[healthId] || tool.label,
          state: toolStateOf(tool, nowMs),
        });
      }
    }
  }
  tools.sort((a, b) => String(a.label).localeCompare(String(b.label)));
  health.sort((a, b) => TOOL_HEALTH_ORDER.indexOf(a.id) - TOOL_HEALTH_ORDER.indexOf(b.id));
  return { tools, health };
}

export const TOOL_STATE_LABELS = {
  connected: 'Connected',
  held: 'Held — plan exhausted',
  disconnected: 'Disconnected',
  unavailable: 'Unavailable',
  reset: 'Reset — ready again',
};

export function scopedKey(leader, id) {
  return `${leader}::${id}`;
}

// The one serializer for goal/quest URL selection values: a scoped
// `<leader>::<id>` key only when a leader is actually established,
// otherwise the bare ID. A leaderless snapshot (leader '') must
// never emit `::<id>` — parseGoalSelection treats a separator at
// index 0 as part of the bare ID, so such a link can never resolve.
export function goalSelectionKey(leader, id) {
  return leader ? scopedKey(leader, id) : String(id ?? '');
}

// Normalize configured grants from the legacy single
// leader+token pair and/or an explicit leaders list. Entries may
// be bare leader names or {leader|id|name, token|questToken}
// objects; leaderTokens maps leader -> token. Each grant keeps
// its own token; a leader without an explicit token falls back
// to the shared token only when it is the legacy primary leader,
// so one scope's credential is never sent for another scope.
export function normalizeGrants({ leader = '', questToken = null, leaders = null, leaderTokens = null } = {}) {
  const list = [];
  if (Array.isArray(leaders)) {
    list.push(...leaders);
  } else if (leaders && typeof leaders === 'object') {
    for (const [name, value] of Object.entries(leaders)) {
      list.push(value && typeof value === 'object' ? { leader: name, ...value } : { leader: name, token: value });
    }
  }
  if (!list.length && leaderTokens && typeof leaderTokens === 'object') {
    for (const name of Object.keys(leaderTokens)) list.push({ leader: name });
  }
  const nameOf = (e) => (typeof e === 'string' ? e : String((e && (e.leader || e.id || e.name)) ?? ''));
  if (leader && !list.some((e) => nameOf(e) === String(leader))) {
    list.unshift({ leader: String(leader), token: questToken });
  }
  const grants = [];
  const seen = new Set();
  for (const entry of list) {
    const name = nameOf(entry);
    if (!name) throw new Error('leader in leaders is required');
    if (seen.has(name)) throw new Error(`duplicate leader in leaders: ${name}`);
    seen.add(name);
    let token = null;
    if (entry && typeof entry === 'object') token = entry.token ?? entry.questToken ?? entry.secret ?? null;
    if (token === null || token === undefined) {
      token = (leaderTokens && typeof leaderTokens === 'object' ? leaderTokens[name] : null) ?? null;
    }
    if ((token === null || token === undefined) && String(leader) === name) token = questToken ?? null;
    grants.push({ leader: name, token: token ?? null });
  }
  return grants;
}

// ---- tack.board.v1 state derivation ----
// A task's board state is derived server-side from the raw board
// objective plus its journal task marks. Needs-you and done win
// first (the shared owner-request predicate already shaped the
// journal task). Running means a live run signal is present.
// Stuck means the work should be moving but is not: on hold, a
// broken dependency, a due check, or waiting on a run with no live
// signal (the run went away or was never observed) — so a running
// objective whose signal disappears moves Running -> Stuck exactly
// once on the next refresh.
const BOARD_RUNNING_SIGNALS = new Set([
  'running', 'live', 'pending', 'accepted', 'active', 'in-flight', 'inflight', 'queued', 'open',
]);

export function classifyBoardTask(task, raw = null) {
  if (task.ask) return { state: 'needs-you', reason: '' };
  if (task.done) return { state: 'done', reason: '' };
  const signal = raw && raw.signal_state ? String(raw.signal_state).toLowerCase() : '';
  const reviews = raw && Array.isArray(raw.status_reviews) ? raw.status_reviews : [];
  if (raw && raw.status === 'hold') return { state: 'stuck', reason: 'on hold' };
  if (reviews.includes('dependency_broken')) return { state: 'stuck', reason: 'dependency broken' };
  if (reviews.includes('check_due')) {
    return { state: 'stuck', reason: `check due${raw.check_by ? ` (${raw.check_by})` : ''}` };
  }
  if (BOARD_RUNNING_SIGNALS.has(signal)) return { state: 'running', reason: '' };
  if (raw && raw.waiting_on === 'run') {
    return { state: 'stuck', reason: 'waiting on a run with no live signal' };
  }
  if (task.live) return { state: 'running', reason: '' };
  if (task.planned) return { state: 'planned', reason: '' };
  return { state: 'open', reason: '' };
}

export function boardStateOf(task) {
  if (task.board_state) return task.board_state;
  if (task.ask) return 'needs-you';
  if (task.done) return 'done';
  if (task.live) return 'running';
  if (task.planned) return 'planned';
  return 'open';
}

// The recorded instant an ask instance was raised: the objective's
// asked_at, falling back to the legacy extra.ask_updated stamp the
// shared status rules accept. The ask endpoints stamp asked_at on
// every (re-)ask, so two asks with identical wording are different
// instances once this value moves — review/board decision forms pin
// it beside the wording so a stale decision cannot modify a new ask
// that happens to repeat the old one's text.
//
// asked_at alone is NOT a sufficient instance pin: the service
// stamps it with whole-second precision (formatPT truncates), so
// two identical-wording asks raised within the same second can
// carry the same asked_at. The objective's version is the value
// that changes for EVERY ask instance: the repository bumps it on
// every persisted write, so an answer-then-re-ask (or any re-ask)
// always moves it, even inside one wall-clock second. Decision
// forms pin it beside the wording and the stamp, and the writer
// refuses stale_ask when it has moved — a stale decision must
// never borrow the new objective's version for its If-Match.
function askStampOf(record) {
  const stamp = record?.asked_at || record?.extra?.ask_updated || '';
  return stamp ? String(stamp) : '';
}

function askVersionOf(record) {
  const version = record?.version;
  return version === null || version === undefined || version === '' ? '' : String(version);
}

// Annotate journal tasks with their board state and compute
// per-quest progress ({done,total} over non-canceled raw
// objectives, falling back to the visible journal tasks when the
// raw snapshot carries none for a quest).
export function annotateBoardModel(model, snapshot) {
  const rawById = new Map();
  const progress = {};
  const doneWhenByQuest = new Map();
  for (const goal of (snapshot && snapshot.goals) || []) {
    for (const q of goal.quests || []) {
      if (q && q.id && q.done_when) doneWhenByQuest.set(String(q.id), String(q.done_when));
    }
    for (const o of goal.objectives || []) {
      if (!o || !o.id) continue;
      rawById.set(String(o.id), o);
      if (o.status === 'canceled') continue;
      const key = String(o.quest || '');
      if (!progress[key]) progress[key] = { done: 0, total: 0 };
      progress[key].total += 1;
      if (o.status === 'done') progress[key].done += 1;
    }
  }
  for (const q of [...(model.quests || []), model.misc].filter(Boolean)) {
    if (q.id && doneWhenByQuest.has(String(q.id))) q.doneWhen = doneWhenByQuest.get(String(q.id));
    for (const t of q.tasks || []) {
      const c = classifyBoardTask(t, rawById.get(String(t.id)) || null);
      t.board_state = c.state;
      t.asked_at = askStampOf(rawById.get(String(t.id)) || null);
      t.ask_version = askVersionOf(rawById.get(String(t.id)) || null);
      if (c.reason) t.stuck_reason = c.reason;
      else delete t.stuck_reason;
    }
    if (q.id && q.id !== 'misc' && !progress[q.id]) {
      const done = (q.tasks || []).filter((t) => t.done).length;
      progress[q.id] = { done, total: (q.tasks || []).length };
    }
  }
  // Goal-direct tasks (goal_id set, no quest) annotate from the
  // same raw records and carry their goal's raw progress.
  for (const [gid, tasks] of Object.entries(model.goalTasks || {})) {
    const ids = new Set((tasks || []).map((t) => String(t.id)));
    let done = 0;
    let total = 0;
    for (const t of tasks || []) {
      const c = classifyBoardTask(t, rawById.get(String(t.id)) || null);
      t.board_state = c.state;
      t.asked_at = askStampOf(rawById.get(String(t.id)) || null);
      t.ask_version = askVersionOf(rawById.get(String(t.id)) || null);
      if (c.reason) t.stuck_reason = c.reason;
      else delete t.stuck_reason;
    }
    for (const o of snapshot?.goals || []) {
      for (const raw of o?.objectives || []) {
        if (!raw || !ids.has(String(raw.id)) || raw.status === 'canceled') continue;
        total += 1;
        if (raw.status === 'done') done += 1;
      }
    }
    progress[`__goal__${gid}`] = total
      ? { done, total }
      : { done: tasks.filter((t) => t.done).length, total: tasks.length };
  }
  return progress;
}

// Upcoming routines only: enabled records, reduced to the fields
// the rail shows (never instructions or other stored extras).
// A record naming a different leader than the grant this read was
// scoped to is rejected outright: a malformed (or hostile) response
// to the mara-scoped endpoint must never render a jin routine —
// or inflate mara's count — on the mara-only Board. Records that
// omit the leader take the grant's leader.
export function sanitizeRoutines(items, leader = '') {
  const expected = leader ? String(leader) : '';
  const out = [];
  for (const r of items || []) {
    if (!r || !r.id || r.enabled === false) continue;
    if (expected && r.leader && String(r.leader) !== expected) continue;
    // A record that omits `leader` but names another leader as its
    // owner (`leader:<other>`) is that leader's routine, not ours.
    const ownerLeader = typeof r.owner === 'string' && r.owner.startsWith('leader:')
      ? r.owner.slice('leader:'.length) : '';
    if (expected && ownerLeader && ownerLeader !== expected) continue;
    const rid = String(r.id);
    const rleader = expected || String(r.leader || '');
    out.push({
      key: scopedKey(rleader, rid),
      leader: rleader,
      id: rid,
      title: String(r.title || r.label || rid),
      schedule: r.schedule ? String(r.schedule) : '',
      timezone: r.timezone ? String(r.timezone) : '',
      enabled: true,
    });
  }
  return out;
}

// One scoped routines read for one grant (tack.board.v1):
// GET /v1/leaders/<leader>/routines with that grant's own token.
// Best-effort by design: every failure — transport, non-200, or
// a 200 whose body is neither an array nor an {items:[...]} —
// degrades to an explicit error, never a fabricated empty list.
// Nothing is cached across requests. Records belonging to another
// leader are rejected by sanitizeRoutines (see there).
export async function fetchQuestRoutines(questUrl, grant, questTimeout = 5) {
  if (!questUrl || !grant?.leader) return { items: [], error: null };
  const leaderSlug = encodeURIComponent(grant.leader)
    .replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  const url = `${String(questUrl).replace(/\/+$/, '')}/v1/leaders/${leaderSlug}/routines`;
  const headers = { Accept: 'application/json' };
  if (grant.token) headers.Authorization = `Bearer ${grant.token}`;
  try {
    const resp = await fetch(url, {
      method: 'GET',
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(questTimeout * 1000),
    });
    if (resp.status !== 200) {
      return { items: [], error: `quest service routines request failed with HTTP ${resp.status}` };
    }
    const data = await resp.json();
    // Envelope scope check: the installed routines API answers
    // {leader, items, revision}. An envelope naming another
    // leader is that leader's response, never this grant's — its
    // items must not be assigned to the scoped leader (records
    // may omit leader/owner entirely), so the whole read is
    // unavailable rather than a filtered success.
    if (data && !Array.isArray(data) && typeof data === 'object'
      && data.leader !== undefined && data.leader !== null
      && String(data.leader) !== String(grant.leader)) {
      return { items: [], error: `quest service routines response was malformed (envelope leader ${String(data.leader)} does not match scoped leader ${String(grant.leader)})` };
    }
    // A 200 without an array (or {items:[...]}) is a malformed
    // read, not a successful empty one: surface it as
    // unavailable with retry instead of "No upcoming routines".
    const items = Array.isArray(data) ? data : (Array.isArray(data?.items) ? data.items : null);
    if (items === null) {
      return { items: [], error: 'quest service routines response was malformed (expected an array or an items array)' };
    }
    return { items: sanitizeRoutines(items, grant.leader), error: null };
  } catch (err) {
    return { items: [], error: String(err?.message ?? err) };
  }
}

function boardCounts(model) {
  const quests = [...(model.quests || []).filter((q) => !q.done), model.misc].filter(Boolean);
  let running = 0;
  let stuck = 0;
  for (const q of quests) {
    for (const t of q.tasks || []) {
      const s = boardStateOf(t);
      if (s === 'running') running += 1;
      else if (s === 'stuck') stuck += 1;
    }
  }
  return { needs: needsCount(model), running, stuck };
}

// Shared scoped model every Tack screen renders from: one
// per-leader journal model plus a composite-keyed goal index.
// Unavailable leaders carry an error and no model, so their
// section can never render another scope's data.
export function scopedModel(entries, scope = 'all') {
  const leaders = (entries || []).map((e) => {
    const leader = String(e.leader || '');
    if (!e.snapshot) {
      return {
        leader, available: false,
        error: String(e.error || 'unavailable'),
        revision: null, title: leader, model: null,
        diagnostics: 0, sessionCount: 0,
        progress: {}, counts: { needs: 0, running: 0, stuck: 0 },
        routines: sanitizeRoutines(e.routines || [], leader),
        routinesError: e.routinesError ? String(e.routinesError) : null,
      };
    }
    const sessionLabels = new Set();
    for (const sig of e.snapshot.signals || []) {
      if (sig && sig.kind === 'session' && sig.key) sessionLabels.add(String(sig.key));
    }
    const model = journalModel(e.snapshot);
    const progress = annotateBoardModel(model, e.snapshot);
    const routines = sanitizeRoutines(e.routines || [], leader);
    const counts = boardCounts(model);
    counts.routines = routines.length;
    return {
      leader, available: true, error: null,
      revision: e.snapshot.revision ?? null,
      title: e.snapshot.title || 'Quests',
      model,
      diagnostics: Array.isArray(e.snapshot.diagnostics) ? e.snapshot.diagnostics.length : 0,
      sessionCount: sessionLabels.size,
      progress, counts,
      routines,
      routinesError: e.routinesError ? String(e.routinesError) : null,
    };
  });
  const goals = [];
  for (const l of leaders) {
    if (!l.model) continue;
    for (const [id, g] of Object.entries(l.model.goals)) {
      goals.push({ key: scopedKey(l.leader, id), leader: l.leader, id, title: g[0] });
    }
  }
  const needs = leaders.reduce((n, l) => n + (l.model ? needsCount(l.model) : 0), 0);
  const sumCounts = (k) => leaders.reduce((n, l) => n + (l.counts?.[k] || 0), 0);
  const counts = {
    needs,
    running: sumCounts('running'),
    stuck: sumCounts('stuck'),
    routines: sumCounts('routines'),
  };
  return { contract: TACK_SCOPE_CONTRACT, scope, leaders, goals, needs, counts };
}

const ACTION_NAME_RE = /^[a-z][a-z0-9-]*$/;
export const ASSETS = {
  'board.css': 'text/css; charset=utf-8',
  'board.js': 'text/javascript; charset=utf-8',
  'tack.css': 'text/css; charset=utf-8',
  'tack.js': 'text/javascript; charset=utf-8',
  'favicon.svg': 'image/svg+xml; charset=utf-8',
  'barlow-condensed-medium.ttf': 'font/ttf',
  'manrope-variable.ttf': 'font/ttf',
};
// The fonts never change between releases; styles and script
// revalidate so a deploy shows at once.
const ASSET_CACHE = {
  'barlow-condensed-medium.ttf': 'public, max-age=86400',
  'manrope-variable.ttf': 'public, max-age=86400',
};

const here = dirname(fileURLToPath(import.meta.url));
// Journal assets ship with the Node runtime (runtime/assets/).
const DEFAULT_ASSETS_DIR = resolve(here, '..', 'assets');

// Python json.dumps() defaults: ', ' / ': ' separators and
// ensure_ascii=True. Numbers that JSON.parse cannot distinguish
// (1 vs 1.0) serialize the JS way; everything else matches.
export function pyJsonDumps(value) {
  if (value === null) return 'null';
  if (value === true) return 'true';
  if (value === false) return 'false';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'null';
  // A BigInt from the lossless board fetch is a Python int: emit
  // it as a JSON number, never the quoted string fallback below.
  // A PythonFloat (Number object) likewise emits its Python float
  // spelling instead of collapsing to an empty object.
  if (typeof value === 'bigint') return String(value);
  if (value instanceof Number) {
    const v = value.valueOf();
    return Number.isFinite(v) ? pythonFloatRepr(v) : 'null';
  }
  if (typeof value === 'string') return pyJsonString(value);
  if (Array.isArray(value)) return `[${value.map(pyJsonDumps).join(', ')}]`;
  if (typeof value === 'object') {
    const parts = [];
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue;
      parts.push(`${pyJsonString(k)}: ${pyJsonDumps(v)}`);
    }
    return `{${parts.join(', ')}}`;
  }
  return pyJsonString(String(value));
}

function pyJsonString(s) {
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
      // Astral characters serialize as a UTF-16 surrogate pair.
      const pair = String.fromCodePoint(code);
      out += `\\u${pair.charCodeAt(0).toString(16).padStart(4, '0')}`;
      out += `\\u${pair.charCodeAt(1).toString(16).padStart(4, '0')}`;
    }
  }
  return `${out}"`;
}

function lastStderrLine(stderr) {
  const stripped = String(stderr ?? '').trim();
  if (!stripped) return '';
  const lines = stripped.split(/\r\n|\r|\n/);
  return lines[lines.length - 1].slice(0, 200);
}

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#x27;');
}

const BOARD_STATE_LABELS = {
  'needs-you': 'Needs you',
  running: 'Running',
  stuck: 'Stuck',
  done: 'Done',
  planned: 'Planned',
  open: 'Open',
};

function tackBadge(task) {
  const state = boardStateOf(task);
  if (state === 'running' && !task.board_state && task.live) {
    // Unannotated journal tasks keep their pre-board badge.
    return '<span class="tack-badge" data-state="active">Active</span>';
  }
  return `<span class="tack-badge" data-state="${esc(state)}">${BOARD_STATE_LABELS[state] || 'Open'}</span>`;
}

function countBadge(n) {
  return `<span class="tack-count-badge">${esc(n)}</span>`;
}

function pipsHtml(tasks, progress = null) {
  const open = (tasks || []).filter((t) => !t.done);
  const done = progress ? (progress.done || 0) : (tasks || []).filter((t) => t.done).length;
  const total = progress ? (progress.total || 0) : (tasks || []).length;
  const summary = total ? `${done} of ${total} done` : 'No objectives yet';
  if (!open.length) return `<span class="tack-pip-summary">${esc(summary)}</span>`;
  const pips = open.map((t) => (
    `<span class="tack-pip" data-state="${esc(boardStateOf(t))}" title="${esc(`${BOARD_STATE_LABELS[boardStateOf(t)] || ''}: ${t.label}`)}"></span>`
  )).join('');
  return `<span class="tack-pips" role="img" aria-label="${esc(summary)}">${pips}</span> <span class="tack-pip-summary">${esc(summary)}</span>`;
}

const BOARD_PILL_LABELS = {
  'needs-you': 'waiting on you',
  running: 'running',
  stuck: 'stuck',
  planned: 'planned',
  open: 'open',
};

function statePillsHtml(tasks) {
  const counts = {};
  for (const t of tasks || []) {
    if (t.done) continue;
    const state = boardStateOf(t);
    counts[state] = (counts[state] || 0) + 1;
  }
  return ['needs-you', 'running', 'stuck', 'planned', 'open']
    .filter((state) => counts[state])
    .map((state) => `<span class="tack-state-pill" data-state="${esc(state)}">${counts[state]} ${BOARD_PILL_LABELS[state]}</span>`)
    .join(' ');
}

function questStateOf(quest) {
  if (quest.done) return 'done';
  const states = new Set((quest.tasks || []).filter((t) => !t.done).map((t) => boardStateOf(t)));
  for (const state of ['needs-you', 'stuck', 'running', 'planned']) {
    if (states.has(state)) return state;
  }
  return 'open';
}

function goalProgressBarHtml(done, total) {
  const pct = total ? Math.round((done / total) * 100) : 0;
  return `<div class="tack-progress tack-progress-wide" role="progressbar" aria-valuemin="0" aria-valuemax="${total}" aria-valuenow="${done}" aria-label="${done} of ${total} done"><span class="tack-progress-bar" style="width:${pct}%"></span></div>`;
}

// Goal cards (tack.board.v1), mock shape: one flat list across the
// selected leaders (no per-leader group headings, no revision
// badges). Each card header carries the goal title, a leader chip,
// "N of M objectives done", a full-width progress bar and state
// pills; each quest row shows its title, done-when line, progress
// pips with "x of y done" and a right-aligned state badge.
function goalCardsHtml(model, { leader, progress = {}, journalQuestHref, goalHref = null }) {
  const questHref = (q, goalId) => (goalHref
    ? goalHref(leader, q, goalId)
    : journalQuestHref(leader, q, goalId));
  return Object.entries(model.goals).map(([id, g]) => {
    const mine = model.quests.filter((q) => q.goal === id);
    const direct = (model.goalTasks || {})[id] || [];
    let done = 0;
    let total = 0;
    const allTasks = [];
    for (const q of mine) {
      const p = progress[q.id];
      if (p) { done += p.done || 0; total += p.total || 0; }
      else {
        done += (q.tasks || []).filter((t) => t.done).length;
        total += (q.tasks || []).length;
      }
      allTasks.push(...(q.tasks || []));
    }
    // Goal-direct objectives (created for this goal with no quest)
    // count and render on this goal's card, not in Misc.
    const directProgress = progress[`__goal__${id}`];
    if (directProgress) { done += directProgress.done || 0; total += directProgress.total || 0; }
    else {
      done += direct.filter((t) => t.done).length;
      total += direct.length;
    }
    allTasks.push(...direct);
    const items = mine.map((q) => {
      const p = progress[q.id] || {
        done: (q.tasks || []).filter((t) => t.done).length,
        total: (q.tasks || []).length,
      };
      const state = questStateOf(q);
      const doneWhen = q.doneWhen
        ? `<span class="tack-quest-donewhen">Done when ${esc(q.doneWhen)}</span>`
        : (q.summary ? `<span class="tack-quest-donewhen">${esc(q.summary)}</span>` : '');
      return `<li class="tack-quest-row">`
        + `<a class="tack-quest-title" href="${esc(questHref(q, id))}" data-quest-key="${esc(scopedKey(leader, q.id))}">${esc(q.title)}</a>`
        + `<span class="tack-badge tack-quest-state" data-state="${esc(state)}">${BOARD_STATE_LABELS[state] || 'Open'}</span>`
        + doneWhen
        + `<span class="tack-quest-progress">${pipsHtml(q.tasks, p)}</span>`
        + `</li>`;
    }).join('');
    const directItems = direct.map((t) => (
      `<li class="tack-quest-row tack-goal-task-row">`
      + `<span class="tack-quest-title">${esc(t.label)}</span>`
      + tackBadge(t)
      + `</li>`
    )).join('');
    const pills = statePillsHtml(allTasks);
    // tack.goal.v1: the goal title opens the goal page; quest rows
    // open it focused on that quest (the Journal stays one click
    // away in the nav and the needs-you strip).
    const goalTitleHref = goalHref ? goalHref(leader, null, id) : null;
    const titleHtml = goalTitleHref
      ? `<a class="tack-goal-title" href="${esc(goalTitleHref)}">${esc(g[0])}</a>`
      : esc(g[0]);
    return `<section class="tack-card tack-goal-card" data-leader="${esc(leader)}" data-goal="${esc(id)}" data-goal-key="${esc(scopedKey(leader, id))}">`
      + `<div class="tack-goal-head"><div class="tack-goal-headline">`
      + `<h3><span class="tack-swatch" style="--hue:${esc(g[1])}" aria-hidden="true"></span>${titleHtml}</h3>`
      + `<p class="tack-goal-meta"><span class="tack-leader-chip" data-leader-chip="${esc(leader)}">${esc(leader)}</span></p>`
      + `</div><p class="tack-goal-count">${done} of ${total} objectives done</p></div>`
      + goalProgressBarHtml(done, total)
      + (pills ? `<p class="tack-goal-pills">${pills}</p>` : '')
      + `<ul class="tack-quest-list">${items + directItems || '<li>No open quests</li>'}</ul></section>`;
  }).join('');
}

// Misc below the goals: goal-less open work, explicitly titled.
// One flattened card across the selected leaders; each row carries
// its leader chip.
function miscHtml(items) {
  const rows = (items || []).map(({ leader, task, href }) => (
    `<li><span class="tack-leader-chip" data-leader-chip="${esc(leader)}">${esc(leader)}</span> <a href="${esc(href)}">${esc(task.label)}</a> ${tackBadge(task)} <span class="tack-worker">${esc(task.worker)}</span></li>`
  )).join('');
  return `<section class="tack-card tack-misc" data-route-slot="misc"><h2>Miscellaneous</h2>`
    + (rows ? `<ul>${rows}</ul>` : '<p>No miscellaneous tasks.</p>')
    + '</section>';
}

function miscItemsFor(model, leader, journalMiscHref) {
  // Goal-direct tasks also sit in the model misc list (the Journal
  // shows them there); on the Board they render under their goal,
  // so Board Misc keeps only genuinely goal-less work.
  const directIds = new Set(
    Object.values(model.goalTasks || {}).flat().map((t) => String(t.id)),
  );
  return ((model.misc && model.misc.tasks) || [])
    .filter((task) => !directIds.has(String(task.id)))
    .map((task) => ({
      leader, task, href: journalMiscHref(leader),
    }));
}

// Open tasks of one annotated model grouped for the rail/strip,
// excluding done quests (their asks are history, not pending work).
function boardItems(model, leader, journalQuestHref) {
  const items = { needs: [], running: [], stuck: [] };
  for (const q of [...(model.quests || []).filter((x) => !x.done), model.misc].filter(Boolean)) {
    for (const t of q.tasks || []) {
      const state = boardStateOf(t);
      const item = { leader, quest: q, task: t, href: journalQuestHref(leader, q, q.goal || '') };
      if (state === 'needs-you') items.needs.push(item);
      else if (state === 'running') items.running.push(item);
      else if (state === 'stuck') items.stuck.push(item);
    }
  }
  return items;
}

// Needs-you strip (mock shape): a pale strip with a count badge and
// one chip per ask — leader badge, ask text and an arrow. Each chip
// is a closed <details> whose panel holds the same one-shot answer
// form the rail used to carry (secondary choices stay closed until
// invoked) plus a link onward to the quest in the Journal.
function needsStripHtml(items, total) {
  const list = items.map(({ leader, quest, task, href }) => (
    `<li><details class="tack-need tack-details" data-quest-key="${esc(scopedKey(leader, quest.id))}">`
    + `<summary class="tack-need-chip"><span class="tack-leader-badge">${esc(leader)}</span> <span class="tack-need-text">${esc(task.ask || task.label)}</span> <span class="tack-need-arrow" aria-hidden="true">→</span></summary>`
    + `<div class="tack-need-panel"><p class="tack-need-ask"><strong>${esc(task.label)}</strong>${task.ask ? ` — ${esc(task.ask)}` : ''}</p>`
    + `<form class="tack-answer-form"${leader ? ` data-leader="${esc(leader)}"` : ''} data-goal="${esc(quest.goal || '')}" data-goal-key="${esc(scopedKey(leader, quest.goal || ''))}" data-quest="${esc(quest.id)}" data-quest-key="${esc(scopedKey(leader, quest.id))}" data-objective="${esc(task.id)}" data-ask="${esc(task.ask || '')}" data-ask-at="${esc(task.asked_at || '')}" data-ask-version="${esc(task.ask_version || '')}">`
    + '<input name="answer" aria-label="Your answer" placeholder="Your answer" autocomplete="off" required>'
    + '<button type="submit">Answer</button><span class="tack-answer-status" role="status"></span></form>'
    + `<p class="tack-need-open"><a href="${esc(href)}">Open quest in Journal →</a></p></div>`
    + '</details></li>'
  )).join('');
  return `<section class="tack-needs-strip" data-route-slot="needs-you-strip" aria-label="Needs you">`
    + `<h2>Needs you ${countBadge(total)}</h2>`
    + (list ? `<ul class="tack-needs-chips">${list}</ul>` : '<p>Nothing needs you right now.</p>')
    + '</section>';
}

function railRowHtml({ quest, task, href, leader }) {
  const meta = [quest.title, leader, task.worker, task.stuck_reason].filter(Boolean).join(' · ');
  return `<li><a class="tack-rail-row" href="${esc(href)}" data-quest-key="${esc(scopedKey(leader, quest.id))}">`
    + `<span class="tack-rail-title">${esc(task.label)}</span>`
    + (meta ? `<span class="tack-rail-meta">${esc(meta)}</span>` : '')
    + '</a></li>';
}

function railBoardHtml({ running = [], stuck = [], routines = [], routinesError = null, routinesRetryHref = '' }) {
  const runningList = running.map(railRowHtml).join('');
  const stuckList = stuck.map(railRowHtml).join('');
  const routineList = routines.map((r) => (
    `<li><span class="tack-rail-row"><span class="tack-rail-title">${esc(r.title)}</span>`
    + `<span class="tack-rail-meta">${esc(r.schedule || 'schedule unknown')}${r.timezone ? ` (${esc(r.timezone)})` : ''}${r.leader ? ` · ${esc(r.leader)}` : ''}</span></span></li>`
  )).join('');
  // Partial data stays explicit without hiding healthy reads: a
  // failed leader's routines are unavailable (with retry), but
  // routines read successfully for another leader stay visible
  // and counted — the heading count is the visible list's length.
  const routinesErrorHtml = routinesError
    ? `<p class="tack-unavailable" role="status">Routines unavailable — upcoming routines could not be read: ${esc(routinesError)}. <a href="${esc(routinesRetryHref)}">Retry — refresh</a></p>`
    : '';
  const routinesBody = (routineList || routinesErrorHtml)
    ? (routineList ? `<ul class="tack-rail-list">${routineList}</ul>` : '') + routinesErrorHtml
    : '<p>No upcoming routines.</p>';
  return `<section class="tack-card" data-route-slot="running"><h2>Running now ${countBadge(running.length)}</h2>`
    + (runningList ? `<ul class="tack-rail-list">${runningList}</ul>` : '<p>Nothing running right now.</p>')
    + '</section>'
    + `<section class="tack-card" data-route-slot="stuck"><h2>Stuck ${countBadge(stuck.length)}</h2>`
    + (stuckList ? `<ul class="tack-rail-list">${stuckList}</ul>` : '<p>Nothing is stuck right now.</p>')
    + '</section>'
    + `<section class="tack-card" data-route-slot="routines"><h2>Routines ${countBadge(routines.length)}</h2>`
    + routinesBody
    + '</section>';
}

// New work starts goal-first: a goal choice is required before a
// title can be sent, and Misc (no goal) is an explicit choice, not
// a silent default. The form stays in a closed <details> until
// invoked and posts through the same action proxy as answers.
function newTaskHtml(leaderEntries) {
  const available = leaderEntries.filter((e) => e && e.model);
  if (!available.length) return '';
  const goalOptions = [];
  for (const e of available) {
    for (const [id, g] of Object.entries(e.model.goals)) {
      goalOptions.push(`<option value="${esc(goalSelectionKey(e.leader, id))}">${esc(g[0])}${available.length > 1 ? ` (${esc(e.leader)})` : ''}</option>`);
    }
  }
  // Goal-first even on All leaders: the form starts with the Goal
  // choice, never a Leader selector. A scoped goal value
  // (<leader>::<goal>) already identifies its leader — tack.js
  // derives the leader from it (and keeps the trailing Leader
  // selector, only needed to place an explicit Misc task, in
  // step) — so the selector can never disagree with the goal.
  const leaderSelect = available.length > 1
    ? `<label>Leader (for Misc) <select name="leader" aria-label="Leader">${available.map((e) => `<option value="${esc(e.leader)}">${esc(e.leader)}</option>`).join('')}</select></label>`
    : `<input type="hidden" name="leader" value="${esc(available[0].leader)}">`;
  return `<details class="tack-new-task-details" data-route-slot="new-task"><summary class="tack-new-task-btn">New task</summary>`
    + '<div class="tack-new-task-panel"><form class="tack-new-task-form">'
    + `<label>Goal <select name="goal" aria-label="Goal" required><option value="" selected>Choose a goal…</option>${goalOptions.join('')}<option value="misc">Misc (no goal)</option></select></label>`
    + leaderSelect
    + '<label>Title <input name="title" aria-label="Task title" placeholder="Task title" autocomplete="off" required></label>'
    + '<button type="submit">New task</button><span class="tack-new-task-status" role="status"></span></form></div></details>';
}

// The Tack shell page for this load's scoped board. Data is the
// journal model (board-journal.mjs) — the same server-side scoped
// read the journal uses, so no evidence or raw records reach the
// page. Route slots for sibling screens exist as landmarks
// (data-route-slot); only links whose routes this server actually
// serves are rendered, unavailable ones stay hidden. The
// needs-you answers sit in a closed <details> in the rail:
// secondary choices stay closed until invoked.
export function renderTackPage(snapshot, { routines = [], routinesError = null } = {}) {
  const model = journalModel(snapshot);
  const progress = annotateBoardModel(model, snapshot);
  const title = snapshot.title || 'Quests';
  const leader = String(snapshot.leader || '');
  const journalQuestHref = (_leader, q, goalId) => {
    const p = new URLSearchParams();
    if (leader) p.set('leader', leader);
    p.set('quest', goalSelectionKey(leader, q.id));
    if (goalId) p.set('goal', String(goalId));
    return `/journal?${p.toString()}#${encodeURIComponent(q.id)}`;
  };
  const journalMiscHref = () => `/journal${leader ? `?leader=${encodeURIComponent(leader)}` : ''}#misc`;
  // tack.goal.v1: quest rows and goal titles open the goal page
  // (scoped keys, scope preserved) instead of the Journal. On a
  // leaderless snapshot no leader is established: omit the leader
  // param and emit bare goal/quest IDs so the link resolves.
  const goalHref = (_leader, q, goalId) => {
    const p = new URLSearchParams();
    if (leader) p.set('leader', leader);
    p.set('goal', goalSelectionKey(leader, goalId));
    if (q) p.set('quest', goalSelectionKey(leader, q.id));
    return `/goal?${p.toString()}`;
  };
  const diagnostics = Array.isArray(snapshot.diagnostics) ? snapshot.diagnostics : [];
  const notice = diagnostics.length
    ? `<p class="tack-notice" role="status">Partial data: ${diagnostics.length} record${diagnostics.length === 1 ? '' : 's'} could not be read in full and ${diagnostics.length === 1 ? 'is' : 'are'} shown as unknown below. Reload to retry.</p>`
    : '';
  const goalCards = goalCardsHtml(model, { leader, progress, journalQuestHref, goalHref });
  const goalsEmpty = Object.keys(model.goals).length
    ? '' : '<p class="tack-empty">No goals yet for this leader.</p>';
  const items = boardItems(model, leader, journalQuestHref);
  const strip = needsStripHtml(items.needs, needsCount(model));
  const misc = miscHtml(miscItemsFor(model, leader, journalMiscHref));
  const goalCount = Object.keys(model.goals).length;
  const boardSummary = `${goalCount} goal${goalCount === 1 ? '' : 's'} · ${items.running.length} running`;
  const sessionLabels = new Set();
  for (const sig of snapshot.signals || []) {
    if (sig && sig.kind === 'session' && sig.key) sessionLabels.add(String(sig.key));
  }
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="tack-contract" content="${TACK_CONTRACT}">
<meta name="tack-board" content="${TACK_BOARD_CONTRACT}">
<title>${esc(title)} · Tack</title>
<link rel="icon" href="/assets/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/assets/tack.css">
</head><body class="tack-shell" data-tack-contract="${TACK_CONTRACT}" data-tack-board="${TACK_BOARD_CONTRACT}" data-revision="${esc(snapshot.revision ?? '')}">
<header class="tack-header">
<button class="tack-menu" id="tack-menu" aria-expanded="false" aria-controls="tack-nav" aria-label="Menu">Menu</button>
<p class="tack-brand">Tack</p><span class="tack-head-title"><span class="tack-title">${esc(title)}</span><span class="tack-board-summary">${esc(boardSummary)}</span></span>
${newTaskHtml([{ leader, model }])}
<label class="tack-leader">Leader <select id="tack-leader" aria-label="Leader"><option selected>${esc(leader)}</option></select></label>
</header>
<div class="tack-layout">
<nav class="tack-nav" id="tack-nav" aria-label="Tack" data-route-slot="nav">
<a href="/tack" aria-current="page">Board</a>
<a class="tack-scope-link" href="/leaders?leader=${esc(leader)}">Leaders</a>
<a class="tack-scope-link" href="/review?leader=${esc(leader)}">Review</a>
<a class="tack-scope-link" href="/routines?leader=${esc(leader)}">Routines</a>
<a class="tack-scope-link" href="/skills?leader=${esc(leader)}">Skills</a>
<a class="tack-scope-link" href="/tools?leader=${esc(leader)}">Tools</a>
<a class="tack-scope-link" href="/knowledge?leader=${esc(leader)}">Knowledge</a>
<a href="/journal">Journal</a>
</nav>
<main class="tack-main" data-route="board">
<h1>${esc(title)}</h1>
${notice}
${strip}
${goalsEmpty}<div class="tack-goals">${goalCards}</div>
${misc}
<details class="tack-card tack-details" data-route-slot="leader"><summary>Leader</summary><p>${esc(leader)}</p><p>Revision ${esc(snapshot.revision ?? 'unknown')}</p></details>
<details class="tack-card tack-details" data-route-slot="sessions"><summary>Sessions</summary><p>${sessionLabels.size} session${sessionLabels.size === 1 ? '' : 's'} attached to this board.</p></details>
</main>
<aside class="tack-rail" aria-label="Contextual">
${railBoardHtml({ running: items.running, stuck: items.stuck, routines: sanitizeRoutines(routines, leader), routinesError, routinesRetryHref: '/tack' })}
</aside>
</div>
<script id="data" type="application/json">${scriptJson(model)}</script>
<script src="/assets/tack.js"></script>
</body></html>
`;
}

// Scoped Tack page (tack.scope.v1): Board -> All leaders ->
// select one leader -> return to All. Every section is keyed by
// leader plus object ID (data-goal-key / data-quest-key), the
// leader filter rides every nav link so it survives navigation,
// and an unavailable leader renders an explicit section with a
// refresh link — never another scope's data. Reads already
// happened server-side per grant; only the scoped model reaches
// the page. The needs-you answer forms live in closed chip panels
// in the strip; the rail carries Running now, Stuck and Routines.
export function renderScopedTackPage(scoped, { grants = [], params = null, searchParams = null, query = null, hash = '' } = {}) {
  const scope = String(scoped.scope || 'all');
  // Preserve every other query filter (and the #quest selection
  // when the caller knows it) on every scope/nav link, so
  // returning to All, switching leader, or opening the Journal
  // never drops the project context. The fragment is not sent to
  // the server, so in the browser tack.js re-applies the live
  // hash to these links on load/hashchange; a caller that does
  // know the hash (tests, other renderers) can pass it here.
  const baseParams = new URLSearchParams();
  const rawParams = params ?? searchParams ?? query ?? null;
  if (rawParams instanceof URLSearchParams) {
    for (const [k, v] of rawParams) baseParams.append(k, v);
  } else if (typeof rawParams === 'string') {
    for (const [k, v] of new URLSearchParams(rawParams.replace(/^\?/, ''))) baseParams.append(k, v);
  } else if (Array.isArray(rawParams)) {
    for (const pair of rawParams) if (pair) baseParams.append(String(pair[0]), String(pair[1] ?? ''));
  } else if (rawParams && typeof rawParams === 'object') {
    for (const [k, v] of Object.entries(rawParams)) {
      if (v === null || v === undefined) continue;
      if (Array.isArray(v)) for (const item of v) baseParams.append(k, String(item));
      else baseParams.append(k, String(v));
    }
  }
  baseParams.delete('leader');
  baseParams.delete('scope');
  const hashPart = hash ? (String(hash).startsWith('#') ? String(hash) : `#${hash}`) : '';
  const hashQuest = hashPart ? new URLSearchParams(hashPart.slice(1)).get('quest') : null;
  const scopeHref = (leader, path = '/tack') => {
    const p = new URLSearchParams();
    p.set('leader', String(leader));
    for (const [k, v] of baseParams) p.append(k, v);
    // The Journal serves one leader, so a known scoped
    // selection also rides its link as ?quest=<leader>::<id>:
    // from All leaders this is how the server knows which
    // leader's journal to open (the fragment alone never
    // reaches it; in the browser tack.js applies the same
    // transfer from the live hash).
    if (path === '/journal' && hashQuest && hashQuest.includes('::')) p.set('quest', hashQuest);
    return `${path}?${p.toString()}${hashPart}`;
  };
  // tack.board.v1 quest links: open the quest in the Journal with
  // its parent goal focused (?goal=), preserving every other
  // filter so returning keeps the same project context.
  const journalQuestHref = (leader, q, goalId) => {
    const p = new URLSearchParams();
    p.set('leader', String(leader));
    for (const [k, v] of baseParams) p.append(k, v);
    p.set('quest', goalSelectionKey(leader, q.id));
    if (goalId) p.set('goal', String(goalId));
    return `/journal?${p.toString()}#${encodeURIComponent(q.id)}`;
  };
  const journalMiscHref = (leader) => {
    const p = new URLSearchParams();
    p.set('leader', String(leader));
    for (const [k, v] of baseParams) p.append(k, v);
    return `/journal?${p.toString()}#misc`;
  };
  // tack.goal.v1: Board goal/quest links open the goal page with
  // scoped keys; the leader scope rides along so returning to the
  // Board restores the same project context.
  const goalHref = (leader, q, goalId) => {
    const p = new URLSearchParams();
    p.set('leader', scope);
    for (const [k, v] of baseParams) {
      if (k === 'goal' || k === 'quest') continue;
      p.append(k, v);
    }
    p.set('goal', goalSelectionKey(leader, goalId));
    if (q) p.set('quest', goalSelectionKey(leader, q.id));
    return `/goal?${p.toString()}`;
  };
  const configured = grants.map((g) => String(g.leader || g));
  const optionLeaders = [];
  for (const name of [...configured, ...scoped.leaders.map((l) => l.leader)]) {
    if (name && !optionLeaders.includes(name)) optionLeaders.push(name);
  }
  const options = [`<option value="all"${scope === 'all' ? ' selected' : ''}>All leaders</option>`]
    .concat(optionLeaders.map((name) => `<option value="${esc(name)}"${scope === name ? ' selected' : ''}>${esc(name)}</option>`))
    .join('');
  const firstAvailable = scoped.leaders.find((l) => l.available);
  const title = firstAvailable ? firstAvailable.title : (scope === 'all' ? 'Quests' : `${scope} board`);
  const heading = scope === 'all' ? 'All leaders' : title;
  const unavailable = scoped.leaders.filter((l) => !l.available);
  const notice = unavailable.length
    ? `<p class="tack-notice" role="status">Partial data: ${unavailable.length} of ${scoped.leaders.length} leader${scoped.leaders.length === 1 ? '' : 's'} unavailable — unavailable sections are shown explicitly below with no data from another scope. Reload to retry.</p>`
    : '';

  // Mock hierarchy (tack.board.v1): one flat list of goal cards
  // across the selected leaders — no per-leader group headings and
  // no revision badges. Each card carries its leader chip instead.
  // Unavailable leaders keep an explicit section (never another
  // scope's data), rendered below Misc so the goals stay first.
  const unavailableSections = [];
  const diagNotices = [];
  let goalCardsAll = '';
  const miscItemsAll = [];
  let goalTotal = 0;
  for (const entry of scoped.leaders) {
    const leader = entry.leader;
    if (!entry.available || !entry.model) {
      unavailableSections.push(
        `<section class="tack-scope-section" data-leader="${esc(leader)}" data-unavailable="true">`
        + `<h2>${esc(leader)}</h2>`
        + `<p class="tack-unavailable" role="status">Unavailable — this leader's grant could not be read (it may have expired or been refused): ${esc(entry.error || 'unavailable')}. No data from another leader is shown here. <a class="tack-scope-link" href="${esc(scopeHref(scope))}">Retry — refresh</a></p>`
        + `</section>`,
      );
      continue;
    }
    if (entry.diagnostics) {
      diagNotices.push(`<p class="tack-notice" role="status">Partial data: ${entry.diagnostics} record${entry.diagnostics === 1 ? '' : 's'} could not be read in full and ${entry.diagnostics === 1 ? 'is' : 'are'} shown as unknown below. Reload to retry.</p>`);
    }
    goalTotal += Object.keys(entry.model.goals).length;
    goalCardsAll += goalCardsHtml(entry.model, { leader, progress: entry.progress || {}, journalQuestHref, goalHref });
    miscItemsAll.push(...miscItemsFor(entry.model, leader, journalMiscHref));
  }
  // An empty goals area is only a fact when every selected leader
  // was actually read: with any unavailable leader in scope, their
  // goals are unknown — the unavailable notice stands alone and
  // must never be joined by a fabricated "No goals yet".
  const goalsEmpty = (!goalCardsAll && !unavailableSections.length)
    ? '<p class="tack-empty">No goals yet for this leader.</p>' : '';
  const sections = diagNotices.join('')
    + goalsEmpty + `<div class="tack-goals">${goalCardsAll}</div>`
    + miscHtml(miscItemsAll)
    + unavailableSections.join('');

  // tack.board.v1 aggregates follow the selection: scoped.leaders
  // holds only in-scope grants (loadScoped fetches nothing else),
  // so strip/rail counts and lists are exactly this scope's.
  const agg = { needs: [], running: [], stuck: [] };
  const allRoutines = [];
  let routinesError = null;
  for (const entry of scoped.leaders) {
    if (!entry.available || !entry.model) continue;
    const items = boardItems(entry.model, entry.leader, journalQuestHref);
    agg.needs.push(...items.needs);
    agg.running.push(...items.running);
    agg.stuck.push(...items.stuck);
    allRoutines.push(...sanitizeRoutines(entry.routines || [], entry.leader));
    if (!routinesError && entry.routinesError) routinesError = `${entry.leader}: ${entry.routinesError}`;
  }
  const strip = needsStripHtml(agg.needs, scoped.needs ?? agg.needs.length);
  const railBoard = railBoardHtml({
    running: agg.running,
    stuck: agg.stuck,
    routines: allRoutines,
    routinesError,
    routinesRetryHref: scopeHref(scope),
  });
  const boardSummary = `${goalTotal} goal${goalTotal === 1 ? '' : 's'} · ${agg.running.length} running`;
  const railLeaders = scoped.leaders.map((l) => (
    l.available
      ? `<li>${esc(l.leader)} — available (revision ${esc(l.revision ?? 'unknown')})</li>`
      : `<li>${esc(l.leader)} — unavailable</li>`
  )).join('');
  const revisions = scoped.leaders.filter((l) => l.available).map((l) => String(l.revision ?? '')).join(',');
  const sessionTotal = scoped.leaders.reduce((n, l) => n + (l.sessionCount || 0), 0);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="tack-contract" content="${TACK_CONTRACT}">
<meta name="tack-scope" content="${TACK_SCOPE_CONTRACT}">
<meta name="tack-board" content="${TACK_BOARD_CONTRACT}">
<title>${esc(title)} · Tack</title>
<link rel="icon" href="/assets/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/assets/tack.css">
</head><body class="tack-shell" data-tack-contract="${TACK_CONTRACT}" data-tack-scope="${TACK_SCOPE_CONTRACT}" data-tack-board="${TACK_BOARD_CONTRACT}" data-scope="${esc(scope)}" data-revision="${esc(revisions)}">
<header class="tack-header">
<button class="tack-menu" id="tack-menu" aria-expanded="false" aria-controls="tack-nav" aria-label="Menu">Menu</button>
<p class="tack-brand">Tack</p><span class="tack-head-title"><span class="tack-title">${esc(title)}</span><span class="tack-board-summary">${esc(boardSummary)}</span></span>
${newTaskHtml(scoped.leaders)}
<label class="tack-leader">Leader <select id="tack-leader" aria-label="Leader">${options}</select></label>
</header>
<div class="tack-layout">
<nav class="tack-nav" id="tack-nav" aria-label="Tack" data-route-slot="nav">
<a class="tack-scope-link" href="${esc(scopeHref(scope))}" aria-current="page">Board</a>
<a class="tack-scope-link" href="${esc(scopeHref(scope, '/leaders'))}">Leaders</a>
<a class="tack-scope-link" href="${esc(scopeHref(scope, '/review'))}">Review</a>
<a class="tack-scope-link" href="${esc(scopeHref(scope, '/routines'))}">Routines</a>
<a class="tack-scope-link" href="${esc(scopeHref(scope, '/skills'))}">Skills</a>
<a class="tack-scope-link" href="${esc(scopeHref(scope, '/tools'))}">Tools</a>
<a class="tack-scope-link" href="${esc(scopeHref(scope, '/knowledge'))}">Knowledge</a>
<a class="tack-scope-link" href="${esc(scopeHref(scope, '/journal'))}">Journal</a>
</nav>
<main class="tack-main" data-route="board">
<h1>${esc(heading)}</h1>
${notice}
${strip}
${sections}
<details class="tack-card tack-details" data-route-slot="leader"><summary>Leader</summary><ul>${railLeaders}</ul></details>
<details class="tack-card tack-details" data-route-slot="sessions"><summary>Sessions</summary><p>${sessionTotal} session${sessionTotal === 1 ? '' : 's'} attached to this board.</p></details>
</main>
<aside class="tack-rail" aria-label="Contextual">
${railBoard}
</aside>
</div>
<script id="data" type="application/json">${scriptJson(scoped)}</script>
<script src="/assets/tack.js"></script>
</body></html>
`;
}

// Routines surface (tack.routine.v1): grouped schedule / event /
// by-hand rows with the Routine, Trigger, Last result, Files
// under and On columns, trigger filters that preserve the leader
// scope, and a composer that starts closed — describe the work,
// preview the interpreted trigger, steps and first firing (which
// writes nothing), then save. Procedures are opt-in starting
// points, Dealer first: loading one only fills the editable
// draft. Reads already happened server-side per grant; an
// unavailable leader renders an explicit section with a retry
// link and no data from another scope.
export function renderRoutinesPage(entries, { grants = [], scope = 'all', params = null, triggerFilter = 'all', scoped = false, nowMs = Date.now() } = {}) {
  const configured = grants.map((g) => String(g.leader || g));
  const baseParams = new URLSearchParams();
  if (params instanceof URLSearchParams) {
    for (const [k, v] of params) baseParams.append(k, v);
  } else if (typeof params === 'string') {
    for (const [k, v] of new URLSearchParams(params.replace(/^\?/, ''))) baseParams.append(k, v);
  } else if (params && typeof params === 'object') {
    for (const [k, v] of Object.entries(params)) {
      if (v === null || v === undefined) continue;
      if (Array.isArray(v)) for (const item of v) baseParams.append(k, String(item));
      else baseParams.append(k, String(v));
    }
  }
  baseParams.delete('leader');
  baseParams.delete('scope');
  baseParams.delete('trigger');
  const hrefFor = (leader, path = '/routines', trigger = null) => {
    const p = new URLSearchParams();
    p.set('leader', String(leader));
    for (const [k, v] of baseParams) p.append(k, v);
    if (trigger) p.set('trigger', trigger);
    return `${path}?${p.toString()}`;
  };
  const filter = ROUTINE_TRIGGER_KINDS.includes(triggerFilter) ? triggerFilter : 'all';
  const optionLeaders = [];
  for (const name of [...configured, ...entries.map((e) => e.leader)]) {
    if (name && !optionLeaders.includes(name)) optionLeaders.push(name);
  }
  const options = (configured.length > 1
    ? [`<option value="all"${scope === 'all' ? ' selected' : ''}>All leaders</option>`]
    : [])
    .concat(optionLeaders.map((name) => `<option value="${esc(name)}"${scope === name ? ' selected' : ''}>${esc(name)}</option>`))
    .join('');
  const composerLeader = scope !== 'all' && configured.includes(scope) ? scope : (configured[0] || entries[0]?.leader || '');
  const composerLeaderOptions = configured.map((name) => (
    `<option value="${esc(name)}"${name === composerLeader ? ' selected' : ''}>${esc(name)}</option>`
  )).join('');
  const unavailable = entries.filter((e) => !e.available);
  const notice = unavailable.length
    ? `<p class="tack-notice" role="status">Partial data: ${unavailable.length} of ${entries.length} leader${entries.length === 1 ? '' : 's'} unavailable — unavailable sections are shown explicitly below with no routines from another scope. Reload to retry.</p>`
    : '';
  const filterChips = [['all', 'All'], ['schedule', 'Scheduled'], ['event', 'Events'], ['manual', 'By hand']]
    .map(([value, label]) => `<a class="tack-scope-link tack-routine-filter" href="${esc(hrefFor(scope, '/routines', value))}"${filter === value ? ' aria-current="page"' : ''}>${label}</a>`)
    .join('');
  const kindHeadings = { schedule: 'Scheduled', event: 'Events', manual: 'By hand' };
  const emptyText = {
    schedule: 'No scheduled routines yet.',
    event: 'No event routines yet.',
    manual: 'No by-hand routines yet.',
  };
  const counts = { schedule: 0, event: 0, manual: 0 };
  for (const entry of entries) {
    if (!entry.available) continue;
    for (const rec of entry.routines || []) counts[routineTriggerKind(rec)] += 1;
  }
  const routineRow = (leader, record) => {
    const kind = routineTriggerKind(record);
    const rid = String(record.id || '');
    const version = record.version ?? '';
    const tzName = String(record.timezone || 'America/Los_Angeles');
    let triggerCell;
    let onCell;
    if (kind === 'schedule') {
      let nextLabel = '';
      if (record.enabled) {
        try {
          const spec = parseSchedule(record.schedule);
          const due = nextRoutineDue(spec, tzName, nowMs);
          if (due != null) nextLabel = `<br><span class="tack-routine-next">Next: ${esc(routineDueLabel(due, tzName))}</span>`;
        } catch { /* the stored schedule label still renders */ }
      }
      triggerCell = `${esc(routineScheduleLabel(record.schedule))} (${esc(tzName)})${nextLabel}`;
      onCell = record.enabled
        ? `<span class="tack-badge" data-state="active">On</span> <button type="button" class="tack-routine-action" data-routine-action="pause" data-leader="${esc(leader)}" data-routine-id="${esc(rid)}" data-version="${esc(version)}">Pause</button>`
        : `<span class="tack-badge" data-state="paused">Paused</span> <button type="button" class="tack-routine-action" data-routine-action="resume" data-leader="${esc(leader)}" data-routine-id="${esc(rid)}" data-version="${esc(version)}">Resume</button>`;
    } else if (kind === 'event') {
      const when = String(record.extra?.event_description || record.extra?.tack_event || '').trim();
      triggerCell = `Event: ${esc(when || 'when its event happens')}`;
      onCell = '<span class="tack-badge" data-state="open">Event</span>';
    } else {
      triggerCell = 'By hand';
      onCell = '<span class="tack-badge" data-state="open">By hand</span>';
    }
    const lastResult = record.last_fired_at
      ? `${esc(String(record.last_fired_at))}${record.last_objective_id ? `<br><span class="tack-routine-last-objective">${esc(String(record.last_objective_id))}</span>` : ''}`
      : 'Never fired';
    const filesUnder = String(record.extra?.files_under || record.quest || 'misc');
    return `<tr data-leader="${esc(leader)}" data-routine-id="${esc(rid)}" data-version="${esc(version)}" data-trigger-kind="${kind}">`
      + `<td data-label="Routine"><strong>${esc(record.title || rid)}</strong><br><span class="tack-routine-id">${esc(rid)}</span><br>`
      + `<button type="button" class="tack-routine-action" data-routine-action="fire" data-leader="${esc(leader)}" data-routine-id="${esc(rid)}" data-version="${esc(version)}">Run once</button> <span class="tack-routine-action-status" role="status"></span></td>`
      + `<td data-label="Trigger">${triggerCell}</td>`
      + `<td data-label="Last result">${lastResult}</td>`
      + `<td data-label="Files under">${esc(filesUnder)}</td>`
      + `<td data-label="On">${onCell}</td></tr>`;
  };
  const sections = entries.map((entry) => {
    const leader = entry.leader;
    if (!entry.available) {
      return `<section class="tack-scope-section" data-leader="${esc(leader)}" data-unavailable="true">`
        + `<h2>${esc(leader)}</h2>`
        + `<p class="tack-unavailable" role="status">Unavailable — this leader's routines could not be read: ${esc(entry.error || 'unavailable')}. No routines from another leader are shown here. <a class="tack-scope-link" href="${esc(hrefFor(scope, '/routines', filter === 'all' ? null : filter))}">Retry — refresh</a></p>`
        + `</section>`;
    }
    const routines = Array.isArray(entry.routines) ? entry.routines : [];
    const groups = ROUTINE_TRIGGER_KINDS
      .filter((kind) => filter === 'all' || filter === kind)
      .map((kind) => {
        const mine = routines.filter((r0) => routineTriggerKind(r0) === kind);
        const rows = mine.map((r0) => routineRow(leader, r0)).join('')
          || `<tr><td data-label="Routine">${emptyText[kind]}</td><td data-label="Trigger"></td><td data-label="Last result"></td><td data-label="Files under"></td><td data-label="On"></td></tr>`;
        return `<section class="tack-routine-group" data-trigger-group="${kind}"><h3>${kindHeadings[kind]} (${mine.length})</h3>`
          + `<table class="tack-table tack-routine-table"><caption>${esc(leader)} ${esc(kindHeadings[kind].toLowerCase())} routines</caption><thead><tr>`
          + '<th scope="col">Routine</th><th scope="col">Trigger</th><th scope="col">Last result</th><th scope="col">Files under</th><th scope="col">On</th>'
          + `</tr></thead><tbody>${rows}</tbody></table></section>`;
      }).join('');
    return `<section class="tack-scope-section" data-leader="${esc(leader)}" data-available="true"><h2>${esc(leader)}</h2>${groups}</section>`;
  }).join('');
  const leaderList = entries.map((e) => (
    e.available ? `<li>${esc(e.leader)} — available (${(e.routines || []).length} routines)</li>` : `<li>${esc(e.leader)} — unavailable</li>`
  )).join('');
  const timezones = ['America/Los_Angeles', 'America/New_York', 'UTC', 'Europe/London', 'Asia/Tokyo']
    .map((tz, i) => `<option value="${tz}"${i === 0 ? ' selected' : ''}>${tz}</option>`).join('');
  const weekdayOptions = ROUTINE_WEEKDAYS
    .map((d) => `<option value="${d}">${ROUTINE_WEEKDAY_NAMES[d]}</option>`).join('');
  const pageData = {
    contract: TACK_ROUTINE_CONTRACT,
    scope,
    trigger: filter,
    leaders: entries.map((e) => ({
      leader: e.leader, available: Boolean(e.available), error: e.error || null,
      routines: e.available ? (e.routines || []) : [],
    })),
  };
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="tack-contract" content="${TACK_CONTRACT}">
<meta name="tack-routine" content="${TACK_ROUTINE_CONTRACT}">
${scoped ? `<meta name="tack-scope" content="${TACK_SCOPE_CONTRACT}">\n` : ''}<title>Routines · Tack</title>
<link rel="icon" href="/assets/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/assets/tack.css">
</head><body class="tack-shell" data-tack-contract="${TACK_CONTRACT}" data-tack-routine="${TACK_ROUTINE_CONTRACT}" data-scope="${esc(scope)}">
<header class="tack-header">
<button class="tack-menu" id="tack-menu" aria-expanded="false" aria-controls="tack-nav" aria-label="Menu">Menu</button>
<p class="tack-brand">Tack</p><span class="tack-title">Routines</span>
<label class="tack-leader">Leader <select id="tack-leader" aria-label="Leader">${options}</select></label>
</header>
<div class="tack-layout">
<nav class="tack-nav" id="tack-nav" aria-label="Tack" data-route-slot="nav">
<a class="tack-scope-link" href="${esc(hrefFor(scope, '/tack'))}">Board</a>
<a class="tack-scope-link" href="${esc(hrefFor(scope, '/leaders'))}">Leaders</a>
<a class="tack-scope-link" href="${esc(hrefFor(scope, '/review'))}">Review</a>
<a class="tack-scope-link" href="${esc(hrefFor(scope, '/routines', filter === 'all' ? null : filter))}" aria-current="page">Routines</a>
<a class="tack-scope-link" href="${esc(hrefFor(scope, '/skills'))}">Skills</a>
<a class="tack-scope-link" href="${esc(hrefFor(scope, '/tools'))}">Tools</a>
<a class="tack-scope-link" href="${esc(hrefFor(scope, '/knowledge'))}">Knowledge</a>
<a class="tack-scope-link" href="${esc(hrefFor(scope, '/journal'))}">Journal</a>
</nav>
<main class="tack-main" data-route="routines">
<h1>Routines</h1>
${notice}
<p class="tack-leader-links tack-routine-filters" aria-label="Trigger filters">${filterChips}</p>
<details class="tack-card tack-details" id="tack-routine-procedures"><summary>Procedures</summary>
<p>Starting points you can load into the composer below and edit. Loading a procedure writes nothing — a routine exists only once you preview it and press Save under your leader.</p>
<ul class="tack-procedures">
<li><button type="button" class="tack-procedure-use" data-procedure="dealer">Use this procedure</button> <strong>Dealer queue</strong> — Optional: nothing is set up or runs until you save it yourself. When a Dealer pass lands, work the queue in order and record each result.</li>
<li><button type="button" class="tack-procedure-use" data-procedure="morning-check">Use this procedure</button> <strong>Morning check</strong> — Every day at 06:00, run the morning check and report what changed.</li>
</ul>
</details>
<details class="tack-card tack-details" id="tack-routine-composer"><summary>New routine — describe the work</summary>
<form id="tack-routine-form" class="tack-routine-form" autocomplete="off">
<label>Owner leader <select name="leader" aria-label="Owner leader">${composerLeaderOptions}</select></label>
<label>Routine name <input name="title" placeholder="e.g. Morning check" required></label>
<label>Routine ID <input name="id" placeholder="morning-check"></label>
<fieldset class="tack-routine-triggers"><legend>Trigger</legend>
<label><input type="radio" name="trigger_kind" value="schedule" checked> Scheduled</label>
<label><input type="radio" name="trigger_kind" value="event"> Event</label>
<label><input type="radio" name="trigger_kind" value="manual"> By hand</label>
</fieldset>
<div data-trigger-field="schedule" class="tack-routine-fields">
<label>Frequency <select name="frequency" aria-label="Frequency"><option value="daily">Every day</option><option value="weekly">Weekly</option><option value="cron">Cron</option></select></label>
<label data-freq-field="daily weekly">Time <input name="time" type="time" value="06:00"></label>
<label data-freq-field="weekly" hidden>Weekday <select name="weekday" aria-label="Weekday">${weekdayOptions}</select></label>
<label data-freq-field="cron" hidden>Cron <input name="cron" value="0 6 * * 1,4" placeholder="0 6 * * 1,4"></label>
<label>Time zone <select name="timezone" aria-label="Time zone">${timezones}</select></label>
<label class="tack-routine-enabled"><input type="checkbox" name="enabled" checked> On when saved (scheduled routines)</label>
</div>
<div data-trigger-field="event" class="tack-routine-fields" hidden>
<label>When this happens <input name="event_description" placeholder="e.g. a Dealer pass lands"></label>
<p class="tack-routine-note">Saved ready to run by hand; it fires on its own once an event source is connected.</p>
</div>
<div data-trigger-field="manual" class="tack-routine-fields" hidden>
<p class="tack-routine-note">Runs only when you press Run once — it never fires on a schedule.</p>
</div>
<label>Describe the work <textarea name="instructions" rows="3" placeholder="What should happen each time this routine fires?" required></textarea></label>
<label>Files under <input name="files_under" value="misc"></label>
<div class="tack-routine-buttons">
<button type="button" id="tack-routine-preview-btn">Preview routine</button>
<button type="submit" id="tack-routine-save" disabled>Save routine</button>
<span class="tack-routine-status" id="tack-routine-status" role="status"></span>
</div>
<div id="tack-routine-preview" class="tack-routine-preview" hidden></div>
</form>
</details>
${sections}
</main>
<aside class="tack-rail" aria-label="Contextual">
<section class="tack-card" data-route-slot="routines-summary"><h2>Routines</h2>
<p>Scheduled ${counts.schedule} · Events ${counts.event} · By hand ${counts.manual}</p>
<p>Previewing writes nothing. Saving, pausing, resuming and running once go through your leader's routines on this board's server.</p></section>
<section class="tack-card" data-route-slot="leader"><h2>Leader</h2><ul>${leaderList}</ul></section>
</aside>
</div>
<script id="data" type="application/json">${scriptJson(pageData)}</script>
<script src="/assets/tack.js"></script>
</body></html>
`;
}

// ---- tack.goal.v1: goal page ----
// Split a `goal`/`quest` selection param into its scoped leader
// (when written <leader>::<id>) and the bare object ID. Bare IDs
// stay valid for the single-leader board.
export function parseGoalSelection(value) {
  const raw = String(value ?? '');
  const sep = raw.indexOf('::');
  if (sep > 0) return { leader: raw.slice(0, sep), id: raw.slice(sep + 2) };
  return { leader: '', id: raw };
}

// The raw snapshot goal a bare/scoped selection names: exact ID
// first, then a unique `/<id>` suffix (a bare `G1` on a board whose
// stored IDs are `<leader>/G1`). The unlinked bucket is never a goal.
function findGoalEntry(snapshot, goalId) {
  const goals = ((snapshot && snapshot.goals) || []).filter((g) => g && !g.unlinked && g.id);
  const exact = goals.find((g) => String(g.id) === String(goalId));
  if (exact) return exact;
  const suffix = goals.filter((g) => String(g.id).endsWith(`/${goalId}`));
  return suffix.length === 1 ? suffix[0] : null;
}

// Runs cell (tack.goal.v1): a run chip only for a run the snapshot
// actually signals — live now, or waiting on a run whose signal is
// gone. Anything else is honestly "None yet", never an invented run.
// Done wins first, mirroring classifyBoardTask: a completed (or
// canceled) objective's stored signal_state/waiting_on are inert
// history (docs/status-invariants.md), so they must never surface as
// a live Running or Waiting chip beside the Done badge.
export function goalRunChipHtml(raw, task) {
  if ((task && (task.done || task.board_state === 'done'))
    || (raw && (raw.status === 'done' || raw.status === 'canceled'))) {
    return '<small>None yet</small>';
  }
  const signal = raw && raw.signal_state ? String(raw.signal_state).toLowerCase() : '';
  // Signal-first, matching the board classification: a live run
  // signal is Running; waiting on a run with no live signal is the
  // waiting chip (the journal's broader live mark must not upgrade
  // it back to Running here).
  if (raw && BOARD_RUNNING_SIGNALS.has(signal)) {
    const who = task && task.worker ? ` · ${esc(task.worker)}` : '';
    return `<span class="tack-run-chip" data-run-state="running">Running${who}</span>`;
  }
  if (raw && raw.waiting_on === 'run') {
    return '<span class="tack-run-chip" data-run-state="waiting">Waiting on run</span>';
  }
  if (task && task.live) {
    const who = task.worker ? ` · ${esc(task.worker)}` : '';
    return `<span class="tack-run-chip" data-run-state="running">Running${who}</span>`;
  }
  return '<small>None yet</small>';
}

// Check cell (tack.goal.v1): the objective's check-by date when one
// is recorded, plus its done_check text when present. No check date
// is shown as "No check set", never a fabricated date.
export function goalCheckCellHtml(raw) {
  const parts = [];
  if (raw && raw.check_by) {
    parts.push(`<span class="tack-check-by">${esc(raw.check_by)}<small>Check by</small></span>`);
  }
  if (raw && raw.done_check) {
    parts.push(`<span class="tack-done-check">${esc(raw.done_check)}</span>`);
  }
  return parts.length ? parts.join('<br>') : '<span class="tack-no-check">No check set</span>';
}

function goalObjectiveRowsHtml(tasks, rawById, objectiveHrefFor = null) {
  if (!tasks.length) return '<tr><td data-label="Objective">No objectives yet.</td><td data-label="Check"></td><td data-label="State"></td><td data-label="Runs"></td></tr>';
  return tasks.map((t) => {
    const raw = rawById.get(String(t.id)) || null;
    const sublines = [];
    if (t.ask) sublines.push(`<small class="tack-objective-ask">Needs you — ${esc(t.ask)}</small>`);
    if (raw && raw.routine_id) sublines.push(`<small class="tack-objective-routine">Opened by routine · ${esc(raw.routine_id)}</small>`);
    if (t.stuck_reason) sublines.push(`<small class="tack-objective-stuck">${esc(t.stuck_reason)}</small>`);
    // tack.run.v1: every objective row opens its inspector; when
    // the snapshot records a run for it the deep link names that
    // run, otherwise the inspector shows the latest attempt (or
    // the explicit no-runs state).
    const inspectHref = objectiveHrefFor ? objectiveHrefFor(raw, t) : null;
    const inspect = inspectHref
      ? ` <a class="tack-objective-inspect" href="${esc(inspectHref)}">Inspect run →</a>` : '';
    return '<tr>'
      + `<td data-label="Objective"><strong>${esc(t.label)}</strong>${inspect}${sublines.join('')}</td>`
      + `<td data-label="Check">${goalCheckCellHtml(raw)}</td>`
      + `<td data-label="State">${tackBadge(t)}</td>`
      + `<td data-label="Runs">${goalRunChipHtml(raw, t)}</td>`
      + '</tr>';
  }).join('');
}

function goalObjectiveTableHtml(caption, leader, tasks, rawById, objectiveHrefFor = null) {
  return `<table class="tack-table tack-obj-table" data-leader="${esc(leader)}" aria-label="${esc(caption)}"><thead><tr>`
    + '<th scope="col">Objective</th><th scope="col">Check</th><th scope="col">State</th><th scope="col">Runs</th>'
    + `</tr></thead><tbody>${goalObjectiveRowsHtml(tasks, rawById, objectiveHrefFor)}</tbody></table>`;
}

// In-context New objective (tack.goal.v1): a closed <details> per
// quest posting through the existing scoped Quest write
// (/actions/create with place "quest"). Rendered only when this
// board holds a grant (write scope) for the goal's leader.
function goalNewObjectiveHtml({ leader, goalId, questId }) {
  return '<details class="tack-new-objective-details"><summary class="tack-new-objective-btn">New objective</summary>'
    + `<form class="tack-new-objective-form" data-leader="${esc(leader)}" data-goal="${esc(goalId)}" data-quest="${esc(questId)}" data-quest-key="${esc(scopedKey(leader, questId))}">`
    + '<label>Title <input name="title" aria-label="Objective title" placeholder="Objective title" autocomplete="off" required></label>'
    + '<button type="submit">New objective</button>'
    + '<span class="tack-new-objective-status" role="status"></span></form></details>';
}

// Goal page shell (tack.goal.v1): same Tack header/nav/rail as the
// Board. ctx.mode is 'goal' (one scoped snapshot read), 'chooser'
// (no goal requested: every in-scope goal/quest listed), or
// 'unavailable' (explicit failure with retry, no other scope's
// data, no write form). Goal rows come from the complete
// goal-detail model over the full scoped snapshot — every quest
// (done goals included) and every non-canceled objective — plus
// the raw snapshot's check/run fields, so rows always agree with
// the progress counts. The journal model would skip a done goal's
// quests and cap completed objectives per quest.
export function renderGoalPage(ctx = {}) {
  const mode = ctx.mode || 'unavailable';
  const leader = String(ctx.leader || '');
  const scope = String(ctx.scope || leader || 'all');
  const grants = ctx.grants || [];
  const configured = grants.map((g) => String(g.leader || g));
  const optionLeaders = [];
  for (const name of [...configured, leader, scope !== 'all' ? scope : '']) {
    if (name && name !== 'all' && !optionLeaders.includes(name)) optionLeaders.push(name);
  }
  const options = (configured.length > 1
    ? [`<option value="all"${scope === 'all' ? ' selected' : ''}>All leaders</option>`]
    : [])
    .concat(optionLeaders.map((name) => `<option value="${esc(name)}"${scope === name ? ' selected' : ''}>${esc(name)}</option>`))
    .join('');
  const backHref = ctx.backHref || '/tack';
  const retryHref = ctx.retryHref || '/goal';
  const journalHref = leader
    ? `/journal?leader=${encodeURIComponent(leader)}${ctx.questKey ? `&quest=${encodeURIComponent(ctx.questKey)}` : ''}${ctx.goalId ? `&goal=${encodeURIComponent(ctx.goalId)}` : ''}`
    : '/journal';
  const leadersHref = `/leaders?leader=${encodeURIComponent(scope)}`;
  const reviewHref = `/review?leader=${encodeURIComponent(scope)}`;
  const routinesHref = `/routines?leader=${encodeURIComponent(scope)}`;
  const toolsHref = `/tools?leader=${encodeURIComponent(scope)}`;
  const knowledgeHref = `/knowledge?leader=${encodeURIComponent(scope)}`;

  let heading = 'Goal';
  let pageTitle = 'Goal';
  let body = '';
  let preHeading = '';
  let railExtra = '';
  let pageData = { contract: TACK_GOAL_CONTRACT, mode, leader: leader || null, scope };

  if (mode === 'unavailable') {
    heading = 'Goal unavailable';
    pageTitle = 'Goal unavailable';
    body = `<section class="tack-scope-section" data-unavailable="true">`
      + `<p class="tack-unavailable" role="status">Unavailable — this goal could not be read${leader ? ` for ${esc(leader)}` : ''}: ${esc(ctx.error || 'unavailable')}. No data from another leader is shown here. <a href="${esc(retryHref)}">Retry — refresh</a></p>`
      + `<p><a href="${esc(backHref)}">← Back to the Board</a></p></section>`;
  } else if (mode === 'not-found') {
    heading = 'Goal not found';
    pageTitle = 'Goal not found';
    body = `<section class="tack-scope-section" data-not-found="true">`
      + `<p class="tack-notice" role="status">Goal ${esc(ctx.goalId || '')} was not found${leader ? ` for ${esc(leader)}` : ''} on this board. <a href="${esc(retryHref)}">Retry — refresh</a> or <a href="${esc(backHref)}">return to the Board</a>.</p></section>`;
  } else if (mode === 'chooser') {
    heading = 'Choose a goal';
    pageTitle = 'Choose a goal';
    const sections = (ctx.chooserLeaders || []).map((entry) => {
      if (!entry.available) {
        return `<section class="tack-scope-section" data-leader="${esc(entry.leader)}" data-unavailable="true"><h2>${esc(entry.leader)}</h2>`
          + `<p class="tack-unavailable" role="status">Unavailable — this leader's goals could not be read: ${esc(entry.error || 'unavailable')}. <a href="${esc(retryHref)}">Retry — refresh</a></p></section>`;
      }
      const goals = (entry.goals || []).map((g) => {
        const questLinks = (g.quests || []).map((q) => (
          `<li><a href="${esc(q.href)}">${esc(q.title)}</a></li>`
        )).join('');
        return `<section class="tack-card tack-goal-pick" data-leader="${esc(entry.leader)}" data-goal="${esc(g.id)}" data-goal-key="${esc(scopedKey(entry.leader, g.id))}">`
          + `<h3><a href="${esc(g.href)}">${esc(g.title)}</a></h3>`
          + (questLinks ? `<ul>${questLinks}</ul>` : '<p>No quests yet.</p>')
          + '</section>';
      }).join('');
      return `<section class="tack-scope-section" data-leader="${esc(entry.leader)}" data-available="true"><h2>${esc(entry.leader)}</h2>${goals || '<p class="tack-empty">No goals yet for this leader.</p>'}</section>`;
    }).join('');
    body = sections || '<p class="tack-empty">No goals yet.</p>';
    if (ctx.ambiguousQuest) {
      body = `<p class="tack-notice" role="status">Quest ${esc(ctx.ambiguousQuest)} matches multiple goals. Choose a goal below.</p>` + body;
    }
  } else {
    // mode 'goal'
    const snapshot = ctx.snapshot;
    const rawGoal = ctx.rawGoal;
    const goalId = String(rawGoal.id);
    const model = ctx.model || journalModel(snapshot, { complete: true });
    const progress = ctx.progress || annotateBoardModel(model, snapshot);
    const rawById = new Map();
    for (const o of rawGoal.objectives || []) {
      if (o && o.id) rawById.set(String(o.id), o);
    }
    const modelQuestById = new Map((model.quests || []).map((q) => [String(q.id), q]));
    const banner = String(rawGoal.banner || '').trim();
    pageTitle = String(rawGoal.title || goalId);
    heading = pageTitle;
    pageData = {
      contract: TACK_GOAL_CONTRACT, mode,
      leader, scope,
      goal: goalSelectionKey(leader, goalId),
      quest: ctx.focusedQuestId ? goalSelectionKey(leader, ctx.focusedQuestId) : null,
    };
    const diagnostics = Array.isArray(snapshot.diagnostics) ? snapshot.diagnostics : [];
    const notice = diagnostics.length
      ? `<p class="tack-notice" role="status">Partial data: ${diagnostics.length} record${diagnostics.length === 1 ? '' : 's'} could not be read in full and ${diagnostics.length === 1 ? 'is' : 'are'} shown as unknown below. Reload to retry.</p>`
      : '';
    const questNotice = ctx.questNotice
      ? `<p class="tack-notice" role="status">${esc(ctx.questNotice)} <a href="${esc(ctx.questClearHref || retryHref)}">Show all quests</a></p>`
      : '';
    // Summary cards (mock shape): Owner / Why / Measure / Limits /
    // Progress. Every value comes from the stored goal record or the
    // scoped snapshot counts; an unrecorded field reads as such,
    // explicit. Measure is the goal's stored done_when.
    const limits = [];
    if (rawGoal.limits) limits.push(String(rawGoal.limits));
    else if (rawGoal.extra && rawGoal.extra.limits) limits.push(String(rawGoal.extra.limits));
    if (rawGoal.review_date) limits.push(`Review by ${rawGoal.review_date}`);
    if (rawGoal.priority !== null && rawGoal.priority !== undefined) limits.push(`Priority ${rawGoal.priority}`);
    let done = 0;
    let total = 0;
    for (const o of rawGoal.objectives || []) {
      if (!o || o.status === 'canceled') continue;
      total += 1;
      if (o.status === 'done') done += 1;
    }
    const summary = `<div class="tack-goal-summary">`
      + `<div class="tack-card"><small class="tack-goal-card-lbl">Owner</small><span>${esc(model.owner || 'You')}</span></div>`
      + `<div class="tack-card"><small class="tack-goal-card-lbl">Why</small><span>${esc(rawGoal.why ? String(rawGoal.why) : 'No why recorded')}</span></div>`
      + `<div class="tack-card"><small class="tack-goal-card-lbl">Measure</small><span>${esc(rawGoal.done_when ? String(rawGoal.done_when) : 'No measure recorded')}</span></div>`
      + `<div class="tack-card"><small class="tack-goal-card-lbl">Limits</small><span>${esc(limits.length ? limits.join(' · ') : 'No limits recorded')}</span></div>`
      + `<div class="tack-card"><small class="tack-goal-card-lbl">Progress</small><span><b>${done} of ${total} done</b></span>${goalProgressBarHtml(done, total)}</div>`
      + '</div>';
    const crumbs = `<nav class="tack-goal-crumbs" aria-label="Breadcrumb"><a href="${esc(backHref)}">Board</a>`
      + `<span aria-hidden="true">›</span><span>${esc(goalId)}${banner ? ` · ${esc(banner)}` : ''}</span></nav>`;
    // tack.run.v1: each objective row opens its run inspector,
    // scoped to this leader and naming the snapshot-recorded run
    // when the objective carries one.
    const objectiveHrefFor = (raw, task) => {
      const oid = raw && raw.id ? String(raw.id) : String(task.id);
      const p = new URLSearchParams();
      p.set('leader', String(scope));
      p.set('objective', goalSelectionKey(leader, oid));
      const run = raw && raw.run ? String(raw.run) : '';
      if (run) p.set('run', run);
      return `/objective?${p.toString()}`;
    };
    // Ordered quests (snapshot order), each with its Done-when line,
    // state/progress meta, objective checks table and — only in
    // write scope — a closed in-context New objective form.
    const questSections = (rawGoal.quests || []).map((rawQuest) => {
      const qid = String(rawQuest.id);
      const mq = modelQuestById.get(qid) || {
        id: qid, title: String(rawQuest.title || qid), done: false, tasks: [],
      };
      const tasks = mq.tasks || [];
      const p = progress[qid] || {
        done: tasks.filter((t) => t.done).length, total: tasks.length,
      };
      const focused = ctx.focusedQuestId && String(ctx.focusedQuestId) === qid;
      const state = questStateOf(mq);
      const byLine = mq.done
        ? (rawQuest.done ? `Done ${rawQuest.done}` : 'Done')
        : (rawQuest.by ? `By ${rawQuest.by}`
          : (rawQuest.check_by ? `Check by ${rawQuest.check_by}` : ''));
      const doneWhen = rawQuest.done_when || mq.doneWhen || mq.summary || '';
      const hold = rawQuest.hold || (rawQuest.extra && rawQuest.extra.hold) || '';
      const shortId = qid.split('/').pop();
      const questTitle = mq.title || String(rawQuest.title || qid);
      return `<section class="tack-card tack-goal-quest${focused ? ' tack-goal-quest-focus tack-selected' : ''}" id="q-${esc(qid)}" data-leader="${esc(leader)}" data-quest="${esc(qid)}" data-quest-key="${esc(scopedKey(leader, qid))}"${focused ? ` data-focus-quest="${esc(scopedKey(leader, qid))}" aria-current="true"` : ''}>`
        + `<header class="tack-goal-quest-head"><div class="tack-goal-quest-titlewrap"><span class="tack-quest-qid">${esc(shortId)}</span><h2>${esc(questTitle)}</h2>`
        + `<p class="tack-quest-donewhen-line"><strong>Done when</strong> ${esc(doneWhen || 'No done-when recorded')}</p></div>`
        + `<div class="tack-goal-quest-meta"><span class="tack-badge" data-state="${esc(state)}">${BOARD_STATE_LABELS[state] || 'Open'}</span>${byLine ? `<small>${esc(byLine)}</small>` : ''}</div></header>`
        + (hold ? `<p class="tack-goal-quest-note">${esc(hold)}</p>` : '')
        + `<p class="tack-goal-quest-progress">${pipsHtml(tasks, p)}</p>`
        + goalObjectiveTableHtml(`${questTitle} objectives`, leader, tasks, rawById, objectiveHrefFor)
        + (ctx.writable ? goalNewObjectiveHtml({ leader, goalId, questId: qid }) : '')
        + '</section>';
    }).join('');
    // Goal-direct objectives (created for this goal with no quest)
    // keep the same checks table, without a write form.
    const direct = (model.goalTasks || {})[goalId] || [];
    const directSection = direct.length
      ? `<section class="tack-card tack-goal-quest tack-goal-direct" data-leader="${esc(leader)}" data-goal="${esc(goalId)}">`
        + '<header class="tack-goal-quest-head"><div class="tack-goal-quest-titlewrap"><h2>Directly under this goal</h2></div></header>'
        + goalObjectiveTableHtml('Objectives directly under this goal', leader, direct, rawById, objectiveHrefFor)
        + '</section>'
      : '';
    body = notice + questNotice + summary
      + (questSections || '<p class="tack-empty">No quests yet for this goal.</p>')
      + directSection;
    preHeading = crumbs;
    railExtra = `<section class="tack-card" data-route-slot="goal-summary"><h2>Goal</h2>`
      + `<p><span class="tack-leader-chip" data-leader-chip="${esc(leader)}">${esc(leader)}</span></p>`
      + `<p>${done} of ${total} objectives done</p>`
      + `<p><a href="${esc(backHref)}">← Board</a> · <a href="${esc(journalHref)}">Journal</a></p></section>`
      + `<section class="tack-card" data-route-slot="leader"><h2>Leader</h2><p>${esc(leader)}</p><p>Revision ${esc(snapshot.revision ?? 'unknown')}</p></section>`;
  }

  const revisions = ctx.revision !== undefined && ctx.revision !== null ? String(ctx.revision) : '';
  // NOT-1875: /goal is not itself a top-level nav destination, so no
  // Tack nav item carries aria-current="page" on any goal mode
  // (goal, chooser, unavailable, not-found) — in particular Journal
  // must never read as the current page to assistive technology.
  // Pages that are nav destinations (Board, Routines, …) mark their
  // own item in their own templates.
  const goalNav = [
    [backHref, 'Board'],
    [leadersHref, 'Leaders'],
    [reviewHref, 'Review'],
    [routinesHref, 'Routines'],
    [toolsHref, 'Tools'],
    [knowledgeHref, 'Knowledge'],
    [journalHref, 'Journal'],
  ].map(([href, label]) => `<a class="tack-scope-link" href="${esc(href)}">${label}</a>`).join('\n');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="tack-contract" content="${TACK_CONTRACT}">
<meta name="tack-goal" content="${TACK_GOAL_CONTRACT}">
<title>${esc(pageTitle)} · Tack</title>
<link rel="icon" href="/assets/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/assets/tack.css">
</head><body class="tack-shell" data-tack-contract="${TACK_CONTRACT}" data-tack-goal="${TACK_GOAL_CONTRACT}" data-scope="${esc(scope)}" data-revision="${esc(revisions)}">
<header class="tack-header">
<button class="tack-menu" id="tack-menu" aria-expanded="false" aria-controls="tack-nav" aria-label="Menu">Menu</button>
<p class="tack-brand">Tack</p><span class="tack-head-title"><span class="tack-title">${esc(pageTitle)}</span><span class="tack-board-summary">${esc(leader)}</span></span>
<label class="tack-leader">Leader <select id="tack-leader" aria-label="Leader">${options}</select></label>
</header>
<div class="tack-layout">
<nav class="tack-nav" id="tack-nav" aria-label="Tack" data-route-slot="nav">
${goalNav}
</nav>
<main class="tack-main" data-route="goal">
${preHeading}<h1>${esc(heading)}</h1>
${body}
</main>
<aside class="tack-rail" aria-label="Contextual">
${railExtra || `<section class="tack-card" data-route-slot="leader"><h2>Leader</h2><p>${esc(leader || 'none')}</p></section>`}
</aside>
</div>
<script id="data" type="application/json">${scriptJson(pageData)}</script>
<script src="/assets/tack.js"></script>
</body></html>
`;
}

// ---- tack.run.v1: objective inspector ----
// Scoped reads only: the caller (loadObjectiveData) has already
// resolved one configured grant and verified every record against
// it. What renders here is exactly what those reads recorded —
// attempts, evidence events, grades and the stored result for the
// selected run — and missing pieces render as explicit states.
const RUN_ATTEMPT_STATE_LABELS = {
  complete: 'Complete', failed: 'Failed', pending: 'Pending',
  accepted: 'Accepted', uncertain: 'Uncertain',
};

function scalarText(value) {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

function attemptTabId(attempt) {
  return scalarText(attempt?.run) || String(attempt?.id || '');
}

function sortAttempts(attempts) {
  return [...attempts].sort((a, b) => {
    const ka = String(a.created_at || a.updated_at || a.id || '');
    const kb = String(b.created_at || b.updated_at || b.id || '');
    return ka < kb ? -1 : ka > kb ? 1 : String(a.id || '').localeCompare(String(b.id || ''));
  });
}

// The snapshot objective (and its goal/quest placement) a bare or
// scoped selection names: exact ID first, then a unique `/<id>`
// suffix. The unlinked bucket is searched too — Misc objectives
// inspect like any other, with Misc as their placement.
export function findObjectiveInSnapshot(snapshot, objectiveId) {
  const wanted = String(objectiveId || '');
  if (!wanted) return null;
  const entries = [];
  for (const goal of (snapshot && snapshot.goals) || []) {
    if (!goal) continue;
    for (const raw of goal.objectives || []) {
      if (!raw || !raw.id) continue;
      entries.push({
        raw, goal: goal.unlinked ? null : goal, isMisc: Boolean(goal.unlinked),
        quest: (goal.quests || []).find((q) => q && String(q.id) === String(raw.quest)) || null,
      });
    }
  }
  const exact = entries.find((e) => String(e.raw.id) === wanted);
  if (exact) return exact;
  const suffix = entries.filter((e) => String(e.raw.id).endsWith(`/${wanted}`));
  return suffix.length === 1 ? suffix[0] : null;
}

function normalizeRunGrade(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const state = scalarText(raw.state || raw.grade_state || raw.outcome);
  if (!state) return null;
  return {
    state,
    tier: scalarText(raw.tier),
    detail: scalarText(raw.detail || raw.reason || raw.because),
    gradedAt: scalarText(raw.graded_at || raw.at),
  };
}

function gradeForAttempt(objective, grades, attempt) {
  if (!attempt) return null;
  const extra = (objective && objective.extra) || {};
  const byAttempt = extra.interrupted_grades;
  if (byAttempt && typeof byAttempt === 'object' && attempt.id && byAttempt[attempt.id]) {
    const g = normalizeRunGrade(byAttempt[attempt.id]);
    if (g) return g;
  }
  const last = extra.last_interrupted_grade;
  if (last && attempt.id && last.attempt_id === attempt.id) {
    const g = normalizeRunGrade(last);
    if (g) return g;
  }
  for (const ev of grades || []) {
    if (!ev || typeof ev !== 'object') continue;
    const linkedAttempt = scalarText(ev.attempt_id || ev.extra?.attempt_id || ev.extra?.attempt);
    const linkedRun = scalarText(ev.run || ev.extra?.run);
    const matches = (attempt.id && linkedAttempt === String(attempt.id))
      || (attempt.run && linkedRun === String(attempt.run));
    if (!matches) continue;
    const candidates = [ev.grade, ev.done_check_grade, ev.extra?.grade, ev];
    for (const c of candidates) {
      const g = normalizeRunGrade(c);
      if (g) return g;
    }
    if (typeof ev.body === 'string') {
      try {
        const g = normalizeRunGrade(JSON.parse(ev.body));
        if (g) return g;
      } catch { /* a prose grade body is evidence, not a verdict */ }
    }
  }
  return null;
}

// Evidence recorded for one attempt: events whose own recorded
// linkage fields (attempt_id / run, at top level or in extra —
// the same fields gradeForAttempt reads) name it, compared
// exactly. Prose mentions in the body never link an event to a
// run: a body naming another run (or a longer id sharing this
// run's id as a prefix) stays in objective history instead.
// Unlinked objective evidence is shown separately as objective
// history — never assigned to a run.
function evidenceLinkedToAttempt(ev, attempt) {
  if (!ev || !attempt) return false;
  const extra = ev.extra && typeof ev.extra === 'object' && !Array.isArray(ev.extra) ? ev.extra : {};
  const linkedAttempt = scalarText(ev.attempt_id || extra.attempt_id || extra.attempt);
  if (attempt.id && linkedAttempt === String(attempt.id)) return true;
  const linkedRun = scalarText(ev.run || extra.run);
  if (attempt.run && linkedRun === String(attempt.run)) return true;
  return false;
}

function attemptAccount(attempt, claims, result) {
  const fromClaim = (claims || []).find((c) => c && attempt.id && String(c.attempt_id) === String(attempt.id));
  const candidates = [
    attempt.extra?.session, attempt.extra?.account, attempt.extra?.session_override,
    attempt.session, attempt.account,
    fromClaim?.extra?.session, fromClaim?.extra?.account, fromClaim?.extra?.session_override,
    result?.extra?.session, result?.extra?.account, result?.extra?.session_override,
    result?.session, result?.account,
  ];
  for (const c of candidates) {
    const text = scalarText(c);
    if (text) return text;
  }
  return '';
}

function attemptDuration(attempt) {
  const start = Date.parse(attempt?.created_at || '');
  const end = Date.parse(attempt?.updated_at || '');
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return '';
  const seconds = Math.round((end - start) / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours}h ${rest}m` : `${hours}h`;
}

function recordedSkillRecord(attempt, result) {
  const sources = [attempt?.extra, result?.extra, result];
  for (const src of sources) {
    if (!src || typeof src !== 'object') continue;
    const name = scalarText(src.skill || src.skill_id || src.skillId);
    if (!name) continue;
    const version = scalarText(src.skill_version || src.skillVersion || src.version);
    return { name, version, label: version ? `${name}@${version}` : name };
  }
  return null;
}

function recordedSkill(attempt, result) {
  const rec = recordedSkillRecord(attempt, result);
  return rec ? rec.label : '';
}

function recordedSources(attempt, result, linkedEvidence) {
  const out = [];
  const add = (v) => {
    if (Array.isArray(v)) { v.forEach(add); return; }
    const text = scalarText(v);
    if (text && !out.includes(text)) out.push(text);
  };
  for (const ev of linkedEvidence || []) {
    add(ev.extra?.source); add(ev.extra?.sources);
    add(ev.source); add(ev.sources);
  }
  add(attempt?.extra?.source); add(attempt?.extra?.sources);
  add(result?.extra?.source); add(result?.extra?.sources);
  add(result?.sources);
  return out;
}

// The check verdict for the selected attempt. A recorded grade
// decides first; then the stored result; then the attempt state.
// A resolved attempt with no stored result and no grade is
// unavailable — never passed or failed by guesswork.
export function runDecisionFor({ attempt, grade, result, resultState }) {
  if (!attempt) return { state: 'none', label: 'No decision yet', detail: '' };
  if (grade) {
    if (grade.state === 'pass') return { state: 'passed', label: 'Passed', detail: grade.detail };
    if (['unmet', 'invalid', 'missing'].includes(grade.state)) {
      return { state: 'failed', label: 'Failed', detail: grade.detail };
    }
  }
  if (result && typeof result === 'object') {
    if (result.status === 'failed' || result.status === 'failure') {
      const because = (result.unverified || [])
        .map((u) => scalarText(u?.because)).filter(Boolean).join('; ');
      return { state: 'failed', label: 'Failed', detail: because || scalarText(result.detail) };
    }
    if (result.status === 'complete' || result.status === 'completed' || result.status === 'done') {
      const unverified = Array.isArray(result.unverified) ? result.unverified : [];
      if (unverified.length) {
        const because = unverified.map((u) => scalarText(u?.because)).filter(Boolean).join('; ');
        return { state: 'failed', label: 'Failed', detail: because || 'some checks did not pass' };
      }
      const passes = (result.verified || []).map((v) => scalarText(v?.passes_now)).filter(Boolean);
      return { state: 'passed', label: 'Passed', detail: passes.join('; ') || scalarText(result.detail) };
    }
    if (result.status === 'uncertain') {
      return { state: 'waiting', label: 'Uncertain', detail: scalarText(result.detail) };
    }
  }
  if (['failed', 'complete'].includes(attempt.state)) {
    if (resultState === 'missing' || resultState === 'unavailable') {
      return { state: 'unavailable', label: 'Unavailable', detail: '' };
    }
    return attempt.state === 'complete'
      ? { state: 'passed', label: 'Passed', detail: '' }
      : { state: 'failed', label: 'Failed', detail: '' };
  }
  return { state: 'waiting', label: 'Waiting', detail: '' };
}

function sourceChipHtml(id, href = null) {
  if (/^https?:\/\/\S+$/.test(id)) {
    return `<a href="${esc(id)}">${esc(id)}</a>`;
  }
  // A non-URL recorded source ID links to the record that carries
  // it (the evidence event anchored in the history below, or the
  // run record), never plain code with no way to open the record.
  return href
    ? `<a href="${esc(href)}" data-source-id="${esc(id)}"><code>${esc(id)}</code></a>`
    : `<code>${esc(id)}</code>`;
}

// Objective inspector shell (tack.run.v1): same Tack header/nav/
// rail as the goal page. ctx.mode is 'objective' (one scoped
// context read), 'unavailable' (explicit failure with retry, no
// other scope's data) or 'not-found'.
export function renderObjectivePage(ctx = {}) {
  const mode = ctx.mode || 'unavailable';
  const leader = String(ctx.leader || '');
  const scope = String(ctx.scope || leader || 'all');
  const grants = ctx.grants || [];
  const configured = grants.map((g) => String(g.leader || g));
  const optionLeaders = [];
  for (const name of [...configured, leader, scope !== 'all' ? scope : '']) {
    if (name && name !== 'all' && !optionLeaders.includes(name)) optionLeaders.push(name);
  }
  const options = (configured.length > 1
    ? [`<option value="all"${scope === 'all' ? ' selected' : ''}>All leaders</option>`]
    : [])
    .concat(optionLeaders.map((name) => `<option value="${esc(name)}"${scope === name ? ' selected' : ''}>${esc(name)}</option>`))
    .join('');
  const backHref = ctx.backHref || '/tack';
  const retryHref = ctx.retryHref || '/objective';
  const journalHref = leader
    ? `/journal?leader=${encodeURIComponent(leader)}${ctx.quest ? `&quest=${encodeURIComponent(goalSelectionKey(leader, ctx.quest.id))}` : ''}${ctx.goal ? `&goal=${encodeURIComponent(ctx.goal.id)}` : ''}`
    : '/journal';
  const leadersHref = `/leaders?leader=${encodeURIComponent(scope)}`;
  const reviewHref = `/review?leader=${encodeURIComponent(scope)}`;
  const routinesHref = `/routines?leader=${encodeURIComponent(scope)}`;
  const toolsHref = `/tools?leader=${encodeURIComponent(scope)}`;
  const knowledgeHref = `/knowledge?leader=${encodeURIComponent(scope)}`;

  let heading = 'Objective';
  let pageTitle = 'Objective';
  let body = '';
  let preHeading = '';
  let railExtra = '';
  let pageData = { contract: TACK_RUN_CONTRACT, mode, leader: leader || null, scope };

  if (mode === 'unavailable') {
    heading = 'Objective unavailable';
    pageTitle = 'Objective unavailable';
    body = `<section class="tack-scope-section" data-unavailable="true">`
      + `<p class="tack-unavailable" role="status">Unavailable — this objective could not be read${leader ? ` for ${esc(leader)}` : ''}: ${esc(ctx.error || 'unavailable')}. No data from another leader is shown here. <a href="${esc(retryHref)}">Retry — refresh</a></p>`
      + `<p><a href="${esc(backHref)}">← Back to the Board</a></p></section>`;
  } else if (mode === 'not-found') {
    heading = 'Objective not found';
    pageTitle = 'Objective not found';
    body = `<section class="tack-scope-section" data-not-found="true">`
      + `<p class="tack-notice" role="status">Objective ${esc(ctx.objectiveId || '')} was not found${leader ? ` for ${esc(leader)}` : ''} on this board. <a href="${esc(retryHref)}">Retry — refresh</a> or <a href="${esc(backHref)}">return to the Board</a>.</p></section>`;
  } else {
    const objective = ctx.objective || {};
    const goal = ctx.goal || null;
    const quest = ctx.quest || null;
    const objectiveId = String(objective.id || ctx.objectiveId || '');
    pageTitle = String(objective.title || objective.label || objectiveId);
    heading = pageTitle;
    const attempts = sortAttempts(ctx.attempts || []);
    const selected = ctx.selectedAttempt || null;
    const resultRec = ctx.resultRec || null;
    const result = resultRec && resultRec.result && typeof resultRec.result === 'object'
      ? resultRec.result : null;
    const linkedEvidence = (ctx.evidence || []).filter((ev) => evidenceLinkedToAttempt(ev, selected));
    const allEvidence = ctx.evidence || [];
    // Recorded-ID navigation: every evidence record carries a
    // stable anchor (id="evidence-<recorded id>") in the history
    // below, and a cited source links to the first record that
    // recorded it. Sources no evidence record carries fall back
    // to the run record that recorded them on this run.
    const slugRecordId = (v) => String(v ?? '').replace(/[^A-Za-z0-9_-]+/g, '-');
    const evidenceBySource = new Map();
    for (const ev of allEvidence) {
      if (!ev || !ev.id) continue;
      for (const s of recordedSources(null, null, [ev])) {
        if (!evidenceBySource.has(s)) evidenceBySource.set(s, ev);
      }
    }
    const sourceChipFor = (id) => {
      if (/^https?:\/\/\S+$/.test(id)) return sourceChipHtml(id);
      const ev = evidenceBySource.get(id);
      return sourceChipHtml(id, ev ? `#evidence-${slugRecordId(ev.id)}` : '#run-record');
    };
    const grade = gradeForAttempt(objective, ctx.grades || [], selected);
    const decision = runDecisionFor({
      attempt: selected, grade, result, resultState: ctx.resultState || 'none',
    });
    pageData = {
      contract: TACK_RUN_CONTRACT, mode, leader, scope,
      objective: goalSelectionKey(leader, objectiveId),
      run: selected ? attemptTabId(selected) : null,
      attempts: attempts.map((a) => ({ id: a.id, run: a.run || null, state: a.state || null })),
    };
    const runHrefFor = (attempt) => {
      const p = new URLSearchParams();
      p.set('leader', String(scope));
      p.set('objective', goalSelectionKey(leader, objectiveId));
      const tab = attemptTabId(attempt);
      if (tab) p.set('run', tab);
      return `/objective?${p.toString()}`;
    };
    const goalHref = goal
      ? (() => {
          const p = new URLSearchParams();
          p.set('leader', String(scope));
          p.set('goal', goalSelectionKey(leader, goal.id));
          if (quest) p.set('quest', goalSelectionKey(leader, quest.id));
          return `/goal?${p.toString()}`;
        })()
      : null;
    const crumbTrail = [`<a href="${esc(backHref)}">Board</a>`];
    if (goal) crumbTrail.push(`<a href="${esc(goalHref)}">${esc(goal.title || goal.id)}</a>`);
    if (quest) crumbTrail.push(`<a href="${esc(goalHref)}">${esc(quest.title || quest.id)}</a>`);
    if (!goal && !quest) crumbTrail.push('<span>Misc</span>');
    crumbTrail.push(`<span aria-current="page">${esc(objectiveId)}</span>`);
    preHeading = `<nav class="tack-goal-crumbs" aria-label="Breadcrumb">${crumbTrail.join('<span aria-hidden="true">›</span>')}</nav>`;

    // Status badge through the board/journal status rules — the
    // same predicates the Board applies (board-journal.mjs over
    // status-invariants.mjs), never the stored ask alone: a
    // superseded or unverifiable ask is suppressed here exactly as
    // on the Board, and a planned objective reads Planned instead
    // of a hardcoded Open. The snapshot entry (rawBoard) carries
    // the server-computed review codes; when it is absent the
    // shared predicate runs over this read's own snapshot
    // (objective, events, attempts, claims, selected result). A
    // snapshot diagnostic naming this objective's events unreadable
    // fails the ask closed, mirroring journalModel.
    const rawBoard = ctx.rawBoard || null;
    let statusBadge;
    if (objective.status === 'canceled') {
      statusBadge = '<span class="tack-badge" data-state="canceled">Canceled</span>';
    } else {
      const statusRecord = { ...(objective || {}) };
      for (const [k, v] of Object.entries(rawBoard || {})) {
        if (v !== undefined) statusRecord[k] = v;
      }
      const unreadableIds = new Set(
        (ctx.snapshotDiagnostics || [])
          .filter((d) => d && d.code === 'objective_events_unreadable')
          .map((d) => String(d.objective_id || d.id || '')),
      );
      if (unreadableIds.has(String(statusRecord.id || objectiveId))
        && statusRecord.ask_unverifiable !== true) {
        statusRecord.ask_unverifiable = true;
      }
      const statusSnap = normalizeStatusSnapshot({
        objectives: [statusRecord],
        objectiveEvents: [...(ctx.evidence || []), ...(ctx.answers || [])],
        attempts: ctx.attempts || [],
        claims: ctx.claims || [],
        results: resultRec ? [resultRec] : [],
      });
      const ownerAsk = isOwnerRequest(statusRecord, statusSnap)
        ? scalarText(statusRecord.ask || objective.ask)
        : '';
      const shim = {
        id: objectiveId, label: pageTitle,
        done: statusRecord.status === 'done' || objective.status === 'done',
        ask: ownerAsk || null,
        live: journalIsLive(statusRecord)
          || Boolean(rawBoard && BOARD_RUNNING_SIGNALS.has(String(rawBoard.signal_state || '').toLowerCase())),
        planned: journalIsPlanned(statusRecord),
      };
      const cls = classifyBoardTask(shim, statusRecord);
      statusBadge = `<span class="tack-badge" data-state="${esc(cls.state)}">${BOARD_STATE_LABELS[cls.state] || 'Open'}</span>`;
    }
    const statusLine = `<p class="tack-objective-statusline">Status ${statusBadge} `
      + `Decision <span class="tack-decision" data-decision="${esc(decision.state)}">${esc(decision.label)}</span>`
      + (decision.detail ? ` <span class="tack-decision-detail">${esc(decision.detail)}</span>` : '')
      + '</p>';
    const runNotice = ctx.runNotice
      ? `<p class="tack-notice" role="status">${esc(ctx.runNotice)}</p>` : '';
    const partialNotice = ctx.snapshotMode
      ? '<p class="tack-notice" role="status">Partial data: run history is not carried by this snapshot, so attempts, results and evidence for this objective are unavailable here. Open the board against the quest service to inspect checked runs.</p>'
      : '';

    // Run tabs: one deep link per attempt, the selected one current.
    let tabsHtml;
    if (attempts.length) {
      tabsHtml = '<nav class="tack-run-tabs" aria-label="Runs">'
        + attempts.map((a) => {
          const current = selected && String(a.id) === String(selected.id);
          return `<a class="tack-run-tab" data-run-tab="${esc(attemptTabId(a))}" data-run-state="${esc(a.state || '')}" href="${esc(runHrefFor(a))}"${current ? ' aria-current="true"' : ''}>Run ${esc(attemptTabId(a))} <span>${esc(RUN_ATTEMPT_STATE_LABELS[a.state] || a.state || '')}</span></a>`;
        }).join('')
        + '</nav>';
    } else {
      tabsHtml = `<p class="tack-empty" data-no-runs="true">${objective.waiting_on === 'run'
        ? 'Waiting for a run — no runs recorded yet for this objective.'
        : 'No runs recorded yet for this objective.'}</p>`;
    }

    // Brief card (mock shape): the objective's recorded placement
    // and check, as key/value rows — Goal, Quest (with its
    // done-when), Objective, Skill, Routine, Check by.
    const briefSkill = scalarText(objective.skill || objective.extra?.skill)
      || recordedSkill(selected, result);
    const briefRows = [
      ['Goal', goal ? String(goal.title || goal.id) : 'Misc'],
      ['Quest', quest
        ? `${quest.title || quest.id}${scalarText(quest.done_when) ? ` · done when ${quest.done_when}` : ''}`
        : '—'],
      ['Objective', pageTitle],
      ['Skill', briefSkill || 'Not recorded'],
      ...(scalarText(objective.routine_id) ? [['Routine', String(objective.routine_id)]] : []),
      ['Check by', scalarText((rawBoard || objective).check_by) || 'No check set'],
    ];
    const briefHtml = '<h2>Brief</h2>'
      + (scalarText(objective.detail) ? `<p>${esc(objective.detail)}</p>` : '')
      + `<dl class="tack-kv-rows">${briefRows.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join('')}</dl>`
      + (objective.done_check ? `<p><strong>Done check:</strong> ${esc(objective.done_check)}</p>` : '');

    let resultHtml = '';
    let checkHtml = '';
    let evidenceHtml = '';
    if (selected) {
      if (ctx.resultState === 'ok' && result) {
        resultHtml = '<h3>Result</h3>'
          + `<p><strong>${esc(result.summary || 'Result recorded')}</strong></p>`
          + (scalarText(result.detail) ? `<p>${esc(result.detail)}</p>` : '')
          + `<p>Result status: ${esc(result.status || 'unknown')}`
          + (scalarText(resultRec.received_at) ? ` · received ${esc(resultRec.received_at)}` : '')
          + '</p>';
      } else if (ctx.resultState === 'missing' || ctx.resultState === 'unavailable') {
        resultHtml = '<h3>Result</h3>'
          + `<p class="tack-unavailable" role="status">Result unavailable — ${ctx.resultState === 'missing'
            ? `no stored result for run ${esc(selected.run || selected.id)}`
            : `the stored result for run ${esc(selected.run || selected.id)} could not be read${ctx.resultError ? `: ${esc(ctx.resultError)}` : ''}`}. `
          + `<a href="${esc(retryHref)}">Retry — refresh</a></p>`;
      } else {
        resultHtml = '<h2>Result</h2><p>Waiting — no result recorded yet.</p>';
      }

      const verified = result && Array.isArray(result.verified) ? result.verified : [];
      const unverified = result && Array.isArray(result.unverified) ? result.unverified : [];
      checkHtml = '<h2>Check</h2>'
        + `<p><span class="tack-decision" data-decision="${esc(decision.state)}">${esc(decision.label)}</span>`
        + (grade && grade.detail ? ` <span class="tack-decision-detail">${esc(grade.detail)}</span>` : '')
        + (grade && grade.tier ? ` <span class="tack-decision-detail">(${esc(grade.tier)})</span>` : '')
        + '</p>'
        + (verified.length
          ? `<ul>${verified.map((v) => `<li>Passed: ${esc(v.claim || '')}${scalarText(v.passes_now) ? ` — ${esc(v.passes_now)}` : ''}</li>`).join('')}</ul>` : '')
        + (unverified.length
          ? `<ul>${unverified.map((u) => `<li>Not passed: ${esc(u.claim || '')}${scalarText(u.because) ? ` — ${esc(u.because)}` : ''}</li>`).join('')}</ul>` : '')
        + (!verified.length && !unverified.length && !grade
          ? `<p>${decision.state === 'waiting' ? 'No check recorded yet for this run.'
            : decision.state === 'unavailable' ? 'No check can be shown without the stored result.'
            : 'No check detail recorded for this run.'}</p>` : '');

      const resultEvidence = result && Array.isArray(result.evidence)
        ? result.evidence.filter((e) => typeof e === 'string' && e.trim()) : [];
      const resultArtifacts = result && Array.isArray(result.artifacts)
        ? result.artifacts.filter((e) => typeof e === 'string' && e.trim()) : [];
      const evidenceItems = [
        ...linkedEvidence.map((ev) => `<li${ev.id ? ` data-evidence-id="${esc(ev.id)}"` : ''}>${esc(ev.body || '')}${scalarText(ev.at) ? ` <small>${esc(ev.at)}</small>` : ''}</li>`),
        ...resultEvidence.map((e) => `<li>${esc(e)}</li>`),
        ...resultArtifacts.map((a) => `<li>${sourceChipFor(a)}</li>`),
      ];
      evidenceHtml = '<h3>Evidence</h3>'
        + (evidenceItems.length
          ? `<ul class="tack-objective-evidence">${evidenceItems.join('')}</ul>`
          : '<p>No evidence recorded for this run.</p>');
    }

    // Mock hierarchy: Check and Brief cards side by side, then the
    // Runs card (tabs, run record, result, timeline). The Check
    // card always renders — with no selected run it says so.
    const checkCardHtml = checkHtml
      || ('<h2>Check</h2>'
        + `<p><span class="tack-decision" data-decision="${esc(decision.state)}">${esc(decision.label)}</span></p>`
        + (objective.done_check ? `<p><strong>${esc(objective.done_check)}</strong></p>` : '')
        + '<p>No check recorded yet for this objective.</p>');
    const ogridHtml = `<div class="tack-objective-ogrid"><section class="tack-card">${checkCardHtml}</section>`
      + `<section class="tack-card">${briefHtml}</section></div>`;

    // Objective evidence history: every recorded evidence event,
    // labelled with the run it was recorded for when it names one.
    // Each item is anchored by its recorded ID so cited sources
    // recorded on it can link straight to this record.
    const evidenceSection = allEvidence.length
      ? `<section class="tack-card" data-route-slot="objective-evidence"><h2>Objective evidence</h2><ul class="tack-objective-evidence">`
        + allEvidence.map((ev) => {
          const runId = scalarText(ev.extra?.run || ev.run);
          const attemptId = scalarText(ev.extra?.attempt_id || ev.extra?.attempt || ev.attempt_id);
          const label = runId || attemptId;
          const attrs = ev.id ? ` id="evidence-${slugRecordId(ev.id)}" data-evidence-id="${esc(ev.id)}"` : '';
          return `<li${attrs}>${esc(ev.body || '')}${scalarText(ev.at) ? ` <small>${esc(ev.at)}</small>` : ''}${label ? ` <small>for ${esc(label)}</small>` : ''}</li>`;
        }).join('')
        + '</ul></section>'
      : '';

    // Timeline: recorded instants only — attempt create/update,
    // this run's evidence, its grade and its stored result.
    let timelineSection = '';
    if (selected) {
      const items = [];
      const push = (at, label) => { if (scalarText(at)) items.push({ at: String(at), label }); };
      push(selected.created_at, 'Attempt created');
      if (scalarText(selected.updated_at) && scalarText(selected.updated_at) !== scalarText(selected.created_at)) {
        push(selected.updated_at, `Attempt ${RUN_ATTEMPT_STATE_LABELS[selected.state] || selected.state || 'updated'}`);
      }
      for (const ev of linkedEvidence) push(ev.at, 'Evidence recorded');
      if (grade && grade.gradedAt) push(grade.gradedAt, 'Check graded');
      if (resultRec) push(resultRec.received_at, 'Result received');
      items.sort((a, b) => (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0));
      const seen = new Set();
      const unique = items.filter((i) => {
        const k = `${i.at}|${i.label}`;
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      });
      timelineSection = `<div data-route-slot="objective-timeline"><h3>Timeline</h3>`
        + (unique.length
          ? `<ol class="tack-objective-timeline">${unique.map((i) => `<li><time datetime="${esc(i.at)}">${esc(i.at)}</time> ${esc(i.label)}</li>`).join('')}</ol>`
          : '<p>No timeline events recorded for this run.</p>')
        + '</div>';
    }

    // Execution details for the selected attempt.
    let executionSection = '';
    if (selected) {
      const account = attemptAccount(selected, ctx.claims || [], result);
      const duration = attemptDuration(selected);
      const resolvedAttempt = ['failed', 'complete'].includes(selected.state);
      const skillRec = recordedSkillRecord(selected, result);
      const sources = recordedSources(selected, result, linkedEvidence);
      const worker = scalarText(selected.extra?.runtime || result?.client || selected.client);
      const rows = [
        ['Run', scalarText(selected.run) || 'Not recorded'],
        ['Attempt', String(selected.id || '')],
        ['Kind', scalarText(selected.kind) || 'Not recorded'],
        ['State', RUN_ATTEMPT_STATE_LABELS[selected.state] || scalarText(selected.state) || 'Not recorded'],
        ...(worker ? [['Worker', worker]] : []),
        ['AI account', account || 'Not recorded'],
        ['Duration', duration || (resolvedAttempt ? 'Not recorded' : 'Not finished yet')],
        ['Started', scalarText(selected.created_at) || 'Not recorded'],
        ['Finished', resolvedAttempt ? (scalarText(selected.updated_at) || 'Not recorded') : 'Not finished yet'],
        ['Leader', leader || 'Not recorded'],
      ];
      executionSection = `<div id="run-record" data-run-record="${esc(attemptTabId(selected))}" data-route-slot="objective-execution"><h3>Run record · run ${esc(attemptTabId(selected))}</h3>`
        + `<dl class="tack-kv-rows">${rows.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join('')}</dl>`
        + (skillRec ? `<p>Skill: <a class="tack-skill-link" href="#run-record" data-skill="${esc(skillRec.name)}"${skillRec.version ? ` data-skill-version="${esc(skillRec.version)}"` : ''}><code>${esc(skillRec.label)}</code></a></p>` : '')
        + (sources.length ? `<p>Cited sources: ${sources.map(sourceChipFor).join(' · ')}</p>` : '')
        + `<p><a class="tack-knowledge-pack-link" href="/knowledge?leader=${esc(encodeURIComponent(scope))}&run=${esc(encodeURIComponent(attemptTabId(selected)))}">What this run cited — Knowledge pack →</a></p>`
        + '</div>';
    }

    // Runs card (mock shape): tabs, then the run grid — record,
    // result and evidence on the left, timeline on the right.
    const runSection = `<section class="tack-card tack-objective-run" data-route-slot="objective-run" data-leader="${esc(leader)}" data-objective="${esc(objectiveId)}"${selected ? ` data-run="${esc(attemptTabId(selected))}" data-decision="${esc(decision.state)}"` : ''}>`
      + `<h2>Runs <span class="tack-count-badge">${attempts.length}</span></h2>`
      + tabsHtml
      + (selected
        ? `<div class="tack-rungrid"><div>${executionSection}${resultHtml}${evidenceHtml}</div><div>${timelineSection}</div></div>`
        : '')
      + '</section>';

    body = partialNotice + runNotice + statusLine + ogridHtml + runSection + evidenceSection;
    railExtra = `<section class="tack-card" data-route-slot="objective-summary"><h2>Objective</h2>`
      + `<p><span class="tack-leader-chip" data-leader-chip="${esc(leader)}">${esc(leader)}</span></p>`
      + (selected ? `<p>Run ${esc(attemptTabId(selected))}</p>` : '<p>No runs recorded yet</p>')
      + `<p><a href="${esc(backHref)}">← Board</a>${goal ? ` · <a href="${esc(goalHref)}">Goal</a>` : ''} · <a href="${esc(journalHref)}">Journal</a></p></section>`
      + `<section class="tack-card" data-route-slot="leader"><h2>Leader</h2><p>${esc(leader)}</p><p>Revision ${esc(ctx.revision ?? 'unknown')}</p></section>`;
  }

  const revisions = ctx.revision !== undefined && ctx.revision !== null ? String(ctx.revision) : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="tack-contract" content="${TACK_CONTRACT}">
<meta name="tack-run" content="${TACK_RUN_CONTRACT}">
<title>${esc(pageTitle)} · Tack</title>
<link rel="icon" href="/assets/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/assets/tack.css">
</head><body class="tack-shell" data-tack-contract="${TACK_CONTRACT}" data-tack-run="${TACK_RUN_CONTRACT}" data-scope="${esc(scope)}" data-revision="${esc(revisions)}">
<header class="tack-header">
<button class="tack-menu" id="tack-menu" aria-expanded="false" aria-controls="tack-nav" aria-label="Menu">Menu</button>
<p class="tack-brand">Tack</p><span class="tack-head-title"><span class="tack-title">${esc(pageTitle)}</span><span class="tack-board-summary">${esc(leader)}</span></span>
<label class="tack-leader">Leader <select id="tack-leader" aria-label="Leader">${options}</select></label>
</header>
<div class="tack-layout">
<nav class="tack-nav" id="tack-nav" aria-label="Tack" data-route-slot="nav">
<a class="tack-scope-link" href="${esc(backHref)}">Board</a>
<a class="tack-scope-link" href="${esc(leadersHref)}">Leaders</a>
<a class="tack-scope-link" href="${esc(reviewHref)}">Review</a>
<a class="tack-scope-link" href="${esc(routinesHref)}">Routines</a>
<a class="tack-scope-link" href="${esc(toolsHref)}">Tools</a>
<a class="tack-scope-link" href="${esc(knowledgeHref)}">Knowledge</a>
<a class="tack-scope-link" href="${esc(journalHref)}">Journal</a>
</nav>
<main class="tack-main" data-route="objective">
${preHeading}<h1>${esc(heading)}</h1>
${body}
</main>
<aside class="tack-rail" aria-label="Contextual">
${railExtra || `<section class="tack-card" data-route-slot="leader"><h2>Leader</h2><p>${esc(leader || 'none')}</p></section>`}
</aside>
</div>
<script id="data" type="application/json">${scriptJson(pageData)}</script>
<script src="/assets/tack.js"></script>
</body></html>
`;
}

// Tools & connections surface (tack.tools.v1): per-leader tool
// login/connection and send-or-spend policy beside subscription
// readiness, then local agent / Orca / box health. Reads already
// happened server-side per grant from the scoped board snapshot;
// only sanitized tool fields reach the page (see
// sanitizeToolSignal). Held, disconnected, unavailable and reset
// are distinct states; a held tool offers no action that could
// spend, a disconnected one offers Reconnect, a connected or
// reset (spendable again) one Disconnect. Secondary choices
// (the connect panel) stay closed
// until invoked, and scope/filter context rides every link so
// returning to the same project loses nothing.
export function renderToolsPage(entries, { grants = [], scope = 'all', params = null, scoped = false, nowMs = Date.now() } = {}) {
  const configured = grants.map((g) => String(g.leader || g));
  const baseParams = new URLSearchParams();
  if (params instanceof URLSearchParams) {
    for (const [k, v] of params) baseParams.append(k, v);
  } else if (typeof params === 'string') {
    for (const [k, v] of new URLSearchParams(params.replace(/^\?/, ''))) baseParams.append(k, v);
  } else if (params && typeof params === 'object') {
    for (const [k, v] of Object.entries(params)) {
      if (v === null || v === undefined) continue;
      if (Array.isArray(v)) for (const item of v) baseParams.append(k, String(item));
      else baseParams.append(k, String(v));
    }
  }
  baseParams.delete('leader');
  baseParams.delete('scope');
  const hrefFor = (leader, path = '/tools') => {
    const p = new URLSearchParams();
    p.set('leader', String(leader));
    for (const [k, v] of baseParams) p.append(k, v);
    return `${path}?${p.toString()}`;
  };
  const optionLeaders = [];
  for (const name of [...configured, ...entries.map((e) => e.leader)]) {
    if (name && !optionLeaders.includes(name)) optionLeaders.push(name);
  }
  const options = (configured.length > 1
    ? [`<option value="all"${scope === 'all' ? ' selected' : ''}>All leaders</option>`]
    : [])
    .concat(optionLeaders.map((name) => `<option value="${esc(name)}"${scope === name ? ' selected' : ''}>${esc(name)}</option>`))
    .join('');
  const policyText = {
    connected: 'May send and spend within plan',
    held: 'May not send or spend until reset',
    disconnected: 'May not send or spend',
    unavailable: 'Unknown — do not send or spend yet',
    reset: 'May send and spend — plan reset',
  };
  const connectionText = {
    connected: 'Logged in on this machine',
    held: 'Logged in — plan exhausted',
    disconnected: 'Not connected',
    unavailable: 'Status unknown',
    reset: 'Logged in — window reset',
  };
  const counts = { connected: 0, held: 0, disconnected: 0, unavailable: 0, reset: 0 };
  for (const entry of entries) {
    if (!entry.available) continue;
    for (const tool of entry.tools || []) counts[tool.state] = (counts[tool.state] || 0) + 1;
  }
  const toolRow = (leader, tool) => {
    const usage = tool.used !== null && tool.limit !== null
      ? `<br>${esc(tool.used)} of ${esc(tool.limit)} used` : '';
    const reset = tool.resetAtRaw
      ? `<br>${tool.state === 'reset' ? 'Reset' : 'Resets'} ${esc(tool.resetAtRaw)}` : '';
    const plan = tool.plan ? `${esc(tool.plan)}${usage}${reset}` : `Unknown${usage}${reset}`;
    const action = tool.state === 'connected' || tool.state === 'reset'
      ? `<button type="button" class="tack-tool-action" data-tool-action="disconnect" data-tool-id="${esc(tool.id)}" data-leader="${esc(leader)}">Disconnect</button>`
      : tool.state === 'disconnected'
        ? `<button type="button" class="tack-tool-action" data-tool-action="reconnect" data-tool-id="${esc(tool.id)}" data-leader="${esc(leader)}">Reconnect</button>`
        : '<span aria-hidden="true">—</span>';
    return `<tr data-tool-id="${esc(tool.id)}" data-tool-state="${esc(tool.state)}" data-leader="${esc(leader)}">`
      + `<td data-label="Tool"><strong>${esc(tool.label)}</strong><br><span class="tack-routine-id">${esc(tool.id)}</span></td>`
      + `<td data-label="Connection">${esc(connectionText[tool.state] || tool.state)}</td>`
      + `<td data-label="Send / spend">${esc(policyText[tool.state] || tool.state)}</td>`
      + `<td data-label="Plan">${plan}</td>`
      + `<td data-label="Status"><span class="tack-badge" data-state="${esc(tool.state)}">${esc(TOOL_STATE_LABELS[tool.state] || tool.state)}</span> ${action} <span class="tack-tool-action-status" role="status"></span></td></tr>`;
  };
  const healthRow = (tool) => (
    `<tr data-health-id="${esc(tool.id)}" data-tool-state="${esc(tool.state)}">`
    + `<td data-label="Tool"><strong>${esc(tool.label)}</strong></td>`
    + `<td data-label="Status"><span class="tack-badge" data-state="${esc(tool.state)}">${esc(TOOL_STATE_LABELS[tool.state] || tool.state)}</span></td>`
    + `<td data-label="Observed at">${esc(tool.observedAt || 'unknown')}</td></tr>`
  );
  const unavailable = entries.filter((e) => !e.available);
  const notice = unavailable.length
    ? `<p class="tack-notice" role="status">Partial data: ${unavailable.length} of ${entries.length} leader${entries.length === 1 ? '' : 's'} unavailable — unavailable sections are shown explicitly below with no tools from another scope. Reload to retry.</p>`
    : '';
  const sections = entries.map((entry) => {
    const leader = entry.leader;
    if (!entry.available) {
      return `<section class="tack-scope-section" data-leader="${esc(leader)}" data-unavailable="true">`
        + `<h2>${esc(leader)}</h2>`
        + `<p class="tack-unavailable" role="status">Unavailable — this leader's tools could not be read: ${esc(entry.error || 'unavailable')}. No tools from another leader are shown here. <a class="tack-scope-link" href="${esc(hrefFor(scope, '/tools'))}">Retry — refresh</a></p>`
        + `</section>`;
    }
    const toolRows = (entry.tools || []).map((tool) => toolRow(leader, tool)).join('')
      || '<tr><td data-label="Tool">No subscriptions reported on this machine yet.</td><td data-label="Connection"></td><td data-label="Send / spend"></td><td data-label="Plan">Unknown</td><td data-label="Status"></td></tr>';
    const healthRows = (entry.health || []).map(healthRow).join('')
      || '<tr><td data-label="Tool">No local health reported yet.</td><td data-label="Status"></td><td data-label="Observed at">unknown</td></tr>';
    return `<section class="tack-scope-section tack-tools" data-leader="${esc(leader)}" data-available="true"><h2>${esc(leader)}</h2>`
      + `<h3>AI subscriptions</h3>`
      + `<table class="tack-table tack-tools-table"><caption>${esc(leader)} tool connections and subscription readiness</caption><thead><tr>`
      + '<th scope="col">Tool</th><th scope="col">Connection</th><th scope="col">Send / spend</th><th scope="col">Plan</th><th scope="col">Status</th>'
      + `</tr></thead><tbody>${toolRows}</tbody></table>`
      + `<h3>Local agent, Orca and box health</h3>`
      + `<table class="tack-table tack-tools-table"><caption>${esc(leader)} local health</caption><thead><tr>`
      + '<th scope="col">Tool</th><th scope="col">Status</th><th scope="col">Observed at</th>'
      + `</tr></thead><tbody>${healthRows}</tbody></table></section>`;
  }).join('');
  const leaderList = entries.map((e) => (
    e.available ? `<li>${esc(e.leader)} — available (${(e.tools || []).length} tools)</li>` : `<li>${esc(e.leader)} — unavailable</li>`
  )).join('');
  const pageData = {
    contract: TACK_TOOLS_CONTRACT,
    scope,
    leaders: entries.map((e) => ({
      leader: e.leader, available: Boolean(e.available), error: e.error || null,
      tools: e.available ? (e.tools || []) : [],
      health: e.available ? (e.health || []) : [],
    })),
  };
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="tack-contract" content="${TACK_CONTRACT}">
<meta name="tack-tools" content="${TACK_TOOLS_CONTRACT}">
${scoped ? `<meta name="tack-scope" content="${TACK_SCOPE_CONTRACT}">\n` : ''}<title>Tools &amp; connections · Tack</title>
<link rel="icon" href="/assets/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/assets/tack.css">
</head><body class="tack-shell" data-tack-contract="${TACK_CONTRACT}" data-tack-tools="${TACK_TOOLS_CONTRACT}" data-scope="${esc(scope)}">
<header class="tack-header">
<button class="tack-menu" id="tack-menu" aria-expanded="false" aria-controls="tack-nav" aria-label="Menu">Menu</button>
<p class="tack-brand">Tack</p><span class="tack-title">Tools &amp; connections</span>
<label class="tack-leader">Leader <select id="tack-leader" aria-label="Leader">${options}</select></label>
</header>
<div class="tack-layout">
<nav class="tack-nav" id="tack-nav" aria-label="Tack" data-route-slot="nav">
<a class="tack-scope-link" href="${esc(hrefFor(scope, '/tack'))}">Board</a>
<a class="tack-scope-link" href="${esc(hrefFor(scope, '/leaders'))}">Leaders</a>
<a class="tack-scope-link" href="${esc(hrefFor(scope, '/review'))}">Review</a>
<a class="tack-scope-link" href="${esc(hrefFor(scope, '/routines'))}">Routines</a>
<a class="tack-scope-link" href="${esc(hrefFor(scope, '/tools'))}" aria-current="page">Tools</a>
<a class="tack-scope-link" href="${esc(hrefFor(scope, '/knowledge'))}">Knowledge</a>
<a class="tack-scope-link" href="${esc(hrefFor(scope, '/journal'))}">Journal</a>
</nav>
<main class="tack-main" data-route="tools">
<h1>Tools &amp; connections</h1>
${notice}
<p class="tack-tools-intro">Users bring their own subscriptions: login lives inside each tool on this machine, and this board only reads readiness — it never asks for, stores, or shows a tool password or token.</p>
<details class="tack-card tack-details" id="tack-tools-connect"><summary>Connect a tool</summary>
<p>New tools connect through the existing Deck flow on this machine: pair the tool there, log in inside the tool itself, then return here — its readiness appears in the table. Reconnecting a disconnected tool below writes that pairing state through your leader's grant; no credential passes through this page.</p>
</details>
${sections}
</main>
<aside class="tack-rail" aria-label="Contextual">
<section class="tack-card" data-route-slot="tools-summary"><h2>Readiness</h2>
<p>Connected ${counts.connected} · Held ${counts.held} · Disconnected ${counts.disconnected} · Unavailable ${counts.unavailable} · Reset ${counts.reset}</p>
<p>A held tool's actions stay held until its plan resets. Disconnecting a tool also holds its actions at the service; reconnecting clears that hold.</p></section>
<section class="tack-card" data-route-slot="leader"><h2>Leader</h2><ul>${leaderList}</ul></section>
</aside>
</div>
<script id="data" type="application/json">${scriptJson(pageData)}</script>
<script src="/assets/tack.js"></script>
</body></html>
`;
}

// ---- tack.knowledge.v1: Knowledge sources and run citations ----
// The loader (loadKnowledgeScoped) has already read every record
// with its own leader's grant token and filtered out anything
// naming another leader; rendering only ever shows what those
// scoped reads recorded. Uploaded local sources are the
// name/size registrations an objective's extra carries
// (knowledge_uploads) — deduplicated by name per objective, so a
// replayed ingest cannot list (or count) a source twice.
export function sanitizeKnowledgeUploads(extra) {
  const list = extra && typeof extra === 'object' ? extra.knowledge_uploads : null;
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const name = scalarText(item && typeof item === 'object' ? item.name : item);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const size = item && typeof item === 'object'
      && typeof item.size === 'number' && Number.isFinite(item.size) && item.size >= 0
      ? Math.trunc(item.size) : 0;
    out.push({
      name, size,
      at: item && typeof item === 'object' ? scalarText(item.at) : '',
    });
    if (out.length >= KNOWLEDGE_UPLOADS_MAX) break;
  }
  return out;
}

// What kind of recorded source this id is, from the id alone —
// the label never invents a container the record does not name.
function knowledgeCitedKind(id) {
  if (/^https?:\/\/\S+$/.test(id)) return 'Link';
  if (/^[\w./-]+$/.test(id) && /\.[A-Za-z0-9]{1,8}$/.test(id)) return 'File';
  return 'Recorded source';
}

// Items most cited over one leader's runs: distinct citing runs
// per source id (a run citing the same source twice counts once,
// and an uploaded-but-never-cited file counts zero), latest citing
// run last. Sorted by count desc, then id — the page's order.
function knowledgeItemsForRuns(runs) {
  const byId = new Map();
  for (const run of runs || []) {
    for (const id of run.sources || []) {
      let item = byId.get(id);
      if (!item) {
        item = { id, runKeys: new Set(), lastRun: null, lastAt: '' };
        byId.set(id, item);
      }
      item.runKeys.add(run.key);
      if (!item.lastRun || String(run.at || '') >= String(item.lastAt || '')) {
        item.lastRun = run;
        item.lastAt = run.at || '';
      }
    }
  }
  return [...byId.values()]
    .map((i) => ({ id: i.id, cited: i.runKeys.size, lastRun: i.lastRun }))
    .sort((a, b) => (b.cited - a.cited) || String(a.id).localeCompare(String(b.id)));
}

// Every snapshot objective with its placement, for the upload
// form's local source selection and the pack's Target row.
function snapshotKnowledgeObjectives(snapshot) {
  const out = [];
  const seen = new Set();
  for (const goal of (snapshot && snapshot.goals) || []) {
    if (!goal) continue;
    const questById = new Map((goal.quests || []).filter(Boolean).map((q) => [String(q.id), q]));
    for (const raw of goal.objectives || []) {
      if (!raw || !raw.id || seen.has(String(raw.id))) continue;
      seen.add(String(raw.id));
      const quest = questById.get(String(raw.quest));
      out.push({
        id: String(raw.id),
        title: scalarText(raw.title || raw.label) || String(raw.id),
        goalTitle: goal.unlinked ? '' : (scalarText(goal.title) || String(goal.id || '')),
        questTitle: quest ? (scalarText(quest.title || quest.id) || String(quest.id)) : '',
        raw,
      });
    }
  }
  return out;
}

export function renderKnowledgePage(entries, {
  grants = [], scope = 'all', params = null, scoped = false,
  runParam = '', snapshotMode = false,
} = {}) {
  const configured = grants.map((g) => String(g.leader || g));
  const baseParams = new URLSearchParams();
  if (params instanceof URLSearchParams) {
    for (const [k, v] of params) baseParams.append(k, v);
  } else if (typeof params === 'string') {
    for (const [k, v] of new URLSearchParams(params.replace(/^\?/, ''))) baseParams.append(k, v);
  } else if (params && typeof params === 'object') {
    for (const [k, v] of Object.entries(params)) {
      if (v === null || v === undefined) continue;
      if (Array.isArray(v)) for (const item of v) baseParams.append(k, String(item));
      else baseParams.append(k, String(v));
    }
  }
  baseParams.delete('leader');
  baseParams.delete('scope');
  baseParams.delete('run');
  const hrefFor = (leader, path = '/knowledge', extraParams = null) => {
    const p = new URLSearchParams();
    p.set('leader', String(leader));
    for (const [k, v] of baseParams) p.append(k, v);
    if (extraParams) {
      for (const [k, v] of extraParams) p.set(k, v);
    }
    return `${path}?${p.toString()}`;
  };
  const optionLeaders = [];
  for (const name of [...configured, ...entries.map((e) => e.leader)]) {
    if (name && !optionLeaders.includes(name)) optionLeaders.push(name);
  }
  const options = (configured.length > 1
    ? [`<option value="all"${scope === 'all' ? ' selected' : ''}>All leaders</option>`]
    : [])
    .concat(optionLeaders.map((name) => `<option value="${esc(name)}"${scope === name ? ' selected' : ''}>${esc(name)}</option>`))
    .join('');
  const slugRecordId = (v) => String(v ?? '').replace(/[^A-Za-z0-9_-]+/g, '-');

  // Run selection over every available entry in scope: a scoped
  // key (<leader>::<run>) always wins; a bare run id must resolve
  // uniquely or the latest run shows with an explicit notice.
  const allRuns = entries
    .flatMap((e) => (e.available ? e.runs || [] : []))
    .sort((a, b) => (String(a.at || '').localeCompare(String(b.at || '')))
      || String(a.key).localeCompare(String(b.key)));
  let selected = null;
  let runNotice = '';
  if (runParam) {
    const sel = parseGoalSelection(runParam);
    const matches = allRuns.filter((r) => r.key === runParam
      || ((!sel.leader || r.leader === sel.leader)
        && (r.tabId === sel.id || r.runId === sel.id)));
    if (matches.length === 1) selected = matches[0];
    else if (matches.length > 1) {
      runNotice = `Run ${runParam} matches more than one leader in this scope — showing the latest run.`;
    } else {
      runNotice = `Run ${runParam} was not found in this scope — showing the latest run.`;
    }
  }
  if (!selected && allRuns.length) selected = allRuns[allRuns.length - 1];

  const partialMessages = entries.flatMap((e) => (e.partial || []).map((m) => `${e.leader}: ${m}`));
  const notices = [];
  if (snapshotMode) {
    notices.push('<p class="tack-notice" role="status">Partial data: run citations are not carried by a snapshot, so what a run cited is unavailable here. Open the board against the quest service to inspect run packs; uploaded sources recorded on objectives still show.</p>');
  }
  if (partialMessages.length) {
    const shown = partialMessages.slice(0, 5).join('; ');
    const more = partialMessages.length > 5 ? ` (+${partialMessages.length - 5} more)` : '';
    notices.push(`<p class="tack-notice" role="status">Partial data: ${esc(partialMessages.length)} read${partialMessages.length === 1 ? '' : 's'} failed and ${partialMessages.length === 1 ? 'is' : 'are'} missing below (${esc(shown)}${esc(more)}). <a class="tack-scope-link" href="${esc(hrefFor(scope, '/knowledge', new URLSearchParams(runParam ? { run: runParam } : {})))}">Retry — refresh</a></p>`);
  }
  if (runNotice) {
    notices.push(`<p class="tack-notice" role="status">${esc(runNotice)} <a class="tack-scope-link" href="${esc(hrefFor(scope, '/knowledge'))}">Open Knowledge</a></p>`);
  }

  const sections = entries.map((entry) => {
    const leader = entry.leader;
    if (!entry.available) {
      return `<section class="tack-scope-section" data-leader="${esc(leader)}" data-unavailable="true">`
        + `<h2>${esc(leader)}</h2>`
        + `<p class="tack-unavailable" role="status">Unavailable — this leader's sources could not be read: ${esc(entry.error || 'unavailable')}. No sources from another leader are shown here. <a class="tack-scope-link" href="${esc(hrefFor(scope, '/knowledge'))}">Retry — refresh</a></p>`
        + `</section>`;
    }
    const objectiveOptions = (entry.objectives || []).map((o) => (
      `<option value="${esc(o.id)}">${esc(o.title)} (${esc(o.id)})</option>`
    )).join('');
    const uploadPanel = (entry.objectives || []).length
      ? `<details class="tack-card tack-details tack-knowledge-upload" id="tack-knowledge-upload-${esc(leader)}"><summary>Upload a local source</summary>`
        + `<form class="tack-knowledge-upload-form" data-leader="${esc(leader)}" autocomplete="off">`
        + `<label>Local file <input type="file" name="file" aria-label="Local file" required></label>`
        + `<label>File under <select name="objective" aria-label="File under objective" required>${objectiveOptions}</select></label>`
        + '<button type="submit">Upload</button><span class="tack-knowledge-upload-status" role="status"></span></form>'
        + '<p class="tack-knowledge-note">Choose a file on this machine and the objective it belongs to. Only the file name and size are recorded, under this leader only — the file content stays here and never reaches the board snapshot. A failed upload writes nothing and can be retried.</p></details>'
      : '<p class="tack-knowledge-note">No objectives for this leader yet, so there is nothing to file a local source under.</p>';
    const items = knowledgeItemsForRuns(entry.runs || []);
    const uploadNames = new Set((entry.uploads || []).map((u) => u.name));
    const uploadCards = (entry.uploads || []).map((u) => (
      `<article class="tack-card tack-knowledge-source" data-source-name="${esc(u.name)}" data-source-kind="upload">`
      + `<div><b>${esc(u.name)}</b><small>Upload · filed under ${esc(u.objectiveTitle || u.objectiveId || 'an objective')}</small>`
      + `<small>1 file · ${esc(typeof u.size === 'number' && Number.isFinite(u.size) ? `${u.size} bytes` : 'size unknown')}${u.at ? ` · recorded ${esc(u.at)}` : ''}</small></div>`
      + `<span class="tack-leader-chip" data-leader-chip="${esc(leader)}">${esc(leader)}</span></article>`
    )).join('');
    const citedCards = items.filter((i) => !uploadNames.has(i.id)).map((i) => (
      `<article class="tack-card tack-knowledge-source" data-source-name="${esc(i.id)}" data-source-kind="cited">`
      + `<div><b>${esc(i.id)}</b><small>${esc(knowledgeCitedKind(i.id))} · cited by runs</small>`
      + `<small>${i.cited} citing run${i.cited === 1 ? '' : 's'}</small></div>`
      + `<span class="tack-leader-chip" data-leader-chip="${esc(leader)}">${esc(leader)}</span></article>`
    )).join('');
    const sourcesHtml = (uploadCards || citedCards)
      ? `<div class="tack-knowledge-sources">${uploadCards}${citedCards}</div>`
      : '<p class="tack-empty">No sources recorded for this leader yet. Upload a local file above, or run work that cites a source.</p>';
    const itemRows = items.map((i) => (
      `<tr data-cited-source="${esc(i.id)}">`
      + `<td data-label="Item"><code>${esc(i.id)}</code></td>`
      + `<td data-label="Source">${esc(uploadNames.has(i.id) ? 'Upload' : knowledgeCitedKind(i.id))}</td>`
      + `<td data-label="Cited"><b>${i.cited} run${i.cited === 1 ? '' : 's'}</b>${i.lastRun ? `<br>last ${esc(i.lastRun.tabId)}` : ''}</td></tr>`
    )).join('');
    const itemsHtml = items.length
      ? `<table class="tack-table tack-knowledge-items"><thead><tr><th scope="col">Item</th><th scope="col">Source</th><th scope="col">Cited</th></tr></thead><tbody>${itemRows}</tbody></table>`
      : '<p class="tack-empty">Nothing cited by a run yet for this leader.</p>';
    return `<section class="tack-scope-section tack-knowledge" data-leader="${esc(leader)}" data-available="true"><h2><span class="tack-leader-chip" data-leader-chip="${esc(leader)}">${esc(leader)}</span></h2>`
      + uploadPanel
      + `<h3>Sources</h3>${sourcesHtml}`
      + `<h3>Items most cited</h3>${itemsHtml}`
      + `</section>`;
  }).join('');

  // What a run cited: run tabs over every in-scope run, then the
  // selected run's exact pack — Target, Skill when recorded, and
  // its cited items (recorded fields only, the same sources the
  // objective inspector shows for that run).
  const runTabHref = (run) => hrefFor(scope, '/knowledge', new URLSearchParams({ run: run.key }));
  const tabsHtml = allRuns.length
    ? `<nav class="tack-run-tabs" aria-label="Runs">${allRuns.map((run) => (
      `<a class="tack-run-tab" data-run-tab="${esc(run.tabId)}" data-run-key="${esc(run.key)}" href="${esc(runTabHref(run))}"${selected && run.key === selected.key ? ' aria-current="true"' : ''}>Run ${esc(run.tabId)} <span>${esc(run.leader)}</span></a>`
    )).join('')}</nav>`
    : '';
  let packBody = '';
  if (selected) {
    const objectiveKey = goalSelectionKey(selected.leader, selected.objectiveId);
    const objectiveHref = `/objective?leader=${encodeURIComponent(scope)}&objective=${encodeURIComponent(objectiveKey)}&run=${encodeURIComponent(selected.tabId)}`;
    const targetPath = [selected.goalTitle, selected.questTitle, selected.objectiveTitle || selected.objectiveId]
      .filter(Boolean).join(' → ');
    const row = (label, titleHtml, detail) => (
      `<div class="tack-knowledge-pack-row"><span class="tack-knowledge-pack-kind">${esc(label)}</span>`
      + `<span><b>${titleHtml}</b>${detail ? `<small>${esc(detail)}</small>` : ''}</span></div>`
    );
    let rows = row('Target', esc(selected.objectiveTitle || selected.objectiveId), targetPath);
    if (selected.skill) rows += row('Skill', esc(selected.skill), '');
    if (selected.citationsAvailable === false) {
      rows += `<p class="tack-knowledge-empty" role="status">Citations unavailable in snapshot mode — open this board against the quest service to read what this run cited. <a href="${esc(objectiveHref)}">Open the objective at this run →</a></p>`;
    } else if (selected.sources && selected.sources.length) {
      rows += selected.sources.map((id) => {
        let chip;
        if (/^https?:\/\/\S+$/.test(id)) {
          chip = `<a href="${esc(id)}">${esc(id)}</a>`;
        } else if (selected.evidenceBySource && selected.evidenceBySource[id]) {
          chip = `<a href="${esc(objectiveHref)}#evidence-${esc(slugRecordId(selected.evidenceBySource[id]))}" data-source-id="${esc(id)}"><code>${esc(id)}</code></a>`;
        } else {
          chip = `<code>${esc(id)}</code>`;
        }
        return `<div class="tack-knowledge-pack-row"><span class="tack-knowledge-pack-kind">Source</span>`
          + `<span>${chip}</span><span class="tack-badge" data-state="active">Cited</span></div>`;
      }).join('');
    } else {
      rows += '<p class="tack-knowledge-empty">No recorded citations for this run yet — nothing it read was recorded as a cited source.</p>';
    }
    packBody = `<p class="tack-knowledge-pack-line">Sources recorded for run ${esc(selected.tabId)} · ${esc(selected.objectiveTitle || selected.objectiveId)} · `
      + `<a href="${esc(objectiveHref)}">Open the objective at this run →</a></p>`
      + `<div class="tack-knowledge-pack-rows">${rows}</div>`;
  } else {
    packBody = '<p class="tack-knowledge-empty">No runs recorded in this scope yet — when a run records what it cited, its pack appears here.</p>';
  }
  const packHtml = `<section class="tack-card tack-knowledge-pack" data-route-slot="knowledge-pack" data-run="${esc(selected ? selected.key : '')}">`
    + `<h2>What a run cited</h2>${tabsHtml}${packBody}`
    + '<p class="tack-knowledge-note">Runs get knowledge filtered for the leader they act for: a private source never appears in another leader\'s scope, and only the citing run shows its reference.</p>'
    + '</section>';

  const totalUploads = entries.reduce((n, e) => n + (e.available ? (e.uploads || []).length : 0), 0);
  const totalRuns = allRuns.length;
  const leaderList = entries.map((e) => (
    e.available
      ? `<li>${esc(e.leader)} — available (${(e.uploads || []).length} uploads · ${(e.runs || []).length} runs)</li>`
      : `<li>${esc(e.leader)} — unavailable</li>`
  )).join('');
  const pageData = {
    contract: TACK_KNOWLEDGE_CONTRACT,
    scope,
    leaders: entries.map((e) => ({
      leader: e.leader,
      available: Boolean(e.available),
      error: e.error || null,
      uploads: e.available ? (e.uploads || []).map((u) => ({ name: u.name, size: u.size, objective: u.objectiveId })) : [],
      runs: e.available ? (e.runs || []).map((r) => ({
        run: r.tabId, leader: r.leader, objective: r.objectiveId, sources: r.citationsAvailable === false ? [] : r.sources,
      })) : [],
    })),
    selectedRun: selected ? selected.key : null,
  };
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="tack-contract" content="${TACK_CONTRACT}">
<meta name="tack-knowledge" content="${TACK_KNOWLEDGE_CONTRACT}">
${scoped ? `<meta name="tack-scope" content="${TACK_SCOPE_CONTRACT}">\n` : ''}<title>Knowledge · Tack</title>
<link rel="icon" href="/assets/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/assets/tack.css">
</head><body class="tack-shell" data-tack-contract="${TACK_CONTRACT}" data-tack-knowledge="${TACK_KNOWLEDGE_CONTRACT}" data-scope="${esc(scope)}">
<header class="tack-header">
<button class="tack-menu" id="tack-menu" aria-expanded="false" aria-controls="tack-nav" aria-label="Menu">Menu</button>
<p class="tack-brand">Tack</p><span class="tack-title">Knowledge</span>
<label class="tack-leader">Leader <select id="tack-leader" aria-label="Leader">${options}</select></label>
</header>
<div class="tack-layout">
<nav class="tack-nav" id="tack-nav" aria-label="Tack" data-route-slot="nav">
<a class="tack-scope-link" href="${esc(hrefFor(scope, '/tack'))}">Board</a>
<a class="tack-scope-link" href="${esc(hrefFor(scope, '/leaders'))}">Leaders</a>
<a class="tack-scope-link" href="${esc(hrefFor(scope, '/review'))}">Review</a>
<a class="tack-scope-link" href="${esc(hrefFor(scope, '/routines'))}">Routines</a>
<a class="tack-scope-link" href="${esc(hrefFor(scope, '/tools'))}">Tools</a>
<a class="tack-scope-link" href="${esc(hrefFor(scope, '/knowledge'))}" aria-current="page">Knowledge</a>
<a class="tack-scope-link" href="${esc(hrefFor(scope, '/journal'))}">Journal</a>
</nav>
<main class="tack-main" data-route="knowledge">
<h1>Knowledge</h1>
${notices.join('')}
<p class="tack-knowledge-intro">Sources the runs read, and what each run cited. Upload a local file to register it under an objective for its leader, then switch between runs — only the citing run shows its reference.</p>
<div class="tack-knowledge-grid"><div class="tack-knowledge-left">${sections}</div>
${packHtml}
</div>
</main>
<aside class="tack-rail" aria-label="Contextual">
<section class="tack-card" data-route-slot="knowledge-summary"><h2>Knowledge</h2>
<p>${totalUploads} uploaded source${totalUploads === 1 ? '' : 's'} · ${totalRuns} run${totalRuns === 1 ? '' : 's'} with recorded packs</p>
<p>Sources stay with the leader who owns them: switching the Leader filter never shows another leader's uploads or citations.</p></section>
<section class="tack-card" data-route-slot="leader"><h2>Leader</h2><ul>${leaderList}</ul></section>
</aside>
</div>
<script id="data" type="application/json">${scriptJson(pageData)}</script>
<script src="/assets/tack.js"></script>
</body></html>
`;
}


// Tack review page (tack.review.v1): Needs-you decisions first,
// Stuck beside them with reason and retry, Finished with check
// evidence. Each entry is one leader's scoped board read (already
// performed server-side per grant); an unavailable leader renders
// explicit partial data with a refresh retry and no other scope's
// items. Finished evidence lines arrive on entry.finishedEvidence
// (objective id -> {lines, error}) from the owner's scoped
// objective-context reads; a failed evidence read is explicit per
// item, never a fabricated line.
export function renderReviewPage(entries, { grants = [], scope = 'all', params = null, scoped = false } = {}) {
  const configured = grants.map((g) => String(g.leader || g));
  const baseParams = new URLSearchParams();
  if (params instanceof URLSearchParams) {
    for (const [k, v] of params) baseParams.append(k, v);
  } else if (typeof params === 'string') {
    for (const [k, v] of new URLSearchParams(params.replace(/^\?/, ''))) baseParams.append(k, v);
  } else if (params && typeof params === 'object') {
    for (const [k, v] of Object.entries(params)) {
      if (v === null || v === undefined) continue;
      if (Array.isArray(v)) for (const item of v) baseParams.append(k, String(item));
      else baseParams.append(k, String(v));
    }
  }
  baseParams.delete('leader');
  baseParams.delete('scope');
  const hrefFor = (leader, path = '/review') => {
    const p = new URLSearchParams();
    p.set('leader', String(leader));
    for (const [k, v] of baseParams) p.append(k, v);
    return `${path}?${p.toString()}`;
  };
  const optionLeaders = [];
  for (const name of [...configured, ...entries.map((e) => e.leader)]) {
    if (name && !optionLeaders.includes(name)) optionLeaders.push(name);
  }
  const options = (configured.length > 1
    ? [`<option value="all"${scope === 'all' ? ' selected' : ''}>All leaders</option>`]
    : [])
    .concat(optionLeaders.map((name) => `<option value="${esc(name)}"${scope === name ? ' selected' : ''}>${esc(name)}</option>`))
    .join('');
  const objectiveHrefFor = (leader, raw, task) => {
    const p = new URLSearchParams();
    p.set('leader', String(leader));
    p.set('objective', goalSelectionKey(leader, String(task.id)));
    if (raw && raw.run) p.set('run', String(raw.run));
    return `/objective?${p.toString()}`;
  };
  const sections = entries.map((entry) => {
    const leader = entry.leader;
    if (!entry.available || !entry.snapshot) {
      return `<section class="tack-scope-section" data-leader="${esc(leader)}" data-unavailable="true">`
        + `<h2>${esc(leader)}</h2>`
        + `<p class="tack-unavailable" role="status">Unavailable — this leader's review could not be read: ${esc(entry.error || 'unavailable')}. No items from another leader are shown here. <a class="tack-scope-link" href="${esc(hrefFor(scope, '/review'))}">Retry — refresh</a></p>`
        + `</section>`;
    }
    const snapshot = entry.snapshot;
    const model = journalModel(snapshot);
    annotateBoardModel(model, snapshot);
    const rawById = new Map();
    for (const goal of snapshot.goals || []) {
      for (const o of goal.objectives || []) {
        if (o && o.id) rawById.set(String(o.id), o);
      }
    }
    const needs = [];
    const stuck = [];
    const finished = [];
    const collect = (questTitle, tasks) => {
      for (const task of tasks || []) {
        const raw = rawById.get(String(task.id)) || null;
        const item = { task, raw, questTitle };
        const state = boardStateOf(task);
        if (state === 'needs-you' && task.ask) needs.push(item);
        else if (state === 'stuck') stuck.push(item);
        else if (state === 'done' || task.done) finished.push(item);
      }
    };
    for (const q of [...(model.quests || []), model.misc].filter(Boolean)) {
      collect(q.title, q.tasks);
    }
    for (const [gid, tasks] of Object.entries(model.goalTasks || {})) {
      collect(model.goals[gid] ? model.goals[gid][0] : gid, tasks);
    }
    const metaOf = (item) => [item.questTitle, leader,
      item.raw?.check_by ? `check by ${item.raw.check_by}` : ''].filter(Boolean).join(' · ');
    const needsItems = needs.map((item) => {
      const { task } = item;
      // Pin the ask INSTANCE: its wording plus the recorded instant
      // it was raised (raw snapshot record first, the annotated
      // task's stamp as fallback) plus the objective version at
      // render time. Identical wording re-asked later is a new
      // instance the stale form must not touch — and the version
      // moves on every re-ask even when the whole-second asked_at
      // stamp collides within one second.
      const askAt = item.raw ? askStampOf(item.raw) : String(task.asked_at || '');
      const askVersion = item.raw ? askVersionOf(item.raw) : String(task.ask_version || '');
      return `<li><details class="tack-review-item" data-objective="${esc(task.id)}" data-ask="${esc(task.ask || '')}" data-ask-at="${esc(askAt)}" data-ask-version="${esc(askVersion)}">`
        + `<summary><span class="tack-badge" data-state="needs-you">Needs you</span> <strong>${esc(task.label)}</strong> — ${esc(task.ask || '')}<small class="tack-review-meta">${esc(metaOf(item))}</small></summary>`
        + `<form class="tack-review-answer-form" data-leader="${esc(leader)}" data-objective="${esc(task.id)}" data-ask="${esc(task.ask || '')}" data-ask-at="${esc(askAt)}" data-ask-version="${esc(askVersion)}">`
        + '<input name="answer" aria-label="Your answer, changed ask, or defer note" placeholder="Your answer" autocomplete="off">'
        + '<button type="submit" name="mode" value="answer">Answer</button>'
        + '<button type="submit" name="mode" value="change">Change ask</button>'
        + '<button type="submit" name="mode" value="defer">Defer</button>'
        + '<span class="tack-review-answer-status" role="status"></span></form>'
        + `<p class="tack-review-open"><a href="${esc(objectiveHrefFor(leader, item.raw, task))}">Reopen objective →</a></p>`
        + '</details></li>';
    }).join('');
    const stuckItems = stuck.map((item) => {
      const { task } = item;
      const meta = [item.questTitle, leader, task.stuck_reason || 'stuck'].filter(Boolean).join(' · ');
      return `<li><details class="tack-review-item" data-objective="${esc(task.id)}">`
        + `<summary><span class="tack-badge" data-state="stuck">Stuck</span> <strong>${esc(task.label)}</strong><small class="tack-review-meta">${esc(meta)}</small></summary>`
        + `<p class="tack-review-reason">${esc(task.stuck_reason || 'Stuck — this work should be moving but is not.')}</p>`
        + `<p class="tack-review-open"><a href="${esc(objectiveHrefFor(leader, item.raw, task))}">Reopen objective →</a> · <a class="tack-scope-link" href="${esc(hrefFor(scope, '/review'))}">Retry — refresh</a></p>`
        + '</details></li>';
    }).join('');
    const finishedItems = finished.map((item) => {
      const { task } = item;
      const evidence = (entry.finishedEvidence || {})[String(task.id)] || null;
      const check = item.raw?.done_check ? `<p class="tack-review-check">Check: ${esc(item.raw.done_check)}</p>` : '';
      const lines = evidence && Array.isArray(evidence.lines) && evidence.lines.length
        ? `<ul class="tack-review-evidence">${evidence.lines.map((line) => `<li>${esc(line)}</li>`).join('')}</ul>`
        : '';
      const evidenceNote = evidence?.error
        ? `<p class="tack-unavailable-inline" role="status">Check evidence unavailable: ${esc(evidence.error)}. <a class="tack-scope-link" href="${esc(hrefFor(scope, '/review'))}">Retry — refresh</a></p>`
        : !evidence
          // No evidence record at all (snapshot-command mode carries
          // no objective-context reads): the absence is explicit per
          // item, never a silent presentation of partial data as
          // complete.
          ? `<p class="tack-unavailable-inline" role="status">Check evidence unavailable: not read for this item. <a class="tack-scope-link" href="${esc(hrefFor(scope, '/review'))}">Retry — refresh</a></p>`
          : (!lines ? '<p class="tack-review-meta">No check evidence recorded.</p>' : '');
      return `<li><details class="tack-review-item" data-objective="${esc(task.id)}">`
        + `<summary><span class="tack-badge" data-state="done">Done</span> <strong>${esc(task.label)}</strong><small class="tack-review-meta">${esc(metaOf(item))}</small></summary>`
        + check + lines + evidenceNote
        + `<p class="tack-review-open"><a href="${esc(objectiveHrefFor(leader, item.raw, task))}">Reopen objective →</a></p>`
        + '</details></li>';
    }).join('');
    return `<section class="tack-scope-section tack-review" data-leader="${esc(leader)}" data-available="true"><h2>${esc(leader)}</h2>`
      + `<section class="tack-card" data-route-slot="review-needs"><h3>Needs you ${countBadge(needs.length)}</h3>`
      + (needsItems ? `<ul class="tack-review-list">${needsItems}</ul>` : '<p>Nothing needs you right now.</p>')
      + '</section>'
      + `<section class="tack-card" data-route-slot="review-stuck"><h3>Stuck ${countBadge(stuck.length)}</h3>`
      + (stuckItems ? `<ul class="tack-review-list">${stuckItems}</ul>` : '<p>Nothing is stuck right now.</p>')
      + '</section>'
      + `<section class="tack-card" data-route-slot="review-finished"><h3>Finished ${countBadge(finished.length)}</h3>`
      + (finishedItems ? `<ul class="tack-review-list">${finishedItems}</ul>` : '<p>Nothing finished yet.</p>')
      + '</section>'
      + '</section>';
  }).join('');
  const unavailable = entries.filter((e) => !e.available);
  const notice = unavailable.length
    ? `<p class="tack-notice" role="status">Partial data: ${unavailable.length} of ${entries.length} leader${entries.length === 1 ? '' : 's'} unavailable — unavailable sections are shown explicitly below with no items from another scope. Reload to retry.</p>`
    : '';
  const pageData = {
    contract: TACK_REVIEW_CONTRACT,
    scope,
    leaders: entries.map((e) => ({
      leader: e.leader, available: Boolean(e.available), error: e.error || null,
    })),
  };
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="tack-contract" content="${TACK_CONTRACT}">
<meta name="tack-review" content="${TACK_REVIEW_CONTRACT}">
${scoped ? `<meta name="tack-scope" content="${TACK_SCOPE_CONTRACT}">\n` : ''}<title>Review · Tack</title>
<link rel="icon" href="/assets/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/assets/tack.css">
</head><body class="tack-shell" data-tack-contract="${TACK_CONTRACT}" data-tack-review="${TACK_REVIEW_CONTRACT}" data-scope="${esc(scope)}">
<header class="tack-header">
<button class="tack-menu" id="tack-menu" aria-expanded="false" aria-controls="tack-nav" aria-label="Menu">Menu</button>
<p class="tack-brand">Tack</p><span class="tack-title">Review</span>
<label class="tack-leader">Leader <select id="tack-leader" aria-label="Leader">${options}</select></label>
</header>
<div class="tack-layout">
<nav class="tack-nav" id="tack-nav" aria-label="Tack" data-route-slot="nav">
<a class="tack-scope-link" href="${esc(hrefFor(scope, '/tack'))}">Board</a>
<a class="tack-scope-link" href="${esc(hrefFor(scope, '/leaders'))}">Leaders</a>
<a class="tack-scope-link" href="${esc(hrefFor(scope, '/review'))}" aria-current="page">Review</a>
<a class="tack-scope-link" href="${esc(hrefFor(scope, '/routines'))}">Routines</a>
<a class="tack-scope-link" href="${esc(hrefFor(scope, '/tools'))}">Tools</a>
<a class="tack-scope-link" href="${esc(hrefFor(scope, '/journal'))}">Journal</a>
</nav>
<main class="tack-main" data-route="review">
<h1>Review</h1>
${notice}
<p class="tack-review-intro">Needs you decisions come first. Answer, change or defer an ask in place — a receipt shows only after the quest service confirms, and a refused answer stays here to retry. Stuck work shows its reason; Finished work keeps its check evidence.</p>
${sections}
</main>
<aside class="tack-rail" aria-label="Contextual">
<section class="tack-card" data-route-slot="review-summary"><h2>Review</h2>
<p>Open an item to decide it in place, or reopen its objective for the full record. Secondary choices stay closed until invoked.</p></section>
</aside>
</div>
<script id="data" type="application/json">${scriptJson(pageData)}</script>
<script src="/assets/tack.js"></script>
</body></html>
`;
}



// Tack leaders page (tack.leaders.v1): switch projects from
// Leaders. Each entry is one leader's scoped board read (already
// performed server-side per grant, with its routines read); an
// available leader renders a project card — purpose, Needs-you /
// running / goals / routines counts, goal group chips — with
// "Show on board" and a scoped Review link carrying that leader's
// scope. A missing leader renders an explicit unavailable card
// with a refresh retry and no other scope's data. Purpose is the
// first active goal's recorded `why` (else the first recorded
// `why`): absent records read "No purpose recorded", never an
// invented purpose. A failed routines read is explicit on the
// card, never a fabricated zero. Snapshot diagnostics (unreadable
// or invalid records in that leader's board read) likewise mark
// the affected card partial — its Needs-you / running / goals
// counts are built from the incomplete model and must never read
// as definitive — with a refresh retry, mirroring the Board's
// partial-data notice. Chat stays in Orca.
export function renderLeadersPage(entries, { grants = [], scope = 'all', params = null, scoped = false } = {}) {
  const configured = grants.map((g) => String(g.leader || g));
  const baseParams = new URLSearchParams();
  if (params instanceof URLSearchParams) {
    for (const [k, v] of params) baseParams.append(k, v);
  } else if (typeof params === 'string') {
    for (const [k, v] of new URLSearchParams(params.replace(/^\?/, ''))) baseParams.append(k, v);
  } else if (params && typeof params === 'object') {
    for (const [k, v] of Object.entries(params)) {
      if (v === null || v === undefined) continue;
      if (Array.isArray(v)) for (const item of v) baseParams.append(k, String(item));
      else baseParams.append(k, String(v));
    }
  }
  baseParams.delete('leader');
  baseParams.delete('scope');
  const hrefFor = (leader, path = '/leaders') => {
    const p = new URLSearchParams();
    p.set('leader', String(leader));
    for (const [k, v] of baseParams) p.append(k, v);
    return `${path}?${p.toString()}`;
  };
  const goalHrefFor = (leader, goalId) => {
    const p = new URLSearchParams();
    p.set('leader', String(leader));
    for (const [k, v] of baseParams) {
      if (k === 'goal' || k === 'quest') continue;
      p.append(k, v);
    }
    p.set('goal', goalSelectionKey(leader, goalId));
    return `/goal?${p.toString()}`;
  };
  const optionLeaders = [];
  for (const name of [...configured, ...entries.map((e) => e.leader)]) {
    if (name && !optionLeaders.includes(name)) optionLeaders.push(name);
  }
  const options = (configured.length > 1
    ? [`<option value="all"${scope === 'all' ? ' selected' : ''}>All leaders</option>`]
    : [])
    .concat(optionLeaders.map((name) => `<option value="${esc(name)}"${scope === name ? ' selected' : ''}>${esc(name)}</option>`))
    .join('');
  const summaries = [];
  const cards = entries.map((entry) => {
    const leader = String(entry.leader || '');
    if (!entry.snapshot) {
      summaries.push({ leader, available: false, goals: 0 });
      return `<section class="tack-card tack-leader-card" data-leader="${esc(leader)}" data-unavailable="true">`
        + `<h2>${esc(leader)}</h2>`
        + `<p class="tack-unavailable" role="status">Unavailable — this leader could not be read: ${esc(entry.error || 'unavailable')}. No data from another leader is shown here. <a class="tack-scope-link" href="${esc(hrefFor(scope, '/leaders'))}">Retry — refresh</a></p>`
        + `</section>`;
    }
    const snapshot = entry.snapshot;
    const model = journalModel(snapshot);
    annotateBoardModel(model, snapshot);
    const counts = boardCounts(model);
    // Snapshot diagnostics name records that could not be read in
    // full: the counts below are built from that incomplete model,
    // so the card is marked partial and the counts qualified —
    // never presented as a complete-looking summary (mirrors the
    // Board's partial-data notice for the same snapshot).
    const diagnostics = Array.isArray(snapshot.diagnostics) ? snapshot.diagnostics : [];
    const diagnosticsNote = diagnostics.length
      ? `<p class="tack-unavailable-inline" role="status">Partial data: ${diagnostics.length} record${diagnostics.length === 1 ? '' : 's'} could not be read in full and ${diagnostics.length === 1 ? 'is' : 'are'} shown as unknown below — counts on this card may be incomplete. <a class="tack-scope-link" href="${esc(hrefFor(scope, '/leaders'))}">Retry — refresh</a></p>`
      : '';
    const listedGoals = (snapshot.goals || []).filter((g) => g && !g.unlinked && g.id && String(g.id) !== 'none'
      && String(g.state || '') !== 'done');
    const goalCount = Object.keys(model.goals).length;
    const withWhy = listedGoals.filter((g) => String(g.why || '').trim());
    const purposeGoal = withWhy.find((g) => String(g.state || '') === 'active') || withWhy[0] || null;
    const purpose = purposeGoal
      ? `<p class="tack-leader-purpose">Purpose: ${esc(String(purposeGoal.why))}</p>`
      : '<p class="tack-leader-purpose">No purpose recorded</p>';
    const routines = sanitizeRoutines(entry.routines || [], leader);
    const routinesError = entry.routinesError ? String(entry.routinesError) : null;
    const routinesStat = routinesError
      ? '<li>Routines <strong>unavailable</strong></li>'
      : `<li>Routines <strong>${routines.length}</strong></li>`;
    const routinesNote = routinesError
      ? `<p class="tack-unavailable-inline" role="status">Routines unavailable: ${esc(routinesError)}. <a class="tack-scope-link" href="${esc(hrefFor(scope, '/leaders'))}">Retry — refresh</a></p>`
      : '';
    const chips = listedGoals.length
      ? `<p class="tack-leader-groups">${listedGoals.map((g) => {
        const gid = String(g.id);
        const title = String(g.title || gid);
        return `<a class="tack-leader-group-chip" data-goal-key="${esc(scopedKey(leader, gid))}" href="${esc(goalHrefFor(leader, gid))}">${esc(title)}</a>`;
      }).join('')}</p>`
      : '<p class="tack-leader-none">No goals yet for this leader.</p>';
    summaries.push({ leader, available: true, goals: goalCount, diagnostics: diagnostics.length });
    return `<section class="tack-card tack-leader-card" data-leader="${esc(leader)}" data-available="true"${diagnostics.length ? ` data-partial="true" data-diagnostics="${diagnostics.length}"` : ''}>`
      + `<h2>${esc(leader)}</h2>`
      + purpose
      + diagnosticsNote
      + `<ul class="tack-leader-stats">`
      + `<li>Needs you <strong>${counts.needs}</strong></li>`
      + `<li>Running <strong>${counts.running}</strong></li>`
      + `<li>Goals <strong>${goalCount}</strong></li>`
      + routinesStat
      + `</ul>`
      + chips
      + routinesNote
      + `<p class="tack-leader-actions"><a class="tack-leader-show" href="${esc(hrefFor(leader, '/tack'))}">Show on board</a> <a href="${esc(hrefFor(leader, '/review'))}">Review</a></p>`
      + `</section>`;
  }).join('');
  const unavailable = entries.filter((e) => !e.snapshot);
  const notice = unavailable.length
    ? `<p class="tack-notice" role="status">Partial data: ${unavailable.length} of ${entries.length} leader${entries.length === 1 ? '' : 's'} unavailable — unavailable cards are shown explicitly below with no data from another scope. Reload to retry.</p>`
    : '';
  const leaderList = summaries.map((s) => (
    s.available
      ? `<li>${esc(s.leader)} — available (${s.goals} goal${s.goals === 1 ? '' : 's'}${s.diagnostics ? `; partial data: ${s.diagnostics} record${s.diagnostics === 1 ? '' : 's'} could not be read in full` : ''})</li>`
      : `<li>${esc(s.leader)} — unavailable</li>`
  )).join('');
  const pageData = {
    contract: TACK_LEADERS_CONTRACT,
    scope,
    leaders: entries.map((e) => ({
      leader: e.leader, available: Boolean(e.snapshot), error: e.error || null,
      diagnostics: e.snapshot && Array.isArray(e.snapshot.diagnostics) ? e.snapshot.diagnostics.length : 0,
    })),
  };
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="tack-contract" content="${TACK_CONTRACT}">
<meta name="tack-leaders" content="${TACK_LEADERS_CONTRACT}">
${scoped ? `<meta name="tack-scope" content="${TACK_SCOPE_CONTRACT}">\n` : ''}<title>Leaders · Tack</title>
<link rel="icon" href="/assets/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/assets/tack.css">
</head><body class="tack-shell" data-tack-contract="${TACK_CONTRACT}" data-tack-leaders="${TACK_LEADERS_CONTRACT}" data-scope="${esc(scope)}">
<header class="tack-header">
<button class="tack-menu" id="tack-menu" aria-expanded="false" aria-controls="tack-nav" aria-label="Menu">Menu</button>
<p class="tack-brand">Tack</p><span class="tack-title">Leaders</span>
<label class="tack-leader">Leader <select id="tack-leader" aria-label="Leader">${options}</select></label>
</header>
<div class="tack-layout">
<nav class="tack-nav" id="tack-nav" aria-label="Tack" data-route-slot="nav">
<a class="tack-scope-link" href="${esc(hrefFor(scope, '/tack'))}">Board</a>
<a class="tack-scope-link" href="${esc(hrefFor(scope, '/leaders'))}" aria-current="page">Leaders</a>
<a class="tack-scope-link" href="${esc(hrefFor(scope, '/review'))}">Review</a>
<a class="tack-scope-link" href="${esc(hrefFor(scope, '/routines'))}">Routines</a>
<a class="tack-scope-link" href="${esc(hrefFor(scope, '/tools'))}">Tools</a>
<a class="tack-scope-link" href="${esc(hrefFor(scope, '/knowledge'))}">Knowledge</a>
<a class="tack-scope-link" href="${esc(hrefFor(scope, '/journal'))}">Journal</a>
</nav>
<main class="tack-main" data-route="leaders">
<h1>Leaders</h1>
${notice}
<p class="tack-leaders-intro">Pick a project to show its board or open its scoped review. Chat stays in Orca — switching projects here never sends a message.</p>
${cards}
</main>
<aside class="tack-rail" aria-label="Contextual">
<section class="tack-card" data-route-slot="leaders-summary"><h2>Projects</h2>
<p>Switching reads only that project's own board. Returning to All leaders restores every project.</p>
<ul>${leaderList}</ul></section>
</aside>
</div>
<script id="data" type="application/json">${scriptJson(pageData)}</script>
<script src="/assets/tack.js"></script>
</body></html>
`;
}

// Skills surface (tack.skills.v1): groups with their tools and
// assigned leaders, one inspectable card per skill — uses /
// worked / misfired (unknown stays "Unknown"), the in-flight pin
// adoption never moves, the next-run selection, a proposed-vs-
// current compare, closed version history, and adopt/undo — plus
// a closed local-import form: paste a skill from your agent,
// preview it (which writes nothing), import it as a proposed
// version, compare, then adopt. Reads already happened
// server-side per grant; an unavailable leader renders an
// explicit section with a retry link and no other scope's skills.
export function renderSkillsPage(entries, { grants = [], scope = 'all', params = null, scoped = false } = {}) {
  const configured = grants.map((g) => String(g.leader || g));
  const baseParams = new URLSearchParams();
  if (params instanceof URLSearchParams) {
    for (const [k, v] of params) baseParams.append(k, v);
  } else if (typeof params === 'string') {
    for (const [k, v] of new URLSearchParams(params.replace(/^\?/, ''))) baseParams.append(k, v);
  } else if (params && typeof params === 'object') {
    for (const [k, v] of Object.entries(params)) {
      if (v === null || v === undefined) continue;
      if (Array.isArray(v)) for (const item of v) baseParams.append(k, String(item));
      else baseParams.append(k, String(v));
    }
  }
  baseParams.delete('leader');
  baseParams.delete('scope');
  const hrefFor = (leader, path = '/skills') => {
    const p = new URLSearchParams();
    p.set('leader', String(leader));
    for (const [k, v] of baseParams) p.append(k, v);
    return `${path}?${p.toString()}`;
  };
  const optionLeaders = [];
  for (const name of [...configured, ...entries.map((e) => e.leader)]) {
    if (name && !optionLeaders.includes(name)) optionLeaders.push(name);
  }
  const options = (configured.length > 1
    ? [`<option value="all"${scope === 'all' ? ' selected' : ''}>All leaders</option>`]
    : [])
    .concat(optionLeaders.map((name) => `<option value="${esc(name)}"${scope === name ? ' selected' : ''}>${esc(name)}</option>`))
    .join('');
  const composerLeader = scope !== 'all' && configured.includes(scope) ? scope : (configured[0] || entries[0]?.leader || '');
  const composerLeaderOptions = configured.map((name) => (
    `<option value="${esc(name)}"${name === composerLeader ? ' selected' : ''}>${esc(name)}</option>`
  )).join('');
  const unavailable = entries.filter((e) => !e.available);
  const notice = unavailable.length
    ? `<p class="tack-notice" role="status">Partial data: ${unavailable.length} of ${entries.length} leader${entries.length === 1 ? '' : 's'} unavailable — unavailable sections are shown explicitly below with no skills from another scope. Reload to retry.</p>`
    : '';
  const statLine = (s) => `Uses: ${skillStatLabel(s.uses)} · Worked: ${skillStatLabel(s.worked)} · Misfired: ${skillStatLabel(s.misfired)}`;
  const chipList = (label, values, cls) => (values && values.length
    ? `<p class="tack-skill-group-meta">${esc(label)}: ${values.map((v) => `<span class="${cls}">${esc(v)}</span>`).join(' ')}</p>` : '');
  const skillCard = (s) => {
    const currentLabel = s.currentVersion === null || s.currentVersion === undefined
      ? 'Current: none adopted yet' : `Current v${s.currentVersion}`;
    const proposedBadge = (s.proposedVersion === null || s.proposedVersion === undefined)
      ? '' : ` <span class="tack-badge" data-state="needs-you">Proposed v${esc(s.proposedVersion)}</span>`;
    const pinned = (s.pinnedVersion === null || s.pinnedVersion === undefined)
      ? '<p class="tack-skill-pin">No in-flight run is pinned for this skill.</p>'
      : `<p class="tack-skill-pin">In-flight run pinned to v${esc(s.pinnedVersion)}${s.pinnedRun ? ` (${esc(s.pinnedRun)})` : ''} — unchanged by adopting a new version.</p>`;
    const nextRuns = `<p class="tack-skill-next">Next runs use v${esc(s.currentVersion ?? '—')}</p>`;
    let compare = '<p class="tack-skill-note">No proposed version — import a new version to compare it against the current one before adopting.</p>';
    if (s.proposedVersion !== null && s.proposedVersion !== undefined) {
      const diff = skillDiffLines(s.currentBody, s.proposedBody)
        .map((line) => {
          const mark = line.type === 'add' ? '+' : line.type === 'del' ? '−' : ' ';
          return `<li class="tack-skill-diff-${line.type}">${esc(mark)} ${esc(line.text)}</li>`;
        }).join('');
      compare = `<div class="tack-skill-compare" data-skill-compare="true">`
        + `<div class="tack-skill-compare-pane"><h4>${esc(currentLabel)}</h4><pre>${esc(s.currentBody || '(no current version)')}</pre></div>`
        + `<div class="tack-skill-compare-pane"><h4>Proposed v${esc(s.proposedVersion)}</h4><pre>${esc(s.proposedBody || '')}</pre></div>`
        + `</div><ul class="tack-skill-diff" aria-label="Line changes from current to proposed">${diff}</ul>`
        + (s.proposedNote ? `<p class="tack-skill-note">${esc(s.proposedNote)}</p>` : '');
    }
    const history = (s.versions || []).length
      ? `<ul class="tack-skill-history-list">${s.versions.map((v) => (
        `<li><strong>Version ${esc(v.version)}</strong>${v.at ? ` — ${esc(v.at)}` : ''}${v.note ? ` — ${esc(v.note)}` : ''}<pre>${esc(v.body || '')}</pre></li>`
      )).join('')}</ul>`
      : '<p>No version history yet.</p>';
    const adoptBtn = (s.proposedVersion === null || s.proposedVersion === undefined) ? ''
      : `<button type="button" class="tack-skill-action" data-skill-action="adopt" data-leader="${esc(s.leader)}" data-skill-id="${esc(s.id)}" data-version="${esc(s.proposedVersion)}">Adopt proposed v${esc(s.proposedVersion)} for future runs</button>`;
    const undoBtn = s.canUndo
      ? `<button type="button" class="tack-skill-action tack-skill-action-undo" data-skill-action="undo" data-leader="${esc(s.leader)}" data-skill-id="${esc(s.id)}">Undo adoption</button>` : '';
    return `<article class="tack-card tack-skill-card" data-skill-key="${esc(s.key)}" data-leader="${esc(s.leader)}" data-skill-id="${esc(s.id)}">`
      + `<div class="tack-skill-head"><h3>${esc(s.title)}</h3><span class="tack-badge" data-state="active">${esc(currentLabel)}</span>${proposedBadge}</div>`
      + `<p class="tack-skill-id">${esc(s.id)} · ${esc(s.group)}</p>`
      + `<details class="tack-skill-detail"><summary>Inspect ${esc(s.title)}</summary>`
      + `<p class="tack-skill-stats">${esc(statLine(s))}</p>`
      + pinned + nextRuns
      + compare
      + `<details class="tack-skill-history"><summary>Version history</summary>${history}</details>`
      + `<p class="tack-skill-note">Adopting changes the version future runs start with. Runs already in flight stay pinned to the version they started with.</p>`
      + `<div class="tack-skill-actions">${adoptBtn}${undoBtn}<span class="tack-skill-action-status" role="status"></span></div>`
      + '</details></article>';
  };
  let totalSkills = 0;
  let totalGroups = 0;
  let totalProposed = 0;
  const sections = entries.map((entry) => {
    const leader = entry.leader;
    if (!entry.available) {
      return `<section class="tack-scope-section" data-leader="${esc(leader)}" data-unavailable="true">`
        + `<h2>${esc(leader)}</h2>`
        + `<p class="tack-unavailable" role="status">Unavailable — this leader's skills could not be read: ${esc(entry.error || 'unavailable')}. No skills from another leader are shown here. <a class="tack-scope-link" href="${esc(hrefFor(scope))}">Retry — refresh</a></p>`
        + '</section>';
    }
    const skills = Array.isArray(entry.skills) ? entry.skills : [];
    totalSkills += skills.length;
    for (const s of skills) {
      if (s.proposedVersion !== null && s.proposedVersion !== undefined) totalProposed += 1;
    }
    const groupOrder = [];
    const byGroup = new Map();
    for (const g of entry.groups || []) {
      if (!byGroup.has(g.name)) { byGroup.set(g.name, { meta: g, skills: [] }); groupOrder.push(g.name); }
    }
    for (const s of skills) {
      if (!byGroup.has(s.group)) {
        byGroup.set(s.group, {
          meta: { name: s.group, tools: s.tools || [], leaders: s.assignedLeaders || [] },
          skills: [],
        });
        groupOrder.push(s.group);
      }
      byGroup.get(s.group).skills.push(s);
    }
    totalGroups += groupOrder.length;
    if (!skills.length) {
      return `<section class="tack-scope-section" data-leader="${esc(leader)}" data-available="true"><h2>${esc(leader)}</h2>`
        + '<p class="tack-empty">No skills imported yet for this leader. Import one from your agent above to stage a proposed version.</p></section>';
    }
    const groupsHtml = groupOrder.map((name) => {
      const { meta, skills: mine } = byGroup.get(name);
      const tools = meta.tools && meta.tools.length ? meta.tools : [...new Set(mine.flatMap((s) => s.tools || []))];
      const leaders = meta.leaders && meta.leaders.length ? meta.leaders : [...new Set(mine.flatMap((s) => s.assignedLeaders || []))];
      return `<section class="tack-skill-group" data-skill-group="${esc(name)}"><h3>${esc(name)} (${mine.length})</h3>`
        + chipList('Tools', tools, 'tack-skill-tool')
        + chipList('Assigned leaders', leaders, 'tack-leader-chip')
        + mine.map(skillCard).join('')
        + '</section>';
    }).join('');
    return `<section class="tack-scope-section" data-leader="${esc(leader)}" data-available="true"><h2>${esc(leader)}</h2>${groupsHtml}</section>`;
  }).join('');
  const leaderList = entries.map((e) => (
    e.available ? `<li>${esc(e.leader)} — available (${(e.skills || []).length} skills)</li>` : `<li>${esc(e.leader)} — unavailable</li>`
  )).join('');
  const pageData = {
    contract: TACK_SKILLS_CONTRACT,
    scope,
    leaders: entries.map((e) => ({
      leader: e.leader, available: Boolean(e.available), error: e.error || null,
      groups: e.available ? (e.groups || []) : [],
      skills: e.available ? (e.skills || []) : [],
    })),
  };
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="tack-contract" content="${TACK_CONTRACT}">
<meta name="tack-skills" content="${TACK_SKILLS_CONTRACT}">
${scoped ? `<meta name="tack-scope" content="${TACK_SCOPE_CONTRACT}">\n` : ''}<title>Skills · Tack</title>
<link rel="icon" href="/assets/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/assets/tack.css">
</head><body class="tack-shell" data-tack-contract="${TACK_CONTRACT}" data-tack-skills="${TACK_SKILLS_CONTRACT}" data-scope="${esc(scope)}">
<header class="tack-header">
<button class="tack-menu" id="tack-menu" aria-expanded="false" aria-controls="tack-nav" aria-label="Menu">Menu</button>
<p class="tack-brand">Tack</p><span class="tack-title">Skills</span>
<label class="tack-leader">Leader <select id="tack-leader" aria-label="Leader">${options}</select></label>
</header>
<div class="tack-layout">
<nav class="tack-nav" id="tack-nav" aria-label="Tack" data-route-slot="nav">
<a class="tack-scope-link" href="${esc(hrefFor(scope, '/tack'))}">Board</a>
<a class="tack-scope-link" href="${esc(hrefFor(scope, '/leaders'))}">Leaders</a>
<a class="tack-scope-link" href="${esc(hrefFor(scope, '/review'))}">Review</a>
<a class="tack-scope-link" href="${esc(hrefFor(scope, '/routines'))}">Routines</a>
<a class="tack-scope-link" href="${esc(hrefFor(scope, '/skills'))}" aria-current="page">Skills</a>
<a class="tack-scope-link" href="${esc(hrefFor(scope, '/tools'))}">Tools</a>
<a class="tack-scope-link" href="${esc(hrefFor(scope, '/knowledge'))}">Knowledge</a>
<a class="tack-scope-link" href="${esc(hrefFor(scope, '/journal'))}">Journal</a>
</nav>
<main class="tack-main" data-route="skills">
<h1>Skills</h1>
${notice}
<details class="tack-card tack-details" id="tack-skill-import"><summary>Import a skill from your agent</summary>
<p>Paste a skill your agent uses. Importing stages it as a proposed version — nothing future runs use changes until you compare it with the current version and adopt it. Previewing writes nothing.</p>
<form id="tack-skill-import-form" class="tack-skill-import-form" autocomplete="off">
<label>Owner leader <select name="leader" aria-label="Owner leader">${composerLeaderOptions}</select></label>
<label>Skill name <input name="title" placeholder="e.g. Fixture review" required></label>
<label>Skill ID <input name="id" placeholder="fixture-review"></label>
<label>Group <input name="group" placeholder="e.g. Review"></label>
<label>Tools (comma-separated) <input name="tools" placeholder="grep, diff"></label>
<label>Skill instructions <textarea name="body" rows="6" placeholder="Paste the skill instructions from your agent" required></textarea></label>
<div class="tack-skill-buttons">
<button type="button" id="tack-skill-preview-btn">Preview import</button>
<button type="submit" id="tack-skill-import-btn" disabled>Import skill</button>
<span class="tack-skill-import-status" id="tack-skill-import-status" role="status"></span>
</div>
<div id="tack-skill-preview" class="tack-skill-preview" hidden></div>
</form>
</details>
${sections}
</main>
<aside class="tack-rail" aria-label="Contextual">
<section class="tack-card" data-route-slot="skills-summary"><h2>Skills</h2>
<p>${totalGroups} group${totalGroups === 1 ? '' : 's'} · ${totalSkills} skill${totalSkills === 1 ? '' : 's'} · ${totalProposed} proposed awaiting your decision</p>
<p>Adopting a proposed version changes what future runs start with. A run already in flight keeps the version it pinned when it started.</p></section>
<section class="tack-card" data-route-slot="leader"><h2>Leader</h2><ul>${leaderList}</ul></section>
</aside>
</div>
<script id="data" type="application/json">${scriptJson(pageData)}</script>
<script src="/assets/tack.js"></script>
</body></html>
`;
}

export function validateBoardServerOptions({
  snapshotCmd = '',
  questUrl = '',
  leader = '',
  leaders = null,
  leaderTokens = null,
  questTimeout = 5,
} = {}) {
  // Normalize early so duplicate/empty configured leaders fail
  // with the same message createBoardServer would raise.
  const grantList = (leaders || leaderTokens || leader)
    ? normalizeGrants({ leader, leaders, leaderTokens })
    : [];
  if (questUrl && snapshotCmd) {
    throw new Error('pass only one of snapshot_cmd and quest_url');
  }
  if (snapshotCmd && (((Array.isArray(leaders) && leaders.length) || (!Array.isArray(leaders) && leaders)) || leaderTokens)) {
    throw new Error('leaders require quest_url');
  }
  if (questUrl && !leader && !grantList.length) {
    throw new Error('leader is required when quest_url is given');
  }
  if (leader && !questUrl) {
    throw new Error('leader requires quest_url');
  }
  if (grantList.length && !questUrl) {
    throw new Error('leaders require quest_url');
  }
  if (!questUrl && !snapshotCmd) {
    throw new Error('one of snapshot_cmd and quest_url is required');
  }
  if (questTimeout === null || questTimeout === undefined || !(questTimeout > 0)) {
    throw new Error('quest_timeout must be positive');
  }
}

export function createBoardServer({
  snapshotCmd = '',
  actionCmd = '',
  host = '127.0.0.1',
  port = 8765,
  questUrl = '',
  leader = '',
  leaders = null,
  leaderTokens = null,
  questToken = null,
  questTimeout = 5,
  actionTimeout = 10,
  assetsDir = DEFAULT_ASSETS_DIR,
  version = BOARD_VERSION,
  tack = false,
} = {}) {
  validateBoardServerOptions({ snapshotCmd, questUrl, leader, leaders, leaderTokens, questTimeout });
  const tackEnabled = Boolean(tack);
  // Configured grants (tack.scope.v1): the legacy single
  // leader+token is the one-grant case; `leaders` adds scoped
  // grants, each with its own token and revalidate cache.
  const grants = questUrl
    ? normalizeGrants({ leader, questToken, leaders, leaderTokens })
    : [];
  const primaryLeader = grants[0]?.leader || leader;

  // Last 200 board per leader, reused only when the service
  // answers 304 for its revision (see fetchBoardSnapshot), plus
  // its rendered page. Keyed by leader so one scope's cached
  // revision is never served for another.
  const revalidates = new Map();
  const revalidateFor = (grantLeader) => {
    if (!revalidates.has(grantLeader)) revalidates.set(grantLeader, { etag: '', snapshot: null });
    return revalidates.get(grantLeader);
  };
  // Successful tool-action results by idempotency key
  // (leader::tool::verb::key): a duplicate submission replays
  // the recorded success here instead of re-reading state or
  // writing upstream twice. Only successes are recorded — a
  // refusal or transport failure leaves the key retryable.
  const toolActionResults = new Map();
  // Successful review-decision results by idempotency key
  // (leader::objective::mode::key): a duplicate submission
  // replays the recorded success here instead of re-reading the
  // ask or writing upstream twice. Only successes are recorded —
  // a refusal (definitive or stale) leaves the key retryable.
  const reviewActionResults = new Map();
  let rendered = { snapshot: null, html: '' };
  const pageFor = (snapshot) => {
    if (rendered.snapshot !== snapshot) rendered = { snapshot, html: renderPage(snapshot) };
    return rendered.html;
  };
  let renderedTack = { snapshot: null, html: '' };
  const tackPageFor = (snapshot) => {
    if (renderedTack.snapshot !== snapshot) renderedTack = { snapshot, html: renderTackPage(snapshot) };
    return renderedTack.html;
  };

  async function loadSnapshotFor(grant) {
    return fetchBoardSnapshot(questUrl, grant.leader, {
      token: grant.token, timeout: questTimeout, revalidate: revalidateFor(grant.leader),
    });
  }

  // Upcoming routines (tack.board.v1): one scoped server-side read
  // per in-scope grant with that grant's own token (see
  // fetchQuestRoutines). A failure degrades only the rail's
  // Routines section to an explicit unavailable note — the board
  // itself stays readable, and a refresh retries.
  async function fetchRoutinesFor(grant) {
    return fetchQuestRoutines(questUrl, grant, questTimeout);
  }

  async function loadSnapshot() {
    if (questUrl) {
      const grant = grants[0] || { leader: primaryLeader, token: questToken };
      return loadSnapshotFor(grant);
    }
    return runSnapshotCmd(snapshotCmd);
  }

  // Scoped load (tack.scope.v1): resolve the requested scope to
  // configured grants only — an unconfigured leader is an
  // unavailable entry fetched with no other grant's token. Each
  // grant reads server-side with its own token; a SnapshotError
  // degrades that leader to an unavailable entry, never to
  // another scope's cached or fetched board.
  async function loadScoped(scopeParam) {
    if (scopeParam && scopeParam !== 'all' && !grants.some((g) => g.leader === scopeParam)) {
      return {
        scope: scopeParam,
        entries: [{ leader: scopeParam, snapshot: null, error: 'leader is not authorized on this board' }],
      };
    }
    const targets = (!scopeParam || scopeParam === 'all')
      ? grants
      : grants.filter((g) => g.leader === scopeParam);
    const entries = [];
    for (const grant of targets) {
      try {
        const snapshot = await loadSnapshotFor(grant);
        const { items: routines, error: routinesError } = await fetchRoutinesFor(grant);
        entries.push({ leader: grant.leader, snapshot, error: null, routines, routinesError });
      } catch (err) {
        if (!(err instanceof SnapshotError)) throw err;
        entries.push({ leader: grant.leader, snapshot: null, error: err.message, routines: [], routinesError: null });
      }
    }
    return { scope: scopeParam || 'all', entries };
  }

  // Scoped routines read (tack.routine.v1): the same grant
  // resolution as the board, one GET
  // /v1/leaders/{l}/routines per in-scope leader with that
  // leader's own token. A failed read degrades that leader to
  // an unavailable entry — never another scope's routines.
  async function loadRoutinesFor(grant) {
    const url = `${String(questUrl).replace(/\/+$/, '')}/v1/leaders/${quoteRoutineLeader(grant.leader)}/routines`;
    const headers = { Accept: 'application/json' };
    if (grant.token) headers.Authorization = `Bearer ${grant.token}`;
    let resp;
    try {
      resp = await fetch(url, {
        method: 'GET', headers, redirect: 'error',
        signal: AbortSignal.timeout(questTimeout * 1000),
      });
    } catch (exc) {
      throw new SnapshotError(`quest service routines unavailable: ${exc?.message ?? exc}`);
    }
    let data = null;
    try { data = JSON.parse(await resp.text()); } catch { data = null; }
    if (resp.status !== 200 || resp.redirected === true || !data || !Array.isArray(data.items)) {
      const detail = data && typeof data.message === 'string' ? `: ${data.message.slice(0, 200)}` : '';
      throw new SnapshotError(`quest service routines request failed with HTTP ${resp.status}${detail}`);
    }
    // Envelope scope check, same rule as fetchQuestRoutines: a
    // {leader, items, revision} envelope naming another leader
    // is that leader's response — reject the whole read as
    // unavailable instead of filtering its (possibly
    // leader-less) items into this grant's scope.
    if (data.leader !== undefined && data.leader !== null
      && String(data.leader) !== String(grant.leader)) {
      throw new SnapshotError(`quest service routines response was malformed (envelope leader ${String(data.leader)} does not match scoped leader ${String(grant.leader)})`);
    }
    // Scope check, same rule as the Board rail's sanitizeRoutines:
    // a record naming another leader (in `leader`, or as
    // `owner: leader:<other>`) returned by this grant's scoped
    // endpoint must never render — or count — under this leader.
    return data.items.filter((r0) => {
      if (!r0 || typeof r0 !== 'object') return false;
      if (r0.leader && String(r0.leader) !== String(grant.leader)) return false;
      if (typeof r0.owner === 'string' && r0.owner.startsWith('leader:')
        && r0.owner.slice('leader:'.length) !== String(grant.leader)) return false;
      return true;
    });
  }

  async function loadRoutinesScoped(scopeParam) {
    const fallback = grants.length ? grants : [{ leader: primaryLeader, token: questToken }];
    if (scopeParam && scopeParam !== 'all' && !fallback.some((g) => g.leader === scopeParam)) {
      return {
        scope: scopeParam, scoped: Boolean(scopeParam),
        entries: [{ leader: scopeParam, available: false, error: 'leader is not authorized on this board', routines: null }],
      };
    }
    const scope = scopeParam || (fallback.length > 1 ? 'all' : fallback[0].leader);
    const targets = scope === 'all' ? fallback : fallback.filter((g) => g.leader === scope);
    const entries = [];
    for (const grant of targets) {
      try {
        entries.push({ leader: grant.leader, available: true, error: null, routines: await loadRoutinesFor(grant) });
      } catch (err) {
        if (!(err instanceof SnapshotError)) throw err;
        entries.push({ leader: grant.leader, available: false, error: err.message, routines: null });
      }
    }
    return { scope, scoped: fallback.length > 1 || Boolean(scopeParam), entries };
  }

  // Goal page data (tack.goal.v1): resolve ?goal=/?quest= (scoped
  // <leader>::<id> keys preferred, bare IDs on a single-leader
  // board) to ONE configured grant and read only that leader's
  // board server-side. No goal requested renders the chooser for
  // the requested scope (all in-scope leaders marked available or
  // explicitly unavailable). Failures render in-page unavailable /
  // not-found states with retry — never another scope's data and
  // never a write form outside the goal leader's grant.
  async function loadGoalData(searchParams) {
    const goalSel = parseGoalSelection(searchParams.get('goal') || '');
    const questSel = parseGoalSelection(searchParams.get('quest') || '');
    const scopeParam2 = searchParams.get('leader') ?? searchParams.get('scope') ?? null;
    const retryHref = `/goal?${searchParams.toString()}`;
    const boardHrefFor = (scopeVal, goalKey) => {
      const p = new URLSearchParams();
      p.set('leader', String(scopeVal || 'all'));
      if (goalKey) p.set('goal', goalKey);
      return `/tack?${p.toString()}`;
    };
    const renderUnavailable = (leaderName, error, scopeVal) => renderGoalPage({
      mode: 'unavailable', leader: leaderName, scope: scopeVal || scopeParam2 || leaderName,
      grants, error, retryHref,
      backHref: boardHrefFor(scopeVal || scopeParam2 || leaderName, ''),
    });
    const explicitLeader = scopeParam2 && scopeParam2 !== 'all' ? scopeParam2 : '';
    // A scoped selection outside an explicit single-leader filter (via
    // ?leader= or its ?scope= alias) is rejected before any read: a
    // deep link must never render another leader's goal under this
    // scope. Goal and quest selections naming different leaders
    // conflict the same way, with or without a filter — otherwise
    // target resolution would silently pick the goal's leader.
    const conflictingSelections = Boolean(goalSel.leader && questSel.leader && goalSel.leader !== questSel.leader);
    if (conflictingSelections
      || (explicitLeader && [goalSel, questSel].some(sel => sel.leader && sel.leader !== explicitLeader))) {
      return renderUnavailable(
        explicitLeader || goalSel.leader || questSel.leader,
        conflictingSelections
          ? 'goal and quest selections belong to different leaders'
          : 'selection is outside the requested leader scope',
        explicitLeader || scopeParam2 || goalSel.leader || questSel.leader,
      );
    }
    if (!questUrl) {
      // Snapshot-command mode: one board document, one leader.
      let snapshot;
      try {
        snapshot = await loadSnapshot();
      } catch (err) {
        if (!(err instanceof SnapshotError)) throw err;
        return renderUnavailable('', err.message, scopeParam2 || 'all');
      }
      const snapLeader = String(snapshot.leader || primaryLeader || '');
      // The single snapshot IS one leader's board: an explicit
      // ?leader= filter (or its ?scope= alias) or a scoped selection
      // naming anyone else must never render this snapshot's goal
      // under that scope. (The earlier check catches selections
      // outside an explicit filter, but not a bare ID under a foreign
      // filter, nor a scoped selection that only matches the filter.)
      // Every nonempty candidate must EQUAL the established snapshot
      // or configured primary leader — a missing effective leader
      // (schema-valid leaderless snapshot with no primary) fails any
      // such constraint instead of passing vacuously. Never infer
      // authority from the URL. Unscoped bare reads (no candidate)
      // are unaffected.
      const outsideSnapshotLeader = (candidate) => Boolean(candidate && candidate !== snapLeader);
      if (outsideSnapshotLeader(explicitLeader)
        || outsideSnapshotLeader(goalSel.leader)
        || outsideSnapshotLeader(questSel.leader)) {
        return renderUnavailable(
          explicitLeader || goalSel.leader || questSel.leader || snapLeader,
          'selection is outside the requested leader scope',
          scopeParam2 || snapLeader,
        );
      }
      return renderGoalFromSnapshot({
        snapshot, leader: snapLeader, scope: scopeParam2 || snapLeader,
        goalSel, questSel, writable: Boolean(actionCmd), grants,
        backHref: boardHrefFor(scopeParam2 || snapLeader, goalSel.id ? goalSelectionKey(snapLeader, goalSel.id) : ''),
        retryHref,
      });
    }
    const targetLeader = explicitLeader || goalSel.leader || questSel.leader
      || (grants.length === 1 ? grants[0].leader : '');
    if (!targetLeader) {
      // Chooser across every configured grant.
      const { entries } = await loadScoped('all');
      const chooserLeaders = entries.map((e) => {
        if (!e.snapshot) return { leader: e.leader, available: false, error: e.error, goals: [] };
        const m = journalModel(e.snapshot);
        const goals = [];
        for (const rawGoal of e.snapshot.goals || []) {
          if (!rawGoal || rawGoal.unlinked || !rawGoal.id) continue;
          const gid = String(rawGoal.id);
          const gTitle = (m.goals[gid] && m.goals[gid][0]) || String(rawGoal.title || gid);
          const hrefFor = (q) => {
            const p = new URLSearchParams();
            p.set('leader', 'all');
            p.set('goal', goalSelectionKey(e.leader, gid));
            if (q) p.set('quest', goalSelectionKey(e.leader, q.id));
            return `/goal?${p.toString()}`;
          };
          goals.push({
            id: gid, title: gTitle, href: hrefFor(null),
            quests: (rawGoal.quests || []).map((q) => ({
              id: String(q.id),
              title: (m.quests.find((x) => String(x.id) === String(q.id)) || {}).title || String(q.title || q.id),
              href: hrefFor(q),
            })),
          });
        }
        return { leader: e.leader, available: true, error: null, goals };
      });
      return renderGoalPage({
        mode: 'chooser', leader: '', scope: 'all', grants,
        chooserLeaders, retryHref, backHref: boardHrefFor('all', ''),
      });
    }
    const grant = grants.find((g) => g.leader === targetLeader);
    const linkScope = scopeParam2 || targetLeader;
    if (!grant) {
      return renderUnavailable(targetLeader, 'leader is not authorized on this board', linkScope);
    }
    let snapshot;
    try {
      snapshot = await loadSnapshotFor(grant);
    } catch (err) {
      if (!(err instanceof SnapshotError)) throw err;
      return renderUnavailable(targetLeader, err.message, linkScope);
    }
    return renderGoalFromSnapshot({
      snapshot, leader: targetLeader, scope: linkScope,
      goalSel, questSel, writable: true, grants,
      backHref: boardHrefFor(linkScope, goalSelectionKey(targetLeader, goalSel.id || '')),
      retryHref,
    });
  }

  function renderGoalFromSnapshot({ snapshot, leader, scope, goalSel, questSel, writable, grants, backHref, retryHref }) {
    const clearQuestHref = (() => {
      const p = new URLSearchParams();
      if (scope) p.set('leader', String(scope));
      if (goalSel.id) p.set('goal', goalSelectionKey(leader, goalSel.id));
      return `/goal?${p.toString()}`;
    })();
    // Quest numbers restart within each goal. Infer a parent only
    // when the requested quest identifies one linked goal in this scope.
    const candidates = !goalSel.id && questSel.id
      ? (snapshot.goals || []).filter((g) => g && !g.unlinked && g.id
        && (g.quests || []).some((q) => q && (String(q.id) === questSel.id
          || String(q.id).endsWith(`/${questSel.id}`))))
      : [];
    const rawGoal = goalSel.id ? findGoalEntry(snapshot, goalSel.id) : candidates[0];
    if ((!goalSel.id && !questSel.id) || candidates.length > 1) {
      // Single-leader chooser for this snapshot only.
      const m = journalModel(snapshot);
      const goals = [];
      for (const rawGoal of (questSel.id ? candidates : snapshot.goals || [])) {
        if (!rawGoal || rawGoal.unlinked || !rawGoal.id) continue;
        const gid = String(rawGoal.id);
        const hrefFor = (q) => {
          const p = new URLSearchParams();
          // `scope` rides along as the view scope only (e.g. `all`
          // on a leaderless snapshot); the selection itself is
          // scoped by the snapshot's actual leader when one exists
          // and bare otherwise, or it can never resolve.
          if (scope) p.set('leader', String(scope));
          p.set('goal', goalSelectionKey(leader, gid));
          if (q) p.set('quest', goalSelectionKey(leader, q.id));
          return `/goal?${p.toString()}`;
        };
        goals.push({
          id: gid,
          title: (m.goals[gid] && m.goals[gid][0]) || String(rawGoal.title || gid),
          href: hrefFor(null),
          quests: (rawGoal.quests || []).map((q) => ({
            id: String(q.id),
            title: (m.quests.find((x) => String(x.id) === String(q.id)) || {}).title || String(q.title || q.id),
            href: hrefFor(q),
          })),
        });
      }
      return renderGoalPage({
        mode: 'chooser', leader, scope, grants,
        ambiguousQuest: questSel.id,
        chooserLeaders: [{ leader, available: true, error: null, goals }],
        retryHref, backHref,
      });
    }
    if (!rawGoal) {
      return renderGoalPage({
        mode: 'not-found', leader, scope, grants,
        goalId: goalSel.id || questSel.id, retryHref, backHref,
        revision: snapshot.revision ?? null,
      });
    }
    const goalId = String(rawGoal.id);
    // Focus resolution: only a quest that belongs to this goal (and
    // is not scoped to another leader) focuses; anything else is an
    // explicit notice with all quests shown.
    let focusedQuestId = null;
    let questNotice = null;
    if (questSel.id) {
      if (questSel.leader && questSel.leader !== leader) {
        questNotice = `Requested quest ${questSel.leader}::${questSel.id} belongs to another leader — showing all quests of this goal.`;
      } else {
        const hit = (rawGoal.quests || []).find((q) => q && (String(q.id) === questSel.id
          || String(q.id).endsWith(`/${questSel.id}`)));
        if (hit) focusedQuestId = String(hit.id);
        else questNotice = `Requested quest ${questSel.id} is not part of this goal — showing all quests.`;
      }
    }
    return renderGoalPage({
      mode: 'goal', leader, scope, grants,
      snapshot, rawGoal, writable,
      focusedQuestId, questNotice, questClearHref: clearQuestHref,
      goalId,
      questKey: focusedQuestId ? goalSelectionKey(leader, focusedQuestId) : null,
      backHref, retryHref,
      revision: snapshot.revision ?? null,
    });
  }

  // Objective inspector data (tack.run.v1): resolve
  // ?objective=<leader>::<id> (bare IDs on a single-leader board,
  // uniquely resolved against the scoped board snapshot) and
  // ?run=<run|attempt> to ONE configured grant, then read that
  // leader's own objective context and the selected run's stored
  // result server-side with the grant's token. Records naming
  // another leader (or a result recorded for another objective)
  // are refused as unavailable — never rendered under this scope.
  // Snapshot-command mode carries no attempt history, so it
  // renders the objective brief with that partial state explicit.
  async function questScopedJson(grant, path) {
    const url = `${String(questUrl).replace(/\/+$/, '')}${path}`;
    const headers = { Accept: 'application/json' };
    if (grant.token) headers.Authorization = `Bearer ${grant.token}`;
    let resp;
    try {
      resp = await fetch(url, {
        method: 'GET', headers, redirect: 'error',
        signal: AbortSignal.timeout(questTimeout * 1000),
      });
    } catch (err) {
      return { status: 0, data: null, error: String(err?.message ?? err) };
    }
    let data = null;
    try { data = JSON.parse(await resp.text()); } catch { data = null; }
    return { status: resp.status, data, error: null };
  }

  async function loadObjectiveData(searchParams) {
    const objectiveSel = parseGoalSelection(
      searchParams.get('objective') || searchParams.get('id') || '',
    );
    const runParam = String(searchParams.get('run') || '');
    const scopeParam3 = searchParams.get('leader') ?? searchParams.get('scope') ?? null;
    const retryHref = `/objective?${searchParams.toString()}`;
    const boardHrefFor2 = (scopeVal) => {
      const p = new URLSearchParams();
      p.set('leader', String(scopeVal || 'all'));
      return `/tack?${p.toString()}`;
    };
    const renderUnavailable2 = (leaderName, error, scopeVal) => renderObjectivePage({
      mode: 'unavailable', leader: leaderName,
      scope: scopeVal || scopeParam3 || leaderName,
      grants, error, retryHref, backHref: boardHrefFor2(scopeVal || scopeParam3 || leaderName),
    });
    const explicitLeader2 = scopeParam3 && scopeParam3 !== 'all' ? scopeParam3 : '';
    if (explicitLeader2 && objectiveSel.leader && objectiveSel.leader !== explicitLeader2) {
      return renderUnavailable2(
        explicitLeader2,
        'selection is outside the requested leader scope',
        explicitLeader2,
      );
    }
    if (!objectiveSel.id) {
      return renderUnavailable2(
        explicitLeader2 || objectiveSel.leader,
        'no objective was selected',
        scopeParam3 || objectiveSel.leader || 'all',
      );
    }

    if (!questUrl) {
      // Snapshot-command mode: one board document, one leader, no
      // attempt history carried by the snapshot.
      let snapshot;
      try {
        snapshot = await loadSnapshot();
      } catch (err) {
        if (!(err instanceof SnapshotError)) throw err;
        return renderUnavailable2('', err.message, scopeParam3 || 'all');
      }
      const snapLeader = String(snapshot.leader || primaryLeader || '');
      if ((explicitLeader2 && explicitLeader2 !== snapLeader)
        || (objectiveSel.leader && objectiveSel.leader !== snapLeader)) {
        return renderUnavailable2(
          explicitLeader2 || objectiveSel.leader || snapLeader,
          'selection is outside the requested leader scope',
          scopeParam3 || snapLeader,
        );
      }
      const hit = findObjectiveInSnapshot(snapshot, objectiveSel.id);
      if (!hit) {
        return renderObjectivePage({
          mode: 'not-found', leader: snapLeader, scope: scopeParam3 || snapLeader,
          grants, objectiveId: objectiveSel.id, retryHref,
          backHref: boardHrefFor2(scopeParam3 || snapLeader),
          revision: snapshot.revision ?? null,
        });
      }
      return renderObjectivePage({
        mode: 'objective', leader: snapLeader, scope: scopeParam3 || snapLeader,
        grants, objective: hit.raw, rawBoard: hit.raw,
        snapshotDiagnostics: Array.isArray(snapshot.diagnostics) ? snapshot.diagnostics : [],
        goal: hit.goal,
        quest: (!hit.isMisc && hit.raw.quest) ? (hit.quest || { id: hit.raw.quest }) : null,
        attempts: [], evidence: [], grades: [], claims: [],
        selectedAttempt: null, resultRec: null, resultState: 'none',
        snapshotMode: true, retryHref,
        backHref: boardHrefFor2(scopeParam3 || snapLeader),
        revision: snapshot.revision ?? null,
      });
    }

    let targetLeader = explicitLeader2 || objectiveSel.leader
      || (grants.length === 1 ? grants[0].leader : '');
    let snapshot = null;
    let snapshotHit = null;
    if (!targetLeader) {
      // Bare ID under an all-leaders scope: resolve it against the
      // configured boards only, and only when exactly one leader's
      // board names it — never guess between scopes.
      const { entries } = await loadScoped('all');
      const hits = [];
      for (const e of entries) {
        if (!e.snapshot) continue;
        const hit = findObjectiveInSnapshot(e.snapshot, objectiveSel.id);
        if (hit) hits.push({ leader: e.leader, snapshot: e.snapshot, hit });
      }
      if (hits.length !== 1) {
        return renderUnavailable2(
          '',
          hits.length > 1
            ? 'objective matches more than one leader — open it from that leader’s board'
            : 'objective could not be resolved to one leader on this board',
          scopeParam3 || 'all',
        );
      }
      targetLeader = hits[0].leader;
      snapshot = hits[0].snapshot;
      snapshotHit = hits[0].hit;
    }
    const grant = grants.find((g) => g.leader === targetLeader);
    const linkScope = scopeParam3 || targetLeader;
    if (!grant) {
      return renderUnavailable2(targetLeader, 'leader is not authorized on this board', linkScope);
    }
    if (!snapshot) {
      try {
        snapshot = await loadSnapshotFor(grant);
      } catch (err) {
        if (!(err instanceof SnapshotError)) throw err;
        return renderUnavailable2(targetLeader, err.message, linkScope);
      }
      snapshotHit = findObjectiveInSnapshot(snapshot, objectiveSel.id);
    }
    const canonicalId = snapshotHit ? String(snapshotHit.raw.id) : objectiveSel.id;
    const contextPath = `/v1/leaders/${quoteRoutineLeader(targetLeader)}/objectives/${quoteRoutineLeader(canonicalId)}/context`;
    const ctxResp = await questScopedJson(grant, contextPath);
    if (ctxResp.status === 404) {
      return renderObjectivePage({
        mode: 'not-found', leader: targetLeader, scope: linkScope, grants,
        objectiveId: canonicalId, retryHref, backHref: boardHrefFor2(linkScope),
        revision: snapshot.revision ?? null,
      });
    }
    if (ctxResp.status !== 200 || !ctxResp.data || typeof ctxResp.data !== 'object'
      || !ctxResp.data.objective || typeof ctxResp.data.objective !== 'object') {
      const detail = ctxResp.error
        || (ctxResp.data && typeof ctxResp.data.message === 'string' ? ctxResp.data.message : '')
        || `quest service objective request failed with HTTP ${ctxResp.status}`;
      return renderUnavailable2(targetLeader, detail, linkScope);
    }
    const data = ctxResp.data;
    const objective = data.objective;
    // Leader-scope guard: the context read ran with this grant,
    // but a record naming another leader is never rendered under
    // this scope (the fake-mode context read is unscoped).
    if (objective.leader && String(objective.leader) !== String(targetLeader)) {
      return renderUnavailable2(targetLeader, 'objective belongs to another leader', linkScope);
    }
    const realId = String(objective.id || canonicalId);
    const inScope = (rec) => rec && typeof rec === 'object'
      && (!rec.leader || String(rec.leader) === String(targetLeader));
    const attempts = sortAttempts((Array.isArray(data.attempts) ? data.attempts : [])
      .filter((a) => inScope(a) && (!a.objective_id || String(a.objective_id) === realId)));
    const evidence = (Array.isArray(data.evidence) ? data.evidence : [])
      .filter((ev) => inScope(ev) && (!ev.objective_id || String(ev.objective_id) === realId));
    const grades = (Array.isArray(data.grades) ? data.grades : [])
      .filter((ev) => inScope(ev) && (!ev.objective_id || String(ev.objective_id) === realId));
    const claims = (Array.isArray(data.claims) ? data.claims : [])
      .filter((c) => inScope(c) && (!c.objective_id || String(c.objective_id) === realId));
    // Answers ride the context read separately from evidence; the
    // shared status snapshot needs them to suppress a superseded
    // ask exactly as the board does.
    const answers = (Array.isArray(data.answers) ? data.answers : [])
      .filter((a) => inScope(a) && (!a.objective_id || String(a.objective_id) === realId));

    let selected = null;
    let runNotice = null;
    if (runParam) {
      selected = attempts.find((a) => attemptTabId(a) === runParam)
        || attempts.find((a) => String(a.id) === runParam)
        || null;
      if (!selected) {
        runNotice = `Run ${runParam} was not found for this objective — showing the latest run.`;
      }
    }
    if (!selected && attempts.length) selected = attempts[attempts.length - 1];

    let resultRec = null;
    let resultState = 'none';
    let resultError = null;
    if (selected) {
      if (!scalarText(selected.run)) {
        resultState = 'waiting';
      } else {
        const resResp = await questScopedJson(
          grant, `/v1/runs/${quoteRoutineLeader(String(selected.run))}/result`,
        );
        if (resResp.status === 200 && resResp.data && typeof resResp.data === 'object') {
          const rec = resResp.data;
          const recResult = rec.result && typeof rec.result === 'object' ? rec.result : null;
          const wrongScope = (rec.leader && String(rec.leader) !== String(targetLeader))
            || (recResult?.ledger && !ledgerMatchesObjective(String(recResult.ledger), realId))
            || (recResult?.run && String(recResult.run) !== String(selected.run));
          if (wrongScope || !recResult) {
            resultState = 'unavailable';
            resultError = wrongScope
              ? 'the stored result belongs to another objective or leader'
              : 'the stored result was malformed';
          } else {
            resultRec = rec;
            resultState = 'ok';
          }
        } else if (resResp.status === 404) {
          // No stored result yet is the waiting state for an
          // unresolved attempt; only a resolved attempt's missing
          // result is unavailable.
          resultState = ['failed', 'complete'].includes(selected.state) ? 'missing' : 'waiting';
        } else {
          resultState = 'unavailable';
          resultError = resResp.error
            || (resResp.data && typeof resResp.data.message === 'string' ? resResp.data.message : '')
            || `quest service run result request failed with HTTP ${resResp.status}`;
        }
      }
    }

    const goal = data.goal && typeof data.goal === 'object' && data.goal.id
      ? { id: String(data.goal.id), title: scalarText(data.goal.title) || String(data.goal.id) }
      : (snapshotHit?.goal
        ? { id: String(snapshotHit.goal.id), title: String(snapshotHit.goal.title || snapshotHit.goal.id) }
        : null);
    const quest = data.quest && typeof data.quest === 'object' && data.quest.id
      ? { id: String(data.quest.id), title: scalarText(data.quest.title) || String(data.quest.id) }
      : (snapshotHit?.quest
        ? { id: String(snapshotHit.quest.id), title: String(snapshotHit.quest.title || snapshotHit.quest.id) }
        : null);
    const isMisc = !goal && !quest;
    return renderObjectivePage({
      mode: 'objective', leader: targetLeader, scope: linkScope, grants,
      objective, rawBoard: snapshotHit?.raw || null,
      snapshotDiagnostics: Array.isArray(snapshot.diagnostics) ? snapshot.diagnostics : [],
      goal, quest: isMisc ? null : quest,
      attempts, evidence, grades, claims, answers,
      selectedAttempt: selected, resultRec, resultState, resultError, runNotice,
      retryHref, backHref: boardHrefFor2(linkScope),
      revision: snapshot.revision ?? null,
    });
  }

  // Scoped tools read (tack.tools.v1): the same grant resolution
  // as the board, one scoped board read per in-scope leader with
  // that leader's own token; readiness derives server-side from
  // the snapshot's signals (see deriveTools). A failed read
  // degrades that leader to an unavailable entry — never another
  // scope's tools.
  async function loadToolsScoped(scopeParam, nowMs = Date.now()) {
    const fallback = grants.length ? grants : [{ leader: primaryLeader, token: questToken }];
    if (scopeParam && scopeParam !== 'all' && !fallback.some((g) => g.leader === scopeParam)) {
      return {
        scope: scopeParam, scoped: Boolean(scopeParam),
        entries: [{ leader: scopeParam, available: false, error: 'leader is not authorized on this board', tools: [], health: [] }],
      };
    }
    const scope = scopeParam || (fallback.length > 1 ? 'all' : fallback[0].leader);
    const targets = scope === 'all' ? fallback : fallback.filter((g) => g.leader === scope);
    const entries = [];
    for (const grant of targets) {
      try {
        const snapshot = await loadSnapshotFor(grant);
        const { tools, health } = deriveTools(snapshot?.signals || [], grant.leader, nowMs);
        entries.push({ leader: grant.leader, available: true, error: null, tools, health });
      } catch (err) {
        if (!(err instanceof SnapshotError)) throw err;
        entries.push({ leader: grant.leader, available: false, error: err.message, tools: [], health: [] });
      }
    }
    return { scope, scoped: fallback.length > 1 || Boolean(scopeParam), entries };
  }

  // Knowledge reads (tack.knowledge.v1): one scoped board read
  // plus one objective-context read per snapshot objective and one
  // stored-result read per run, each with that leader's own grant
  // token. A run's citations are its recorded sources (attempt,
  // linked evidence, stored result — recordedSources, the same
  // fields the objective inspector reads); records naming another
  // leader, or a result ledgered to another objective, never
  // contribute. A failed context/result read degrades only that
  // objective/run to a named partial entry — the rest of the
  // leader's knowledge still renders, explicitly partial.
  async function loadKnowledgeForGrant(grant) {
    const snapshot = await loadSnapshotFor(grant);
    const objectives = snapshotKnowledgeObjectives(snapshot);
    const partial = [];
    const uploads = [];
    const runs = [];
    const contexts = await Promise.all(objectives.map(async (o) => {
      const resp = await questScopedJson(
        grant,
        `/v1/leaders/${quoteRoutineLeader(grant.leader)}/objectives/${quoteRoutineLeader(o.id)}/context`,
      );
      if (resp.status === 200 && resp.data && typeof resp.data === 'object' && resp.data.objective) {
        return { o, data: resp.data, error: null };
      }
      const detail = resp.error
        || (resp.data && typeof resp.data.message === 'string' ? resp.data.message : '')
        || `quest service objective request failed with HTTP ${resp.status}`;
      return { o, data: null, error: detail };
    }));
    for (const { o, data, error } of contexts) {
      if (!data) {
        partial.push(`${o.id}: ${error}`);
        for (const u of sanitizeKnowledgeUploads(o.raw && o.raw.extra)) {
          uploads.push({ ...u, objectiveId: o.id, objectiveTitle: o.title });
        }
        continue;
      }
      const objective = data.objective;
      if (objective.leader && String(objective.leader) !== String(grant.leader)) {
        partial.push(`${o.id}: objective belongs to another leader`);
        continue;
      }
      const realId = String(objective.id || o.id);
      const title = scalarText(objective.title || objective.label) || o.title;
      for (const u of sanitizeKnowledgeUploads(objective.extra)) {
        uploads.push({ ...u, objectiveId: realId, objectiveTitle: title });
      }
      const inScope = (rec) => rec && typeof rec === 'object'
        && (!rec.leader || String(rec.leader) === String(grant.leader));
      const evidence = (Array.isArray(data.evidence) ? data.evidence : [])
        .filter((ev) => inScope(ev) && (!ev.objective_id || String(ev.objective_id) === realId));
      const attempts = sortAttempts((Array.isArray(data.attempts) ? data.attempts : [])
        .filter((a) => inScope(a) && (!a.objective_id || String(a.objective_id) === realId)));
      for (const attempt of attempts) {
        const linked = evidence.filter((ev) => evidenceLinkedToAttempt(ev, attempt));
        let result = null;
        if (scalarText(attempt.run)) {
          const rr = await questScopedJson(
            grant, `/v1/runs/${quoteRoutineLeader(String(attempt.run))}/result`,
          );
          if (rr.status === 200 && rr.data && typeof rr.data === 'object') {
            const rec = rr.data;
            const res = rec.result && typeof rec.result === 'object' ? rec.result : null;
            const wrongScope = (rec.leader && String(rec.leader) !== String(grant.leader))
              || (res?.ledger && !ledgerMatchesObjective(String(res.ledger), realId))
              || (res?.run && String(res.run) !== String(attempt.run));
            if (res && !wrongScope) result = res;
            else partial.push(`run ${attempt.run}: stored result belongs to another objective or leader`);
          } else if (rr.status !== 404) {
            const detail = rr.error
              || (rr.data && typeof rr.data.message === 'string' ? rr.data.message : '')
              || `quest service run result request failed with HTTP ${rr.status}`;
            partial.push(`run ${attempt.run}: ${detail}`);
          }
        }
        const evidenceBySource = {};
        for (const ev of linked) {
          if (!ev.id) continue;
          for (const s of recordedSources(null, null, [ev])) {
            if (!(s in evidenceBySource)) evidenceBySource[s] = String(ev.id);
          }
        }
        const tabId = attemptTabId(attempt);
        runs.push({
          leader: grant.leader,
          runId: scalarText(attempt.run),
          tabId,
          key: scopedKey(grant.leader, tabId),
          attemptId: String(attempt.id || ''),
          state: scalarText(attempt.state),
          objectiveId: realId,
          objectiveTitle: title,
          goalTitle: o.goalTitle,
          questTitle: o.questTitle,
          skill: recordedSkill(attempt, result),
          sources: recordedSources(attempt, result, linked),
          evidenceBySource,
          at: scalarText(attempt.updated_at || attempt.created_at),
          citationsAvailable: true,
        });
      }
    }
    return {
      leader: grant.leader, available: true, error: null,
      objectives: objectives.map((o) => ({ id: o.id, title: o.title })),
      uploads, runs, partial,
    };
  }

  async function loadKnowledgeScoped(scopeParam) {
    const fallback = grants.length ? grants : [{ leader: primaryLeader, token: questToken }];
    if (scopeParam && scopeParam !== 'all' && !fallback.some((g) => g.leader === scopeParam)) {
      return {
        scope: scopeParam, scoped: Boolean(scopeParam),
        entries: [{
          leader: scopeParam, available: false, error: 'leader is not authorized on this board',
          objectives: [], uploads: [], runs: [], partial: [],
        }],
      };
    }
    const scope = scopeParam || (fallback.length > 1 ? 'all' : fallback[0].leader);
    const targets = scope === 'all' ? fallback : fallback.filter((g) => g.leader === scope);
    const entries = [];
    for (const grant of targets) {
      try {
        entries.push(await loadKnowledgeForGrant(grant));
      } catch (err) {
        if (!(err instanceof SnapshotError)) throw err;
        entries.push({
          leader: grant.leader, available: false, error: err.message,
          objectives: [], uploads: [], runs: [], partial: [],
        });
      }
    }
    return { scope, scoped: fallback.length > 1 || Boolean(scopeParam), entries };
  }

  // Snapshot-command mode carries no objective contexts or stored
  // results, so run citations are explicitly unavailable there;
  // uploaded sources recorded on snapshot objectives still show.
  async function loadKnowledgeSnapshotMode(searchParams) {
    const runParam = String(searchParams.get('run') || '');
    const scopeParam4 = searchParams.get('leader') ?? searchParams.get('scope') ?? null;
    let snapshot;
    try {
      snapshot = await loadSnapshot();
    } catch (err) {
      if (!(err instanceof SnapshotError)) throw err;
      return renderKnowledgePage([{
        leader: '', available: false, error: err.message,
        objectives: [], uploads: [], runs: [], partial: [],
      }], {
        grants, scope: scopeParam4 || 'all', params: searchParams,
        scoped: false, runParam, snapshotMode: true,
      });
    }
    const snapLeader = String(snapshot.leader || primaryLeader || '');
    const explicitLeader4 = scopeParam4 && scopeParam4 !== 'all' ? scopeParam4 : '';
    if (explicitLeader4 && explicitLeader4 !== snapLeader) {
      return renderKnowledgePage([{
        leader: explicitLeader4, available: false,
        error: 'leader is not authorized on this board',
        objectives: [], uploads: [], runs: [], partial: [],
      }], {
        grants, scope: explicitLeader4, params: searchParams,
        scoped: false, runParam, snapshotMode: true,
      });
    }
    const objectives = snapshotKnowledgeObjectives(snapshot);
    const uploads = [];
    const runs = [];
    for (const o of objectives) {
      const title = scalarText(o.raw.title || o.raw.label) || o.title;
      for (const u of sanitizeKnowledgeUploads(o.raw.extra)) {
        uploads.push({ ...u, objectiveId: o.id, objectiveTitle: title });
      }
      const runId = scalarText(o.raw.run || o.raw.extra?.run);
      if (runId) {
        runs.push({
          leader: snapLeader, runId, tabId: runId,
          key: scopedKey(snapLeader, runId),
          attemptId: '', state: scalarText(o.raw.signal_state),
          objectiveId: o.id, objectiveTitle: title,
          goalTitle: o.goalTitle, questTitle: o.questTitle,
          skill: '', sources: [], evidenceBySource: {},
          at: scalarText(o.raw.updated || o.raw.asked_at),
          citationsAvailable: false,
        });
      }
    }
    return renderKnowledgePage([{
      leader: snapLeader, available: true, error: null,
      objectives: objectives.map((o) => ({ id: o.id, title: o.title })),
      uploads,
      runs, partial: [],
    }], {
      grants, scope: scopeParam4 || snapLeader, params: searchParams,
      scoped: false, runParam, snapshotMode: true,
    });
  }

  // Scoped review read (tack.review.v1): the same grant resolution
  // as the board, one scoped board read per in-scope leader, plus
  // one scoped objective-context read per Finished objective for
  // its check evidence (with that grant's own token). A failed
  // leader degrades to an unavailable entry; a failed evidence
  // read degrades only that item, explicitly. Snapshot-command
  // mode reads the one snapshot and carries no context evidence.
  async function loadReviewScoped(scopeParam) {
    if (!questUrl) {
      try {
        const snapshot = await loadSnapshot();
        const leaderName = String(snapshot.leader || primaryLeader || '');
        // Snapshot-command mode serves ONE leader's snapshot: a
        // ?leader= filter naming anyone else must degrade to the
        // explicit unavailable state for the requested leader —
        // never render this snapshot under its actual leader as if
        // that were the requested scope (mirrors tack.goal.v1).
        if (scopeParam && scopeParam !== 'all' && scopeParam !== leaderName) {
          return {
            scope: scopeParam, scoped: true,
            entries: [{ leader: scopeParam, available: false, error: 'leader is not authorized on this board', snapshot: null, finishedEvidence: {} }],
          };
        }
        return {
          scope: leaderName, scoped: false,
          entries: [{ leader: leaderName, available: true, error: null, snapshot, finishedEvidence: {} }],
        };
      } catch (err) {
        if (!(err instanceof SnapshotError)) throw err;
        return {
          scope: scopeParam || 'all', scoped: false,
          entries: [{ leader: scopeParam || primaryLeader || '', available: false, error: err.message, snapshot: null, finishedEvidence: {} }],
        };
      }
    }
    const { scope, entries } = await loadScoped(scopeParam);
    const mapped = [];
    for (const entry of entries) {
      const leaderName = entry.leader;
      if (!entry.snapshot) {
        mapped.push({ leader: leaderName, available: false, error: entry.error || 'unavailable', snapshot: null, finishedEvidence: {} });
        continue;
      }
      const grant = grants.find((g) => g.leader === leaderName);
      const finishedEvidence = {};
      if (grant) {
        const model = journalModel(entry.snapshot);
        annotateBoardModel(model, entry.snapshot);
        const doneIds = [];
        const collectDone = (tasks) => {
          for (const t of tasks || []) {
            if ((t.done || boardStateOf(t) === 'done') && !doneIds.includes(String(t.id))) doneIds.push(String(t.id));
          }
        };
        for (const q of [...(model.quests || []), model.misc].filter(Boolean)) collectDone(q.tasks);
        for (const tasks of Object.values(model.goalTasks || {})) collectDone(tasks);
        // Every rendered Finished item gets its evidence read: a
        // cap here would leave later items silently evidence-less
        // while still rendering as complete. A failed read is an
        // explicit per-item error below, never a fabricated line.
        for (const objectiveId of doneIds) {
          const resp = await questScopedJson(
            grant,
            `/v1/leaders/${quoteRoutineLeader(leaderName)}/objectives/${quoteRoutineLeader(objectiveId)}/context`,
          );
          if (resp.status !== 200 || !resp.data || typeof resp.data !== 'object' || !resp.data.objective) {
            const detail = resp.error
              || (resp.data && typeof resp.data.message === 'string' ? resp.data.message : '')
              || `quest service objective request failed with HTTP ${resp.status}`;
            finishedEvidence[objectiveId] = { lines: [], error: detail };
            continue;
          }
          const objective = resp.data.objective;
          if (objective.leader && String(objective.leader) !== String(leaderName)) {
            finishedEvidence[objectiveId] = { lines: [], error: 'evidence belongs to another leader' };
            continue;
          }
          const inScope = (rec) => rec && typeof rec === 'object'
            && (!rec.leader || String(rec.leader) === String(leaderName));
          const lines = [];
          for (const ev of Array.isArray(resp.data.evidence) ? resp.data.evidence : []) {
            if (!inScope(ev)) continue;
            const bodyText = scalarText(ev.body) || scalarText(ev.text) || scalarText(ev.detail);
            if (bodyText) lines.push(bodyText);
          }
          for (const grade of Array.isArray(resp.data.grades) ? resp.data.grades : []) {
            if (!inScope(grade)) continue;
            const detail = scalarText(grade.detail);
            if (detail) lines.push(detail);
          }
          // Show EVERY recorded evidence/grade line: slicing here
          // (the old first-five cap) silently presented partial
          // evidence as complete, with no omission marker.
          finishedEvidence[objectiveId] = { lines, error: null };
        }
      }
      mapped.push({ leader: leaderName, available: true, error: null, snapshot: entry.snapshot, finishedEvidence });
    }
    return { scope, scoped: grants.length > 1 || Boolean(scopeParam), entries: mapped };
  }

  // Scoped leaders read (tack.leaders.v1): the same grant
  // resolution as the board, one scoped board read per in-scope
  // leader (plus its routines read) with that leader's own
  // token. A failed leader degrades to an unavailable card —
  // never another scope's project. Snapshot-command mode reads
  // the one snapshot and carries no routines read, so the card's
  // routines absence is explicit; a ?leader= filter naming
  // anyone else degrades to the explicit unavailable card for
  // the requested leader (mirrors tack.review.v1).
  async function loadLeadersScoped(scopeParam) {
    if (!questUrl) {
      try {
        const snapshot = await loadSnapshot();
        const leaderName = String(snapshot.leader || primaryLeader || '');
        if (scopeParam && scopeParam !== 'all' && scopeParam !== leaderName) {
          return {
            scope: scopeParam, scoped: true,
            entries: [{ leader: scopeParam, snapshot: null, error: 'leader is not authorized on this board', routines: [], routinesError: null }],
          };
        }
        return {
          scope: leaderName, scoped: false,
          entries: [{ leader: leaderName, snapshot, error: null, routines: [], routinesError: 'not read in snapshot mode' }],
        };
      } catch (err) {
        if (!(err instanceof SnapshotError)) throw err;
        return {
          scope: scopeParam || 'all', scoped: false,
          entries: [{ leader: scopeParam || primaryLeader || '', snapshot: null, error: err.message, routines: [], routinesError: null }],
        };
      }
    }
    const { scope, entries } = await loadScoped(scopeParam);
    return { scope, scoped: grants.length > 1 || Boolean(scopeParam), entries };
  }

  // One audited review decision (tack.review.v1): answer, change
  // or defer an ask through the owner's scoped objective
  // answer/ask operations with the grant's own token and the
  // client's Idempotency-Key forwarded. When the form pins the
  // ask it was rendered for (expectedAsk wording plus
  // expectedAskedAt, the recorded instant that ask instance was
  // raised, plus expectedAskVersion, the objective version at
  // render time), the objective is re-read first and a changed
  // instance refuses definitively (stale_ask) before any write, so
  // a stale decision cannot modify a new ask — including a new ask
  // that repeats the old one's wording, whose asked_at may even
  // collide with the old stamp when both land in one wall-clock
  // second (asked_at has whole-second precision). The version pin
  // is what changes for every ask instance: the repository bumps
  // the objective version on every persisted write, so any re-ask
  // moves it, and a pinned version that no longer matches refuses
  // before If-Match can borrow the new objective's version.
  // Resolves {status, payload}; only successes are recorded for
  // idempotent replay.
  async function writeReviewDecision({ grant, objectiveId, mode, text, expectedAsk = '', expectedAskedAt = '', expectedAskVersion = '', idempotencyKey }) {
    const replayKey = `${grant.leader}::${objectiveId}::${mode}::${idempotencyKey}`;
    const recorded = reviewActionResults.get(replayKey);
    if (recorded) return { status: recorded.status, payload: recorded.payload, replay: true };
    const fail = (status, error, definitive, extra = {}) => ({
      status, payload: { ok: false, definitive, error, ...extra },
    });
    // Always re-read first: the owner API requires If-Match with
    // the objective's current version, and a pinned ask gets the
    // stale guard against the same read. Any failure here stops
    // before the write, so the refusal is definitive (retryable).
    let currentVersion = null;
    {
      const ctxResp = await questScopedJson(
        grant,
        `/v1/leaders/${quoteRoutineLeader(grant.leader)}/objectives/${quoteRoutineLeader(objectiveId)}/context`,
      );
      if (ctxResp.status === 404) {
        return fail(409, 'this objective no longer exists — reload review', true, { code: 'stale_ask', field: 'objective' });
      }
      if (ctxResp.status !== 200 || !ctxResp.data || typeof ctxResp.data !== 'object'
        || !ctxResp.data.objective || typeof ctxResp.data.objective !== 'object') {
        const detail = ctxResp.error
          || (ctxResp.data && typeof ctxResp.data.message === 'string' ? ctxResp.data.message : '')
          || `quest service objective request failed with HTTP ${ctxResp.status}`;
        return fail(502, `could not verify the current ask before writing: ${detail}`, true, { code: 'stale_ask', field: 'objective' });
      }
      const current = ctxResp.data.objective;
      if (current.leader && String(current.leader) !== String(grant.leader)) {
        return fail(403, 'objective belongs to another leader', true, { code: 'forbidden', field: 'leader' });
      }
      if (expectedAsk && (current.ask ?? null) !== expectedAsk) {
        return fail(409, 'this ask has changed — reload review for the current ask', true, { code: 'stale_ask', field: 'ask' });
      }
      // Instance pin: identical wording re-asked later is a NEW ask.
      // The ask endpoints stamp asked_at on every (re-)ask, so a
      // pinned stamp that no longer matches the record's stamp
      // refuses stale_ask even when the wording still matches.
      // But asked_at has whole-second precision: a re-ask inside
      // the same wall-clock second carries the SAME stamp, so the
      // stamp check above can pass for a stale form — and If-Match
      // below must then never carry the new objective version
      // forward for the old form's decision. The version pin is
      // the value that changes for every ask instance (the
      // repository bumps the objective version on every persisted
      // write, answer and re-ask included): a pinned version that
      // no longer matches refuses stale_ask here, fail-closed,
      // before any write. A pinned stamp/version the current
      // record cannot produce (none recorded) fails closed the
      // same way. Forms rendered from records carrying no stamp
      // or version send no pin and keep the wording-only check.
      if (expectedAskedAt && askStampOf(current) !== String(expectedAskedAt)) {
        return fail(409, 'this ask has changed — reload review for the current ask', true, { code: 'stale_ask', field: 'ask' });
      }
      if (expectedAskVersion && askVersionOf(current) !== String(expectedAskVersion)) {
        return fail(409, 'this ask has changed — reload review for the current ask', true, { code: 'stale_ask', field: 'ask' });
      }
      if (current.version !== null && current.version !== undefined) currentVersion = current.version;
    }
    const upstreamPath = mode === 'change'
      ? `/objectives/${quoteRoutineLeader(objectiveId)}/ask`
      : `/objectives/${quoteRoutineLeader(objectiveId)}/answer`;
    const upstreamBody = mode === 'change'
      ? { ask: text }
      : mode === 'defer' ? { body: text, deferred: true } : { body: text };
    let upstream;
    try {
      upstream = await questRoutineWrite(grant, upstreamPath, upstreamBody, { idempotencyKey, ifMatch: currentVersion });
    } catch (exc) {
      return fail(502, `review request failed: ${exc?.message ?? exc}`, false);
    }
    if ((upstream.status === 200 || upstream.status === 201) && upstream.body && typeof upstream.body === 'object') {
      const payload = {
        ok: true,
        review: {
          mode, leader: grant.leader, objective_id: objectiveId,
          ...(typeof upstream.body.id === 'string' ? { id: upstream.body.id } : {}),
        },
      };
      if (reviewActionResults.size >= 512) {
        reviewActionResults.delete(reviewActionResults.keys().next().value);
      }
      reviewActionResults.set(replayKey, { status: upstream.status, payload });
      return { status: upstream.status, payload };
    }
    if (upstream.status >= 400 && upstream.status < 500 && upstream.body && typeof upstream.body.message === 'string') {
      return fail(upstream.status, upstream.body.message, true, {
        code: upstream.body.code || 'refused', field: upstream.body.field ?? null,
      });
    }
    return fail(502, `review request failed with HTTP ${upstream.status}`, false);
  }

  // One audited tools write through the owner's signals API
  // (PUT /v1/signals/{kind}/{key}). Resolves {status, body};
  // rejects on transport failure so the caller can answer
  // definitive:false (the write may have committed).
  async function questSignalWrite(grant, kind, key, body, { idempotencyKey = null } = {}) {
    const url = `${String(questUrl).replace(/\/+$/, '')}/v1/signals/${encodeURIComponent(kind)}/${quoteRoutineLeader(key)}`;
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
    if (grant.token) headers.Authorization = `Bearer ${grant.token}`;
    if (idempotencyKey) headers['Idempotency-Key'] = String(idempotencyKey);
    const resp = await fetch(url, {
      method: 'PUT', headers, redirect: 'error',
      body: JSON.stringify(body ?? {}),
      signal: AbortSignal.timeout(questTimeout * 1000),
    });
    let parsed = null;
    try { parsed = JSON.parse(await resp.text()); } catch { parsed = null; }
    return { status: resp.status, body: parsed };
  }

  // Scoped skills read (tack.skills.v1): the same grant
  // resolution as the board, one GET
  // /v1/leaders/{l}/skills per in-scope leader with that
  // leader's own token. A failed read degrades that leader to
  // an unavailable entry — never another scope's skills.
  async function loadSkillsScoped(scopeParam) {
    const fallback = grants.length ? grants : [{ leader: primaryLeader, token: questToken }];
    if (scopeParam && scopeParam !== 'all' && !fallback.some((g) => g.leader === scopeParam)) {
      return {
        scope: scopeParam, scoped: Boolean(scopeParam),
        entries: [{ leader: scopeParam, available: false, error: 'leader is not authorized on this board', groups: [], skills: [] }],
      };
    }
    const scope = scopeParam || (fallback.length > 1 ? 'all' : fallback[0].leader);
    const targets = scope === 'all' ? fallback : fallback.filter((g) => g.leader === scope);
    const entries = [];
    for (const grant of targets) {
      const { groups, skills, error } = await fetchQuestSkills(questUrl, grant, questTimeout);
      if (error) {
        entries.push({ leader: grant.leader, available: false, error, groups: [], skills: [] });
      } else {
        entries.push({ leader: grant.leader, available: true, error: null, groups, skills });
      }
    }
    return { scope, scoped: fallback.length > 1 || Boolean(scopeParam), entries };
  }


  // One audited routines write through the owner's operations.
  // Resolves {status, body}; rejects on transport failure so the
  // caller can answer definitive:false (the write may have
  // committed) instead of inviting a blind replay.
  async function questRoutineWrite(grant, routinePath, body, { idempotencyKey = null, ifMatch = null } = {}) {
    const url = `${String(questUrl).replace(/\/+$/, '')}/v1/leaders/${quoteRoutineLeader(grant.leader)}${routinePath}`;
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
    if (grant.token) headers.Authorization = `Bearer ${grant.token}`;
    if (idempotencyKey) headers['Idempotency-Key'] = String(idempotencyKey);
    if (ifMatch !== null && ifMatch !== undefined && ifMatch !== '') headers['If-Match'] = String(ifMatch);
    const resp = await fetch(url, {
      method: 'POST', headers, redirect: 'error',
      body: JSON.stringify(body ?? {}),
      signal: AbortSignal.timeout(questTimeout * 1000),
    });
    let parsed = null;
    try { parsed = JSON.parse(await resp.text()); } catch { parsed = null; }
    return { status: resp.status, body: parsed };
  }

  async function readJsonObject(req) {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString('utf8').trim();
    if (!text) return {};
    const parsed = JSON.parse(text);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('body must be a JSON object');
    }
    return parsed;
  }

  const server = createServer(async (req, res) => {
    const send = (status, body, contentType = 'text/plain; charset=utf-8', extraHeaders = {}) => {
      const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
      res.writeHead(status, {
        'Content-Type': contentType,
        'Content-Length': buf.length,
        Server: `quest-board/${version}`,
        ...extraHeaders,
      });
      res.end(buf);
    };

    try {
      // Raw path, exactly as sent: routing must not normalize dot
      // segments away (a request for /actions/Hold/../x is a 404,
      // not a valid action named x). Only the query is parsed.
      const rawUrl = String(req.url ?? '');
      const path = rawUrl.split('?', 1)[0];
      const queryIndex = rawUrl.indexOf('?');
      const searchParams = new URLSearchParams(queryIndex >= 0 ? rawUrl.slice(queryIndex + 1) : '');
      // tack.scope.v1 filter: ?leader=<id|all> (alias ?scope=).
      // Absent means the legacy/default scope (see routing below).
      const scopeParam = searchParams.get('leader') ?? searchParams.get('scope') ?? null;
      const method = req.method ?? 'GET';

      if (method === 'GET') {
        if (path === '/healthz') {
          send(200, pyJsonDumps({ ok: true, version }), 'application/json');
          return;
        }
        if (path.startsWith('/assets/')) {
          const name = path.slice('/assets/'.length);
          if (name in ASSETS) {
            try {
              const data = readFileSync(resolve(assetsDir, name));
              send(200, data, ASSETS[name], { 'Cache-Control': ASSET_CACHE[name] || 'no-cache' });
            } catch {
              send(404, 'not found');
            }
          } else {
            send(404, 'not found');
          }
          return;
        }
        if (path === '/' || path === '/tack' || path === '/journal' || path === '/snapshot.json' || path === '/routines' || path === '/goal' || path === '/objective' || path === '/tools' || path === '/knowledge' || path === '/review' || path === '/leaders' || path === '/skills') {
          // Knowledge (tack.knowledge.v1) rides the Tack shell:
          // scoped per-grant reads only (see loadKnowledgeScoped).
          // Snapshot-command mode renders uploaded sources with
          // run citations explicitly unavailable. Review
          // (tack.review.v1) likewise rides the Tack shell: Needs
          // you beside Stuck and Finished, scoped reads per grant
          // (see loadReviewScoped). Leaders (tack.leaders.v1) rides
          // the Tack shell: switch projects from project cards,
          // scoped reads per grant (see loadLeadersScoped).
          if (path === '/knowledge') {
            if (!tackEnabled) {
              send(404, 'not found');
              return;
            }
            const knowledgeHeaders = {
              'Cache-Control': 'no-store',
              'X-Tack-Contract': TACK_CONTRACT,
              'X-Tack-Knowledge': TACK_KNOWLEDGE_CONTRACT,
            };
            const runParam2 = String(searchParams.get('run') || '');
            if (!questUrl) {
              if (grants.length > 1) knowledgeHeaders['X-Tack-Scope'] = TACK_SCOPE_CONTRACT;
              send(200, await loadKnowledgeSnapshotMode(searchParams), 'text/html; charset=utf-8', knowledgeHeaders);
              return;
            }
            const loaded2 = await loadKnowledgeScoped(scopeParam);
            if (loaded2.scoped) knowledgeHeaders['X-Tack-Scope'] = TACK_SCOPE_CONTRACT;
            send(200, renderKnowledgePage(loaded2.entries, {
              grants, scope: loaded2.scope, params: searchParams,
              scoped: loaded2.scoped, runParam: runParam2,
            }), 'text/html; charset=utf-8', knowledgeHeaders);
            return;
          }
          if (path === '/leaders') {
            if (!tackEnabled) {
              send(404, 'not found');
              return;
            }
            const leadersHeaders = {
              'Cache-Control': 'no-store',
              'X-Tack-Contract': TACK_CONTRACT,
              'X-Tack-Leaders': TACK_LEADERS_CONTRACT,
            };
            const loaded = await loadLeadersScoped(scopeParam);
            if (loaded.scoped) leadersHeaders['X-Tack-Scope'] = TACK_SCOPE_CONTRACT;
            send(200, renderLeadersPage(loaded.entries, {
              grants, scope: loaded.scope, params: searchParams, scoped: loaded.scoped,
            }), 'text/html; charset=utf-8', leadersHeaders);
            return;
          }
          // Review (tack.review.v1) rides the Tack shell: Needs you
          // beside Stuck and Finished, scoped reads per grant (see
          // loadReviewScoped).
          if (path === '/review') {
            if (!tackEnabled) {
              send(404, 'not found');
              return;
            }
            const reviewHeaders = {
              'Cache-Control': 'no-store',
              'X-Tack-Contract': TACK_CONTRACT,
              'X-Tack-Review': TACK_REVIEW_CONTRACT,
            };
            const loaded = await loadReviewScoped(scopeParam);
            if (loaded.scoped) reviewHeaders['X-Tack-Scope'] = TACK_SCOPE_CONTRACT;
            send(200, renderReviewPage(loaded.entries, {
              grants, scope: loaded.scope, params: searchParams, scoped: loaded.scoped,
            }), 'text/html; charset=utf-8', reviewHeaders);
            return;
          }
          // Tools & connections (tack.tools.v1) rides the Tack
          // shell like Routines: only with --tack and a live quest
          // service to read scoped readiness from.
          if (path === '/tools') {
            if (!tackEnabled) {
              send(404, 'not found');
              return;
            }
            const toolsHeaders = {
              'Cache-Control': 'no-store',
              'X-Tack-Contract': TACK_CONTRACT,
              'X-Tack-Tools': TACK_TOOLS_CONTRACT,
            };
            if (!questUrl) {
              send(502, 'quest board unavailable: tools need the quest service', 'text/plain; charset=utf-8', toolsHeaders);
              return;
            }
            const loaded = await loadToolsScoped(scopeParam);
            if (loaded.scoped) toolsHeaders['X-Tack-Scope'] = TACK_SCOPE_CONTRACT;
            send(200, renderToolsPage(loaded.entries, {
              grants, scope: loaded.scope, params: searchParams, scoped: loaded.scoped,
            }), 'text/html; charset=utf-8', toolsHeaders);
            return;
          }
          // Skills (tack.skills.v1) rides the Tack shell like
          // Routines: it exists only with --tack and a live quest
          // service to read scoped skills from.
          if (path === '/skills') {
            if (!tackEnabled) {
              send(404, 'not found');
              return;
            }
            const skillHeaders = {
              'Cache-Control': 'no-store',
              'X-Tack-Contract': TACK_CONTRACT,
              'X-Tack-Skills': TACK_SKILLS_CONTRACT,
            };
            if (!questUrl) {
              send(502, 'quest board unavailable: skills need the quest service', 'text/plain; charset=utf-8', skillHeaders);
              return;
            }
            const loaded = await loadSkillsScoped(scopeParam);
            if (loaded.scoped) skillHeaders['X-Tack-Scope'] = TACK_SCOPE_CONTRACT;
            send(200, renderSkillsPage(loaded.entries, {
              grants, scope: loaded.scope, params: searchParams, scoped: loaded.scoped,
            }), 'text/html; charset=utf-8', skillHeaders);
            return;
          }
          // Routines (tack.routine.v1) rides the Tack shell: it
          // exists only with --tack and a live quest service to
          // read scoped routines from.
          if (path === '/routines') {
            if (!tackEnabled) {
              send(404, 'not found');
              return;
            }
            const routineHeaders = {
              'Cache-Control': 'no-store',
              'X-Tack-Contract': TACK_CONTRACT,
              'X-Tack-Routine': TACK_ROUTINE_CONTRACT,
            };
            if (!questUrl) {
              send(502, 'quest board unavailable: routines need the quest service', 'text/plain; charset=utf-8', routineHeaders);
              return;
            }
            const triggerParam = searchParams.get('trigger') || 'all';
            const loaded = await loadRoutinesScoped(scopeParam);
            if (loaded.scoped) routineHeaders['X-Tack-Scope'] = TACK_SCOPE_CONTRACT;
            send(200, renderRoutinesPage(loaded.entries, {
              grants, scope: loaded.scope, params: searchParams,
              triggerFilter: triggerParam, scoped: loaded.scoped,
            }), 'text/html; charset=utf-8', routineHeaders);
            return;
          }
          // Goal page (tack.goal.v1): Tack only, one scoped
          // server-side read per load (see loadGoalData).
          if (path === '/goal') {
            if (!tackEnabled) {
              send(404, 'not found');
              return;
            }
            const goalHeaders = {
              'Cache-Control': 'no-store',
              'X-Tack-Contract': TACK_CONTRACT,
              'X-Tack-Goal': TACK_GOAL_CONTRACT,
            };
            if (grants.length > 1) goalHeaders['X-Tack-Scope'] = TACK_SCOPE_CONTRACT;
            send(200, await loadGoalData(searchParams), 'text/html; charset=utf-8', goalHeaders);
            return;
          }
          // Objective inspector (tack.run.v1): Tack only, scoped
          // objective-context + run-result reads per load (see
          // loadObjectiveData).
          if (path === '/objective') {
            if (!tackEnabled) {
              send(404, 'not found');
              return;
            }
            const runHeaders = {
              'Cache-Control': 'no-store',
              'X-Tack-Contract': TACK_CONTRACT,
              'X-Tack-Run': TACK_RUN_CONTRACT,
            };
            if (grants.length > 1) runHeaders['X-Tack-Scope'] = TACK_SCOPE_CONTRACT;
            send(200, await loadObjectiveData(searchParams), 'text/html; charset=utf-8', runHeaders);
            return;
          }
          // Route slots: the Tack shell exists only when enabled
          // (--tack); without it /tack stays unavailable and /
          // remains the standalone journal exactly as before.
          // /journal always serves the journal page.
          const isTackPage = path === '/tack' || (tackEnabled && path === '/');
          if (path === '/tack' && !tackEnabled) {
            send(404, 'not found');
            return;
          }
          // Scoped reads (tack.scope.v1): with multiple configured
          // grants — or an explicit ?leader= filter — reads stay
          // server-side per grant. The journal serves the single
          // scoped (or primary) leader; the Tack board serves the
          // shared scoped model. Failures degrade per leader to an
          // unavailable section instead of another scope's data.
          if (questUrl && (grants.length > 1 || scopeParam)) {
            if (path === '/journal' || (path === '/' && !isTackPage)) {
              // The Journal serves ONE leader. From All leaders
              // the selected project is only in the #quest=
              // fragment (which never reaches the server), so
              // tack.js also carries it as ?quest=<leader>::<id>;
              // route that leader here instead of always falling
              // back to the primary leader — otherwise Jin's
              // selection would open Mara's journal and the
              // back-link would be rewritten to Mara's quest.
              // An explicit single-leader scope still wins; an
              // unconfigured selected leader fails closed below.
              const questParam = searchParams.get('quest') || '';
              const questLeader = questParam.includes('::')
                ? questParam.slice(0, questParam.indexOf('::'))
                : '';
              const targetLeader = (scopeParam && scopeParam !== 'all')
                ? scopeParam
                : (questLeader || primaryLeader);
              const grant = grants.find((g) => g.leader === targetLeader);
              if (!grant) {
                send(502, `quest board unavailable: leader is not authorized on this board`);
                return;
              }
              let scopedSnapshot;
              try {
                scopedSnapshot = await loadSnapshotFor(grant);
              } catch (err) {
                if (!(err instanceof SnapshotError)) throw err;
                send(502, `quest board unavailable: ${err.message}`);
                return;
              }
              const jHeaders = { 'Cache-Control': 'no-store' };
              const jRevision = scopedSnapshot.revision;
              if ((typeof jRevision === 'number' && Number.isInteger(jRevision)) || typeof jRevision === 'bigint') {
                jHeaders.ETag = `"${jRevision}"`;
              }
              const backParams = new URLSearchParams(searchParams);
              backParams.delete('scope');
              // The selection rides back as the #quest= fragment
              // (board.js syncs it from the shown quest); the
              // routing-only quest query param is not part of
              // the board URL.
              backParams.delete('quest');
              backParams.set('leader', scopeParam || 'all');
              const backHref = `/tack?${backParams.toString()}`;
              send(200, renderPage(scopedSnapshot, { backHref, backLeader: targetLeader }), 'text/html; charset=utf-8', jHeaders);
              return;
            }
            const { scope, entries } = await loadScoped(scopeParam);
            const scopedHeaders = {
              'Cache-Control': 'no-store',
              'X-Tack-Contract': TACK_CONTRACT,
              'X-Tack-Scope': TACK_SCOPE_CONTRACT,
              'X-Tack-Board': TACK_BOARD_CONTRACT,
            };
            if (path === '/snapshot.json') {
              if (scope !== 'all') {
                const entry = entries[0];
                if (!entry || !entry.snapshot) {
                  send(502, `quest board unavailable: ${entry?.error || 'unavailable'}`, 'text/plain; charset=utf-8', scopedHeaders);
                  return;
                }
                const revision = entry.snapshot.revision;
                if ((typeof revision === 'number' && Number.isInteger(revision)) || typeof revision === 'bigint') {
                  scopedHeaders.ETag = `"${revision}"`;
                }
                send(200, pyJsonDumps(entry.snapshot), 'application/json', scopedHeaders);
                return;
              }
              send(200, pyJsonDumps({
                contract: TACK_SCOPE_CONTRACT,
                scope,
                leaders: entries.map((e) => (e.snapshot
                  ? { leader: e.leader, available: true, revision: e.snapshot.revision ?? null, snapshot: e.snapshot }
                  : { leader: e.leader, available: false, error: e.error })),
              }), 'application/json', scopedHeaders);
              return;
            }
            const availableEntries = entries.filter((e) => e.snapshot);
            if (scope !== 'all' && availableEntries.length === 1) {
              const revision = availableEntries[0].snapshot.revision;
              if ((typeof revision === 'number' && Number.isInteger(revision)) || typeof revision === 'bigint') {
                scopedHeaders.ETag = `"${revision}"`;
              }
            }
            send(200, renderScopedTackPage(scopedModel(entries, scope), { grants, params: searchParams }), 'text/html; charset=utf-8', scopedHeaders);
            return;
          }
          let snapshot;
          try {
            snapshot = await loadSnapshot();
          } catch (err) {
            if (!(err instanceof SnapshotError)) throw err;
            const label = questUrl ? 'quest board unavailable' : 'snapshot unavailable';
            send(502, `${label}: ${err.message}`);
            return;
          }
          const headers = {};
          const revision = snapshot.revision;
          if ((typeof revision === 'number' && Number.isInteger(revision)) || typeof revision === 'bigint') {
            headers.ETag = `"${revision}"`;
          }
          if (questUrl) headers['Cache-Control'] = 'no-store';
          if (path === '/snapshot.json') {
            send(200, pyJsonDumps(snapshot), 'application/json', headers);
          } else if (isTackPage) {
            headers['X-Tack-Contract'] = TACK_CONTRACT;
            headers['X-Tack-Board'] = TACK_BOARD_CONTRACT;
            if (questUrl) {
              // Live mode reads routines fresh per request (one
              // scoped read, nothing cached), like the board itself.
              const grant = grants[0] || { leader: primaryLeader, token: questToken };
              const { items: routines, error: routinesError } = await fetchRoutinesFor(grant);
              send(200, renderTackPage(snapshot, { routines, routinesError }), 'text/html; charset=utf-8', headers);
            } else {
              send(200, tackPageFor(snapshot), 'text/html; charset=utf-8', headers);
            }
          } else {
            send(200, pageFor(snapshot), 'text/html; charset=utf-8', headers);
          }
          return;
        }
        send(404, 'not found');
        return;
      }

      if (method === 'POST') {
        // Routines writes (tack.routine.v1), Tack only: preview
        // is pure (no quest-service call, writes nothing);
        // create/pause/resume/fire proxy server-side through
        // the owner's /v1/leaders/{l}/routines operations with
        // the scoped grant's own token and the client's
        // Idempotency-Key forwarded, so a duplicate submission
        // replays upstream instead of firing twice. Failures
        // are structured like action failures: a 4xx refusal
        // with the service's {code,message,field} is
        // definitive (safe explicit retry, draft kept); a
        // transport/5xx outcome is definitive:false (check
        // status first, never blind-replay).
        const skillAction = /^\/skills\/([^/]+)\/(adopt|undo)$/.exec(path);
        if (tackEnabled && (path === '/skills/preview' || path === '/skills/import' || skillAction)) {
          const sendSkillError = (status, error, definitive, extra = {}) => {
            send(status, pyJsonDumps({ ok: false, definitive, error, ...extra }), 'application/json');
          };
          let payload;
          try {
            payload = await readJsonObject(req);
          } catch (exc) {
            sendSkillError(400, `bad skills body: ${exc?.message ?? exc}`, true);
            return;
          }
          if (path === '/skills/preview') {
            const { errors, preview } = previewSkillImport(payload, { grants });
            if (errors.length) {
              sendSkillError(422, errors[0].message, true, { code: 'validation_failed', errors });
            } else {
              send(200, pyJsonDumps({ ok: true, preview }), 'application/json');
            }
            return;
          }
          if (!questUrl) {
            sendSkillError(501, 'no quest service configured', true);
            return;
          }
          const leaderName = String(payload.leader || '');
          const grant = grants.find((g) => g.leader === leaderName);
          if (!grant) {
            sendSkillError(403, 'leader is not authorized on this board', true, { code: 'forbidden', field: 'leader' });
            return;
          }
          const idempotencyKey = req.headers['idempotency-key'] || payload.idempotency_key || randomUUID();
          const writeSkillAndMap = async (skillPath, body, { ifMatch = null } = {}) => {
            let upstream;
            try {
              upstream = await questRoutineWrite(grant, skillPath, body, { idempotencyKey, ifMatch });
            } catch (exc) {
              sendSkillError(502, `skill request failed: ${exc?.message ?? exc}`, false);
              return;
            }
            if ((upstream.status === 200 || upstream.status === 201) && upstream.body && typeof upstream.body === 'object') {
              send(upstream.status, pyJsonDumps({ ok: true, skill: upstream.body.skill ?? upstream.body }), 'application/json');
              return;
            }
            if (upstream.status >= 400 && upstream.status < 500 && upstream.body && typeof upstream.body.message === 'string') {
              sendSkillError(upstream.status, upstream.body.message, true, {
                code: upstream.body.code || 'refused', field: upstream.body.field ?? null,
              });
              return;
            }
            sendSkillError(502, `skill request failed with HTTP ${upstream.status}`, false);
          };
          if (path === '/skills/import') {
            const { errors, preview } = previewSkillImport(payload, { grants: [grant] });
            if (errors.length) {
              sendSkillError(422, errors[0].message, true, { code: 'validation_failed', errors });
              return;
            }
            await writeSkillAndMap('/skills/import', buildSkillImportBody(preview));
            return;
          }
          const skillId = decodeURIComponent(skillAction[1]);
          const verb = skillAction[2];
          if (!ROUTINE_ID_RE.test(skillId)) {
            sendSkillError(422, `invalid skill id ${JSON.stringify(skillId)}`, true, { code: 'validation_failed', field: 'id' });
            return;
          }
          const writeBody = verb === 'adopt' ? { version: payload.version } : {};
          await writeSkillAndMap(
            `/skills/${quoteRoutineLeader(skillId)}/${verb}`, writeBody,
            { ifMatch: payload.version },
          );
          return;
        }
        // Tools writes (tack.tools.v1), Tack only: disconnect and
        // reconnect proxy server-side through the owner's
        // PUT /v1/signals/client-cap/{tool} with the scoped
        // grant's own token and the client's Idempotency-Key
        // forwarded, so a duplicate submission replays upstream
        // instead of writing twice. Disconnect caps the tool at
        // the service (its actions are held there too);
        // reconnect writes a ready, uncapped signal. Failures are
        // structured like routine failures: a 4xx refusal with
        // the service's {code,message,field} is definitive (safe
        // explicit retry); a transport/5xx outcome is
        // definitive:false (check status first, never replay).
        // The response carries only the tool id and resulting
        // state — never the upstream signal body or a credential.
        // Knowledge ingest (tack.knowledge.v1), Tack only:
        // registering a local file under a chosen objective is an
        // audited write through the owner's objective update with
        // the scoped grant's own token, the client's
        // Idempotency-Key forwarded and the objective's current
        // version as If-Match, so a duplicate submission replays
        // upstream instead of registering twice and a lost race is
        // re-read and retried against the fresh version (the owner
        // enforces If-Match inside its transaction, so the loser
        // can never overwrite the winner's registration).
        // Only the file name and size are ever written — the file
        // content stays on the owner's machine. Failures are
        // structured like the other write routes: a board-side
        // validation refusal or an upstream 4xx is definitive (the
        // write certainly did not commit, safe explicit retry,
        // draft kept client-side); a transport/5xx outcome during
        // the write itself is definitive:false (check status
        // first, never blind-replay). A name already registered
        // for this leader replies replayed without writing, so
        // counts (derived from committed reads) cannot inflate.
        if (tackEnabled && path === '/knowledge/ingest') {
          const sendKnowledgeError = (status, error, definitive, extra = {}) => {
            send(status, pyJsonDumps({ ok: false, definitive, error, ...extra }), 'application/json');
          };
          let payload;
          try {
            payload = await readJsonObject(req);
          } catch (exc) {
            sendKnowledgeError(400, `bad knowledge body: ${exc?.message ?? exc}`, true);
            return;
          }
          if (!questUrl) {
            sendKnowledgeError(501, 'no quest service configured', true);
            return;
          }
          const leaderName2 = String(payload.leader || '');
          const grant2 = grants.find((g) => g.leader === leaderName2);
          if (!grant2) {
            sendKnowledgeError(403, 'leader is not authorized on this board', true, { code: 'forbidden', field: 'leader' });
            return;
          }
          const filename = String(payload.filename ?? '').trim();
          if (!filename || filename.length > 255 || /[\/\\\u0000-\u001f\u007f]/.test(filename)
            || filename === '.' || filename === '..') {
            sendKnowledgeError(422, 'choose a local file with a plain file name', true, { code: 'validation_failed', field: 'filename' });
            return;
          }
          const sizeRaw = payload.size === undefined || payload.size === null ? 0 : Number(payload.size);
          if (!Number.isFinite(sizeRaw) || sizeRaw < 0 || !Number.isInteger(sizeRaw)) {
            sendKnowledgeError(422, 'file size must be a non-negative whole number', true, { code: 'validation_failed', field: 'size' });
            return;
          }
          if (sizeRaw > KNOWLEDGE_UPLOAD_MAX_BYTES) {
            sendKnowledgeError(422, `file is too large to register (over ${KNOWLEDGE_UPLOAD_MAX_BYTES} bytes)`, true, { code: 'validation_failed', field: 'size' });
            return;
          }
          const objectiveSel2 = parseGoalSelection(String(payload.objective_id || payload.objective || ''));
          if (!objectiveSel2.id) {
            sendKnowledgeError(422, 'choose the objective this source belongs to', true, { code: 'validation_failed', field: 'objective_id' });
            return;
          }
          if (objectiveSel2.leader && objectiveSel2.leader !== grant2.leader) {
            sendKnowledgeError(422, 'objective belongs to another leader', true, { code: 'validation_failed', field: 'objective_id' });
            return;
          }
          // Resolve and read the objective with this grant before
          // any write: a read failure here has written nothing, so
          // it is definitive (safe explicit retry after refresh).
          let snapshot2;
          try {
            snapshot2 = await loadSnapshotFor(grant2);
          } catch (err) {
            if (!(err instanceof SnapshotError)) throw err;
            sendKnowledgeError(502, `knowledge ingest failed: could not read the leader's board: ${err.message}`, true);
            return;
          }
          const hit2 = findObjectiveInSnapshot(snapshot2, objectiveSel2.id);
          const wantedId = hit2 ? String(hit2.raw.id) : objectiveSel2.id;
          const idempotencyKeyBase = req.headers['idempotency-key'] || payload.idempotency_key || randomUUID();
          // Registering uploads is a read-modify-write of the
          // objective's knowledge_uploads array under If-Match, and
          // the owner now enforces that expectation inside its
          // transaction — so a lost race is a version_conflict, never
          // a silent overwrite. On that conflict, re-read the
          // objective and rebuild the merged array from the fresh
          // state (a concurrent registration of the same name simply
          // replays at the top of the next pass) under a fresh
          // idempotency key for the changed body, bounded so a
          // persistent conflict still surfaces as the definitive
          // refusal below. Registrations are therefore effectively
          // serialized per objective: each success carries every
          // registration committed before it.
          for (let attempt = 0; ; attempt += 1) {
          const ctxResp2 = await questScopedJson(
            grant2,
            `/v1/leaders/${quoteRoutineLeader(grant2.leader)}/objectives/${quoteRoutineLeader(wantedId)}/context`,
          );
          if (ctxResp2.status === 404) {
            sendKnowledgeError(404, `objective ${wantedId} was not found for this leader`, true, { code: 'not_found', field: 'objective_id' });
            return;
          }
          if (ctxResp2.status !== 200 || !ctxResp2.data || typeof ctxResp2.data !== 'object'
            || !ctxResp2.data.objective || typeof ctxResp2.data.objective !== 'object') {
            const detail2 = ctxResp2.error
              || (ctxResp2.data && typeof ctxResp2.data.message === 'string' ? ctxResp2.data.message : '')
              || `quest service objective request failed with HTTP ${ctxResp2.status}`;
            sendKnowledgeError(502, `knowledge ingest failed: ${detail2}`, true);
            return;
          }
          const objective2 = ctxResp2.data.objective;
          if (objective2.leader && String(objective2.leader) !== String(grant2.leader)) {
            sendKnowledgeError(422, 'objective belongs to another leader', true, { code: 'validation_failed', field: 'objective_id' });
            return;
          }
          const realId2 = String(objective2.id || wantedId);
          const existingUploads = sanitizeKnowledgeUploads(objective2.extra);
          const already = existingUploads.find((u) => u.name === filename);
          if (already) {
            send(200, pyJsonDumps({
              ok: true, replayed: true,
              source: { name: already.name, size: already.size, leader: grant2.leader, objective_id: realId2 },
            }), 'application/json');
            return;
          }
          if (existingUploads.length >= KNOWLEDGE_UPLOADS_MAX) {
            sendKnowledgeError(422, 'this objective already has the maximum number of registered sources', true, { code: 'validation_failed', field: 'filename' });
            return;
          }
          const rawUploads = objective2.extra && Array.isArray(objective2.extra.knowledge_uploads)
            ? objective2.extra.knowledge_uploads : [];
          const mergedUploads = [...rawUploads, { name: filename, size: sizeRaw, at: new Date().toISOString() }];
          let upstream2;
          try {
            upstream2 = await questRoutineWrite(
              grant2,
              `/objectives/${quoteRoutineLeader(realId2)}/update`,
              { knowledge_uploads: mergedUploads },
              {
                idempotencyKey: attempt === 0 ? idempotencyKeyBase : `${idempotencyKeyBase}#retry-${attempt}`,
                ifMatch: objective2.version,
              },
            );
          } catch (exc) {
            sendKnowledgeError(502, `knowledge ingest failed: ${exc?.message ?? exc}`, false);
            return;
          }
          if ((upstream2.status === 200 || upstream2.status === 201) && upstream2.body && typeof upstream2.body === 'object') {
            send(200, pyJsonDumps({
              ok: true,
              source: { name: filename, size: sizeRaw, leader: grant2.leader, objective_id: realId2 },
            }), 'application/json');
            return;
          }
          const lostRace = (upstream2.status === 409 || upstream2.status === 412)
            && upstream2.body && upstream2.body.code === 'version_conflict';
          if (lostRace && attempt < 4) continue;
          if (upstream2.status >= 400 && upstream2.status < 500 && upstream2.body && typeof upstream2.body.message === 'string') {
            sendKnowledgeError(upstream2.status, upstream2.body.message, true, {
              code: upstream2.body.code || 'refused', field: upstream2.body.field ?? null,
            });
            return;
          }
          sendKnowledgeError(502, `knowledge ingest failed with HTTP ${upstream2.status}`, false);
          return;
          }
        }
        // Review decisions (tack.review.v1), Tack only: answer /
        // change / defer proxy server-side through the owner's
        // scoped objective operations with that leader's grant
        // token and the client's Idempotency-Key (see
        // writeReviewDecision for the stale-ask guard).
        const reviewAction = path === '/review/answer';
        if (tackEnabled && reviewAction) {
          const sendReviewError = (status, error, definitive, extra = {}) => {
            send(status, pyJsonDumps({ ok: false, definitive, error, ...extra }), 'application/json');
          };
          let payload;
          try {
            payload = await readJsonObject(req);
          } catch (exc) {
            sendReviewError(400, `bad review body: ${exc?.message ?? exc}`, true);
            return;
          }
          if (!questUrl) {
            sendReviewError(501, 'no quest service configured', true);
            return;
          }
          const leaderName = String(payload.leader || '');
          const grant = grants.find((g) => g.leader === leaderName);
          if (!grant) {
            sendReviewError(403, 'leader is not authorized on this board', true, { code: 'forbidden', field: 'leader' });
            return;
          }
          const mode = String(payload.mode || 'answer');
          if (!['answer', 'change', 'defer'].includes(mode)) {
            sendReviewError(422, `invalid review mode ${JSON.stringify(mode)}`, true, { code: 'validation_failed', field: 'mode' });
            return;
          }
          const objectiveId = String(payload.objective_id || payload.objective || '');
          if (!objectiveId) {
            sendReviewError(422, 'objective_id is required', true, { code: 'validation_failed', field: 'objective_id' });
            return;
          }
          let text = String(payload.answer ?? payload.body ?? payload.text ?? '');
          if (!text.trim()) {
            if (mode !== 'defer') {
              sendReviewError(422, mode === 'change' ? 'changed ask is required' : 'answer is required', true, { code: 'validation_failed', field: 'answer' });
              return;
            }
            text = 'Deferred';
          }
          const idempotencyKey = req.headers['idempotency-key'] || payload.idempotency_key || randomUUID();
          const result = await writeReviewDecision({
            grant, objectiveId, mode, text,
            expectedAsk: payload.ask != null ? String(payload.ask) : '',
            expectedAskedAt: payload.ask_at != null ? String(payload.ask_at) : (payload.asked_at != null ? String(payload.asked_at) : ''),
            expectedAskVersion: payload.ask_version != null ? String(payload.ask_version) : '',
            idempotencyKey,
          });
          send(result.status, pyJsonDumps(result.payload), 'application/json');
          return;
        }
        const toolAction = /^\/tools\/([^/]+)\/(disconnect|reconnect)$/.exec(path);
        if (tackEnabled && toolAction) {
          const sendToolError = (status, error, definitive, extra = {}) => {
            send(status, pyJsonDumps({ ok: false, definitive, error, ...extra }), 'application/json');
          };
          let payload;
          try {
            payload = await readJsonObject(req);
          } catch (exc) {
            sendToolError(400, `bad tools body: ${exc?.message ?? exc}`, true);
            return;
          }
          if (!questUrl) {
            sendToolError(501, 'no quest service configured', true);
            return;
          }
          const toolId = decodeURIComponent(toolAction[1]);
          const verb = toolAction[2];
          if (!ROUTINE_ID_RE.test(toolId)) {
            sendToolError(422, `invalid tool id ${JSON.stringify(toolId)}`, true, { code: 'validation_failed', field: 'tool' });
            return;
          }
          const leaderName = String(payload.leader || '');
          const grant = grants.find((g) => g.leader === leaderName);
          if (!grant) {
            sendToolError(403, 'leader is not authorized on this board', true, { code: 'forbidden', field: 'leader' });
            return;
          }
          const idempotencyKey = req.headers['idempotency-key'] || payload.idempotency_key || randomUUID();
          // A duplicate submission (same key, leader, tool and
          // verb) replays the recorded success without touching
          // upstream again.
          const replayKey = `${grant.leader}::${toolId}::${verb}::${idempotencyKey}`;
          const recorded = toolActionResults.get(replayKey);
          if (recorded) {
            send(recorded.status, recorded.body, 'application/json');
            return;
          }
          // Server-side state guard: the page only offers
          // Disconnect on a connected or reset (spendable again)
          // tool and Reconnect on a disconnected one, and the
          // route enforces the same — a direct POST can neither
          // reconnect a held (exhausted) or connected tool (which
          // would write a ready signal and release its held
          // actions) nor disconnect a held one, nor create a
          // signal for a tool this leader has not paired. The
          // read uses this grant's own snapshot, so another
          // scope's tool state never adjudicates here.
          let currentTool = null;
          let currentState = null;
          try {
            const snapshot = await loadSnapshotFor(grant);
            const { tools } = deriveTools(snapshot?.signals || [], grant.leader);
            currentTool = tools.find((tool) => tool.id === toolId) ?? null;
            currentState = currentTool?.state ?? null;
          } catch (err) {
            if (!(err instanceof SnapshotError)) throw err;
            sendToolError(502, `tool request failed: could not read current tool state: ${err.message}`, false);
            return;
          }
          const allowed = verb === 'disconnect'
            ? currentState === 'connected' || currentState === 'reset'
            : currentState === 'disconnected';
          if (!allowed) {
            sendToolError(409, currentState === null
              ? `tool ${toolId} is not paired on this board`
              : verb === 'reconnect'
                ? `tool ${toolId} is not disconnected (state: ${currentState}); only a disconnected tool can reconnect`
                : `tool ${toolId} is not connected or reset (state: ${currentState}); only a connected or reset tool can disconnect`,
            true, { code: 'tool_state_conflict', field: 'tool' });
            return;
          }
          // The service PUT replaces the stored signal record
          // wholesale, so the write must carry the tool's
          // subscription readiness forward from the signal just
          // read — plan, usage counters and reset detail —
          // or disconnecting would erase them and reconnect
          // could never restore them. Only the sanitized fields
          // above are carried (never a raw producer body field,
          // so no credential can ride along). The reset instant
          // is carried as the informational reset_at; a
          // service-recognized hold-until is carried only on
          // reconnect, because on disconnect an expired until
          // would release the client at the service despite the
          // disconnect cap (the service decides on the until
          // alone when one is present).
          const preserved = {};
          if (currentTool) {
            if (currentTool.label) preserved.label = currentTool.label;
            if (currentTool.plan) preserved.plan = currentTool.plan;
            if (currentTool.used !== null && currentTool.used !== undefined) {
              preserved.used = currentTool.used;
            }
            if (currentTool.limit !== null && currentTool.limit !== undefined) {
              preserved.limit = currentTool.limit;
            }
            const resetDetail = currentTool.resetAtRaw || currentTool.holdUntilRaw;
            if (resetDetail) preserved.reset_at = resetDetail;
            if (verb === 'reconnect' && currentTool.holdUntilRaw) {
              preserved.until = currentTool.holdUntilRaw;
            }
          }
          const signalBody = verb === 'disconnect'
            ? { ...preserved, client: toolId, state: 'disconnected', capped: true }
            : { ...preserved, client: toolId, state: 'ready', capped: false, disabled: false };
          let upstream;
          try {
            upstream = await questSignalWrite(grant, 'client-cap', toolId, {
              leader: grant.leader, body: signalBody,
            }, { idempotencyKey });
          } catch (exc) {
            sendToolError(502, `tool request failed: ${exc?.message ?? exc}`, false);
            return;
          }
          if ((upstream.status === 200 || upstream.status === 201) && upstream.body && typeof upstream.body === 'object') {
            const responseBody = pyJsonDumps({
              ok: true,
              tool: {
                id: toolId, leader: grant.leader,
                state: verb === 'disconnect' ? 'disconnected' : 'connected',
              },
            });
            if (toolActionResults.size >= 512) {
              toolActionResults.delete(toolActionResults.keys().next().value);
            }
            toolActionResults.set(replayKey, { status: upstream.status, body: responseBody });
            send(upstream.status, responseBody, 'application/json');
            return;
          }
          if (upstream.status >= 400 && upstream.status < 500 && upstream.body && typeof upstream.body.message === 'string') {
            sendToolError(upstream.status, upstream.body.message, true, {
              code: upstream.body.code || 'refused', field: upstream.body.field ?? null,
            });
            return;
          }
          sendToolError(502, `tool request failed with HTTP ${upstream.status}`, false);
          return;
        }
        const routineAction = /^\/routines\/([^/]+)\/(pause|resume|fire)$/.exec(path);
        if (tackEnabled && (path === '/routines/preview' || path === '/routines' || routineAction)) {
          const sendRoutineError = (status, error, definitive, extra = {}) => {
            send(status, pyJsonDumps({ ok: false, definitive, error, ...extra }), 'application/json');
          };
          let payload;
          try {
            payload = await readJsonObject(req);
          } catch (exc) {
            sendRoutineError(400, `bad routines body: ${exc?.message ?? exc}`, true);
            return;
          }
          if (path === '/routines/preview') {
            const { errors, preview } = previewRoutineDraft(payload, { grants });
            if (errors.length) {
              sendRoutineError(422, errors[0].message, true, { code: 'validation_failed', errors });
            } else {
              send(200, pyJsonDumps({ ok: true, preview }), 'application/json');
            }
            return;
          }
          if (!questUrl) {
            sendRoutineError(501, 'no quest service configured', true);
            return;
          }
          const leaderName = String(payload.leader || '');
          const grant = grants.find((g) => g.leader === leaderName);
          if (!grant) {
            sendRoutineError(403, 'leader is not authorized on this board', true, { code: 'forbidden', field: 'leader' });
            return;
          }
          const idempotencyKey = req.headers['idempotency-key'] || payload.idempotency_key || randomUUID();
          const writeAndMap = async (routinePath2, body, { okKey, ifMatch = null } = {}) => {
            let upstream;
            try {
              upstream = await questRoutineWrite(grant, routinePath2, body, { idempotencyKey, ifMatch });
            } catch (exc) {
              sendRoutineError(502, `routine request failed: ${exc?.message ?? exc}`, false);
              return;
            }
            if ((upstream.status === 200 || upstream.status === 201) && upstream.body && typeof upstream.body === 'object') {
              send(upstream.status, pyJsonDumps({ ok: true, [okKey]: upstream.body }), 'application/json');
              return;
            }
            if (upstream.status >= 400 && upstream.status < 500 && upstream.body && typeof upstream.body.message === 'string') {
              sendRoutineError(upstream.status, upstream.body.message, true, {
                code: upstream.body.code || 'refused', field: upstream.body.field ?? null,
              });
              return;
            }
            sendRoutineError(502, `routine request failed with HTTP ${upstream.status}`, false);
          };
          if (path === '/routines') {
            const { errors, preview } = previewRoutineDraft(payload, { grants: [grant] });
            if (errors.length) {
              sendRoutineError(422, errors[0].message, true, { code: 'validation_failed', errors });
              return;
            }
            await writeAndMap('/routines', buildRoutineCreateBody(preview), { okKey: 'routine' });
            return;
          }
          const routineId = decodeURIComponent(routineAction[1]);
          const verb = routineAction[2];
          if (!ROUTINE_ID_RE.test(routineId)) {
            sendRoutineError(422, `invalid routine id ${JSON.stringify(routineId)}`, true, { code: 'validation_failed', field: 'id' });
            return;
          }
          await writeAndMap(
            `/routines/${quoteRoutineLeader(routineId)}/${verb}`, {},
            { okKey: verb === 'fire' ? 'objective' : 'routine', ifMatch: payload.version },
          );
          return;
        }
        const match = /^\/actions\/([^/]+)$/.exec(path);
        if (!match || !ACTION_NAME_RE.test(match[1])) {
          send(404, 'not found');
          return;
        }
        const action = match[1];
        // Action failures are structured JSON, never bare text:
        // {ok:false, definitive, error}. definitive:true means the
        // write certainly did not run/commit (bad body, no action
        // command, or the action command's documented refusal), so
        // a client may offer an explicit retry. definitive:false
        // means the outcome is unknown (command died with no JSON
        // verdict, timed out, or printed no JSON): a client must
        // not replay blindly — it checks status first. The journal
        // client reads ok/r.ok the same way it read the old text.
        const sendActionError = (status, error, definitive, extra = {}) => {
          send(status, pyJsonDumps({ ok: false, definitive, error, ...extra }), 'application/json');
        };
        // Mirror the Python Content-Length read: an unparsable or
        // absent length means no body bytes are consumed and the
        // payload defaults to {}.
        let length = 0;
        const rawLength = req.headers['content-length'];
        if (rawLength !== undefined) {
          const parsed = Number(String(rawLength).trim());
          length = Number.isFinite(parsed) && /^-?\d+$/.test(String(rawLength).trim()) ? parsed : 0;
        }
        let raw;
        if (length > 0) {
          const chunks = [];
          let total = 0;
          for await (const chunk of req) {
            const remain = length - total;
            if (remain <= 0) break;
            const piece = chunk.subarray(0, remain);
            chunks.push(piece);
            total += piece.length;
          }
          raw = Buffer.concat(chunks);
        } else {
          // Drain whatever arrived so the socket stays consistent;
          // the payload still defaults to {} as in Python.
          for await (const _chunk of req) { /* discard */ }
          raw = Buffer.from('{}', 'utf8');
        }
        let payload;
        try {
          const text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
          payload = JSON.parse(text || '{}');
          if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
            throw new Error('body must be a JSON object');
          }
        } catch (exc) {
          sendActionError(400, `bad action body: ${exc?.message ?? exc}`, true);
          return;
        }
        // Forward the Idempotency-Key header into the envelope the
        // action command receives (payload.idempotency_key): the
        // header is not dropped. An explicit payload key wins; the
        // header is the fallback for clients that send it there.
        const headerKey = req.headers['idempotency-key'];
        if (typeof headerKey === 'string' && headerKey && payload.idempotency_key === undefined) {
          payload.idempotency_key = headerKey;
        }
        if (!actionCmd) {
          // No action command: optional when the live quest
          // service is configured. A goal-first new task
          // (tack.board.v1) then creates through the installed
          // owner API — POST /v1/leaders/{l}/objectives with that
          // leader's own grant token and the client's
          // Idempotency-Key forwarded — instead of dead-ending
          // the form the live Board renders. Any other action
          // keeps the definitive 501.
          if (action === 'answer' && questUrl) {
            // Live-board answer (tack.review.v1): the same audited
            // owner write as POST /review/answer, so the Board
            // needs-you strip answers through the quest service
            // with the leader's grant token instead of dead-ending
            // at 501. A pinned payload.ask/ask_at gets the stale guard.
            const leaderName = String(payload.leader || primaryLeader || '');
            const grant = grants.find((g) => g.leader === leaderName);
            if (!grant) {
              sendActionError(403, 'leader is not authorized on this board', true, { code: 'forbidden', field: 'leader' });
              return;
            }
            const objectiveId = String(payload.objective_id || payload.objective || '');
            if (!objectiveId) {
              sendActionError(422, 'objective_id is required', true, { code: 'validation_failed', field: 'objective_id' });
              return;
            }
            const text = String(payload.answer ?? payload.body ?? payload.text ?? '');
            if (!text.trim()) {
              sendActionError(422, 'answer is required', true, { code: 'validation_failed', field: 'answer' });
              return;
            }
            const mode = ['answer', 'change', 'defer'].includes(String(payload.mode || ''))
              ? String(payload.mode)
              : (payload.deferred ? 'defer' : 'answer');
            const idempotencyKey = req.headers['idempotency-key'] || payload.idempotency_key || randomUUID();
            const result = await writeReviewDecision({
              grant, objectiveId, mode, text,
              expectedAsk: payload.ask != null ? String(payload.ask) : '',
              expectedAskedAt: payload.ask_at != null ? String(payload.ask_at) : (payload.asked_at != null ? String(payload.asked_at) : ''),
            expectedAskVersion: payload.ask_version != null ? String(payload.ask_version) : '',
              idempotencyKey,
            });
            send(result.status, pyJsonDumps(result.payload), 'application/json');
            return;
          }
          if (action === 'create' && questUrl) {
            const leaderName = String(payload.leader || primaryLeader || '');
            const grant = grants.find((g) => g.leader === leaderName);
            if (!grant) {
              sendActionError(403, 'leader is not authorized on this board', true, { code: 'forbidden', field: 'leader' });
              return;
            }
            const title = String(payload.title || '').trim();
            if (!title) {
              sendActionError(422, 'title is required', true, { code: 'title_required', field: 'title' });
              return;
            }
            const isMisc = payload.place === 'misc' || payload.quest === 'misc';
            let goalId = payload.goal_id ? String(payload.goal_id) : null;
            if (isMisc) goalId = null;
            else if (goalId && !goalId.includes('/')) goalId = `${leaderName}/${goalId}`;
            let questValue = 'misc';
            if (!isMisc && payload.quest && String(payload.quest) !== 'misc') {
              questValue = String(payload.quest);
              if (!questValue.includes('/')) questValue = `${leaderName}/${questValue}`;
            }
            const idempotencyKey = req.headers['idempotency-key'] || payload.idempotency_key || randomUUID();
            let upstream;
            try {
              upstream = await questRoutineWrite(grant, '/objectives', {
                form: 'new', title, goal_id: goalId, quest: questValue,
              }, { idempotencyKey });
            } catch (exc) {
              sendActionError(502, `quest service create request failed: ${exc?.message ?? exc}`, false);
              return;
            }
            if ((upstream.status === 200 || upstream.status === 201)
              && upstream.body && typeof upstream.body === 'object') {
              send(upstream.status, pyJsonDumps({ ok: true, objective: upstream.body }), 'application/json');
              return;
            }
            if (upstream.status >= 400 && upstream.status < 500
              && upstream.body && typeof upstream.body.message === 'string') {
              sendActionError(upstream.status, upstream.body.message, true, {
                code: upstream.body.code || 'refused', field: upstream.body.field ?? null,
              });
              return;
            }
            sendActionError(502, `quest service create request failed with HTTP ${upstream.status}`, false);
            return;
          }
          sendActionError(501, 'no action command configured', true);
          return;
        }
        const envelope = { action, snapshot_schema: SNAPSHOT_SCHEMA, payload };
        const argv = [...shlexSplit(actionCmd), action];
        let proc;
        try {
          proc = await runCommandCapture(argv, { input: pyJsonDumps(envelope), timeoutMs: actionTimeout * 1000 });
        } catch (exc) {
          // Spawn failure/timeout: the command may have run and
          // committed before dying — outcome unknown.
          sendActionError(502, `action command failed: ${exc?.message ?? exc}`, false);
          return;
        }
        if (proc.code !== 0) {
          const detail = lastStderrLine(proc.stderr);
          const error = `action command exited ${proc.code}` + (detail ? `: ${detail}` : '');
          // Only the documented refusal verdict is definitive:
          // exit 1 with a JSON {code,message,...} object on stdout
          // (the quest CLI's refusal shape — the service refused,
          // nothing committed). Preserve it as `refusal` and mark
          // definitive so clients may retry explicitly. Any other
          // exit code, or JSON that is not that verdict shape (a
          // diagnostic printed after a possible commit), leaves
          // the outcome unknown: definitive:false.
          let refusal = null;
          try {
            const parsed = JSON.parse(proc.stdout);
            if (proc.code === 1
              && parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
              && typeof parsed.code === 'string' && parsed.code
              && typeof parsed.message === 'string' && parsed.message) {
              refusal = parsed;
            }
          } catch { /* no JSON verdict */ }
          if (refusal) sendActionError(502, error, true, { refusal });
          else sendActionError(502, error, false);
          return;
        }
        let result;
        try {
          result = JSON.parse(proc.stdout);
        } catch {
          sendActionError(502, 'action command did not print JSON', false);
          return;
        }
        send(200, pyJsonDumps(result), 'application/json');
        return;
      }

      send(501, `Unsupported method ('${method}')`);
    } catch (err) {
      // Keep the server alive; unexpected handler errors surface
      // the same way BaseHTTPRequestHandler aborts the request.
      try {
        if (!res.headersSent) send(502, `snapshot unavailable: ${err?.message ?? err}`);
        else res.end();
      } catch { /* socket already gone */ }
    }
  });

  server.boardConfig = {
    snapshotCmd, actionCmd, host, port, questUrl, leader: primaryLeader, questTimeout,
    tack: tackEnabled,
    // Grant leader names only — tokens never leave the server.
    leaders: grants.map((g) => g.leader),
    scopeContract: TACK_SCOPE_CONTRACT,
    boardContract: TACK_BOARD_CONTRACT,
    routineContract: TACK_ROUTINE_CONTRACT,
    skillsContract: TACK_SKILLS_CONTRACT,
    goalContract: TACK_GOAL_CONTRACT,
    runContract: TACK_RUN_CONTRACT,
    reviewContract: TACK_REVIEW_CONTRACT,
    toolsContract: TACK_TOOLS_CONTRACT,
    knowledgeContract: TACK_KNOWLEDGE_CONTRACT,
  };
  return server;
}

// Python name, kept as an alias for ported callers.
export const makeServer = createBoardServer;
export const makeBoardServer = createBoardServer;

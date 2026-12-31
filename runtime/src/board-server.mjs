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
import { journalModel, needsCount } from './board-journal.mjs';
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


export function scopedKey(leader, id) {
  return `${leader}::${id}`;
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
function goalCardsHtml(model, { leader, progress = {}, journalQuestHref }) {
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
        + `<a class="tack-quest-title" href="${esc(journalQuestHref(leader, q, id))}" data-quest-key="${esc(scopedKey(leader, q.id))}">${esc(q.title)}</a>`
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
    return `<section class="tack-card tack-goal-card" data-leader="${esc(leader)}" data-goal="${esc(id)}" data-goal-key="${esc(scopedKey(leader, id))}">`
      + `<div class="tack-goal-head"><div class="tack-goal-headline">`
      + `<h3><span class="tack-swatch" style="--hue:${esc(g[1])}" aria-hidden="true"></span>${esc(g[0])}</h3>`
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
    + `<form class="tack-answer-form"${leader ? ` data-leader="${esc(leader)}"` : ''} data-goal="${esc(quest.goal || '')}" data-goal-key="${esc(scopedKey(leader, quest.goal || ''))}" data-quest="${esc(quest.id)}" data-quest-key="${esc(scopedKey(leader, quest.id))}" data-objective="${esc(task.id)}">`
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
      goalOptions.push(`<option value="${esc(scopedKey(e.leader, id))}">${esc(g[0])}${available.length > 1 ? ` (${esc(e.leader)})` : ''}</option>`);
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
    p.set('quest', scopedKey(leader, q.id));
    if (goalId) p.set('goal', String(goalId));
    return `/journal?${p.toString()}#${encodeURIComponent(q.id)}`;
  };
  const journalMiscHref = () => `/journal${leader ? `?leader=${encodeURIComponent(leader)}` : ''}#misc`;
  const diagnostics = Array.isArray(snapshot.diagnostics) ? snapshot.diagnostics : [];
  const notice = diagnostics.length
    ? `<p class="tack-notice" role="status">Partial data: ${diagnostics.length} record${diagnostics.length === 1 ? '' : 's'} could not be read in full and ${diagnostics.length === 1 ? 'is' : 'are'} shown as unknown below. Reload to retry.</p>`
    : '';
  const goalCards = goalCardsHtml(model, { leader, progress, journalQuestHref });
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
<a class="tack-scope-link" href="/routines?leader=${esc(leader)}">Routines</a>
<a class="tack-scope-link" href="/skills?leader=${esc(leader)}">Skills</a>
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
    p.set('quest', scopedKey(leader, q.id));
    if (goalId) p.set('goal', String(goalId));
    return `/journal?${p.toString()}#${encodeURIComponent(q.id)}`;
  };
  const journalMiscHref = (leader) => {
    const p = new URLSearchParams();
    p.set('leader', String(leader));
    for (const [k, v] of baseParams) p.append(k, v);
    return `/journal?${p.toString()}#misc`;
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
    goalCardsAll += goalCardsHtml(entry.model, { leader, progress: entry.progress || {}, journalQuestHref });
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
<a class="tack-scope-link" href="${esc(scopeHref(scope, '/routines'))}">Routines</a>
<a class="tack-scope-link" href="${esc(scopeHref(scope, '/skills'))}">Skills</a>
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
<a class="tack-scope-link" href="${esc(hrefFor(scope, '/routines', filter === 'all' ? null : filter))}" aria-current="page">Routines</a>
<a class="tack-scope-link" href="${esc(hrefFor(scope, '/skills'))}">Skills</a>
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
<a class="tack-scope-link" href="${esc(hrefFor(scope, '/routines'))}">Routines</a>
<a class="tack-scope-link" href="${esc(hrefFor(scope, '/skills'))}" aria-current="page">Skills</a>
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
        if (path === '/' || path === '/tack' || path === '/journal' || path === '/snapshot.json' || path === '/routines' || path === '/skills') {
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
  };
  return server;
}

// Python name, kept as an alias for ported callers.
export const makeServer = createBoardServer;
export const makeBoardServer = createBoardServer;

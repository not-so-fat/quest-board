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
      };
    }
    const sessionLabels = new Set();
    for (const sig of e.snapshot.signals || []) {
      if (sig && sig.kind === 'session' && sig.key) sessionLabels.add(String(sig.key));
    }
    return {
      leader, available: true, error: null,
      revision: e.snapshot.revision ?? null,
      title: e.snapshot.title || 'Quests',
      model: journalModel(e.snapshot),
      diagnostics: Array.isArray(e.snapshot.diagnostics) ? e.snapshot.diagnostics.length : 0,
      sessionCount: sessionLabels.size,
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
  return { contract: TACK_SCOPE_CONTRACT, scope, leaders, goals, needs };
}

const ACTION_NAME_RE = /^[a-z][a-z0-9-]*$/;
export const ASSETS = {
  'board.css': 'text/css; charset=utf-8',
  'board.js': 'text/javascript; charset=utf-8',
  'tack.css': 'text/css; charset=utf-8',
  'tack.js': 'text/javascript; charset=utf-8',
  'favicon.svg': 'image/svg+xml; charset=utf-8',
  'barlow-condensed-medium.ttf': 'font/ttf',
};
// The font never changes between releases; styles and script
// revalidate so a deploy shows at once.
const ASSET_CACHE = { 'barlow-condensed-medium.ttf': 'public, max-age=86400' };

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

function tackBadge(task) {
  if (task.ask) return '<span class="tack-badge" data-state="needs-you">Needs you</span>';
  if (task.live) return '<span class="tack-badge" data-state="active">Active</span>';
  if (task.done) return '<span class="tack-badge" data-state="done">Done</span>';
  if (task.planned) return '<span class="tack-badge" data-state="planned">Planned</span>';
  return '<span class="tack-badge" data-state="open">Open</span>';
}

// The Tack shell page for this load's scoped board. Data is the
// journal model (board-journal.mjs) — the same server-side scoped
// read the journal uses, so no evidence or raw records reach the
// page. Route slots for sibling screens exist as landmarks
// (data-route-slot); only links whose routes this server actually
// serves are rendered, unavailable ones stay hidden. The
// needs-you answers sit in a closed <details> in the rail:
// secondary choices stay closed until invoked.
export function renderTackPage(snapshot) {
  const model = journalModel(snapshot);
  const title = snapshot.title || 'Quests';
  const leader = String(snapshot.leader || '');
  const needs = [];
  const rows = [];
  const allQuests = [...model.quests, model.misc];
  for (const q of allQuests) {
    for (const t of q.tasks) {
      rows.push({ quest: q.title, task: t });
      // The rail only carries asks the summary count claims:
      // needsCount() excludes done quests, so a done quest's ask
      // renders no answer form here either.
      if (t.ask && !q.done) needs.push({ quest: q, task: t });
    }
  }
  const diagnostics = Array.isArray(snapshot.diagnostics) ? snapshot.diagnostics : [];
  const notice = diagnostics.length
    ? `<p class="tack-notice" role="status">Partial data: ${diagnostics.length} record${diagnostics.length === 1 ? '' : 's'} could not be read in full and ${diagnostics.length === 1 ? 'is' : 'are'} shown as unknown below. Reload to retry.</p>`
    : '';
  const goalCards = Object.entries(model.goals).map(([id, g]) => {
    const mine = model.quests.filter((q) => q.goal === id);
    const items = mine.map((q) => `<li>${esc(q.title)}</li>`).join('');
    return `<section class="tack-card"><h2>${esc(g[0])}</h2><ul>${items || '<li>No open quests</li>'}</ul></section>`;
  }).join('');
  const tableRows = rows.map(({ quest, task }) => (
    `<tr><td data-label="Objective">${esc(task.label)}</td>`
    + `<td data-label="Quest">${esc(quest)}</td>`
    + `<td data-label="Worker">${esc(task.worker)}</td>`
    + `<td data-label="State">${tackBadge(task)}</td></tr>`
  )).join('') || '<tr><td data-label="Objective" colspan="4">No objectives</td></tr>';
  const railAsks = needs.map(({ quest, task }) => (
    `<div class="tack-ask"><p><strong>${esc(task.label)}</strong> — ${esc(task.ask)}</p>`
    + `<form class="tack-answer-form" data-goal="${esc(quest.goal)}" data-quest="${esc(quest.id)}" data-objective="${esc(task.id)}">`
    + '<input name="answer" aria-label="Your answer" placeholder="Your answer" autocomplete="off" required>'
    + '<button type="submit">Answer</button><span class="tack-answer-status" role="status"></span></form></div>'
  )).join('');
  const sessionLabels = new Set();
  for (const sig of snapshot.signals || []) {
    if (sig && sig.kind === 'session' && sig.key) sessionLabels.add(String(sig.key));
  }
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="tack-contract" content="${TACK_CONTRACT}">
<title>${esc(title)} · Tack</title>
<link rel="icon" href="/assets/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/assets/tack.css">
</head><body class="tack-shell" data-tack-contract="${TACK_CONTRACT}" data-revision="${esc(snapshot.revision ?? '')}">
<header class="tack-header">
<button class="tack-menu" id="tack-menu" aria-expanded="false" aria-controls="tack-nav" aria-label="Menu">Menu</button>
<p class="tack-brand">Tack</p><span class="tack-title">${esc(title)}</span>
<label class="tack-leader">Leader <select id="tack-leader" aria-label="Leader"><option selected>${esc(leader)}</option></select></label>
</header>
<div class="tack-layout">
<nav class="tack-nav" id="tack-nav" aria-label="Tack" data-route-slot="nav">
<a href="/tack" aria-current="page">Board</a>
<a class="tack-scope-link" href="/routines?leader=${esc(leader)}">Routines</a>
<a href="/journal">Journal</a>
</nav>
<main class="tack-main" data-route="board">
<h1>${esc(title)}</h1>
${notice}
<div class="tack-goals">${goalCards}</div>
<table class="tack-table"><caption>Objectives</caption><thead><tr>
<th scope="col">Objective</th><th scope="col">Quest</th><th scope="col">Worker</th><th scope="col">State</th>
</tr></thead><tbody>${tableRows}</tbody></table>
</main>
<aside class="tack-rail" aria-label="Contextual">
<details class="tack-card tack-details" data-route-slot="needs-you"><summary>Needs you (${needsCount(model)})</summary>
${railAsks || '<p>Nothing needs you right now.</p>'}
</details>
<section class="tack-card" data-route-slot="leader"><h2>Leader</h2><p>${esc(leader)}</p><p><span class="tack-badge" data-state="active">Revision ${esc(snapshot.revision ?? 'unknown')}</span></p></section>
<section class="tack-card" data-route-slot="sessions"><h2>Sessions</h2><p>${sessionLabels.size} session${sessionLabels.size === 1 ? '' : 's'} attached to this board.</p></section>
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
// the page. The needs-you rail stays a closed <details>.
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

  const sections = scoped.leaders.map((entry) => {
    const leader = entry.leader;
    if (!entry.available || !entry.model) {
      return `<section class="tack-scope-section" data-leader="${esc(leader)}" data-unavailable="true">`
        + `<h2>${esc(leader)}</h2>`
        + `<p class="tack-unavailable" role="status">Unavailable — this leader's grant could not be read (it may have expired or been refused): ${esc(entry.error || 'unavailable')}. No data from another leader is shown here. <a class="tack-scope-link" href="${esc(scopeHref(scope))}">Retry — refresh</a></p>`
        + `</section>`;
    }
    const model = entry.model;
    const diag = entry.diagnostics
      ? `<p class="tack-notice" role="status">Partial data: ${entry.diagnostics} record${entry.diagnostics === 1 ? '' : 's'} could not be read in full and ${entry.diagnostics === 1 ? 'is' : 'are'} shown as unknown below. Reload to retry.</p>`
      : '';
    const goalCards = Object.entries(model.goals).map(([id, g]) => {
      const mine = model.quests.filter((q) => q.goal === id);
      const items = mine.map((q) => `<li><a href="#quest=${esc(encodeURIComponent(scopedKey(leader, q.id)))}" data-quest-key="${esc(scopedKey(leader, q.id))}">${esc(q.title)}</a></li>`).join('');
      return `<section class="tack-card tack-goal-card" data-leader="${esc(leader)}" data-goal="${esc(id)}" data-goal-key="${esc(scopedKey(leader, id))}"><h3>${esc(g[0])}</h3><ul>${items || '<li>No open quests</li>'}</ul></section>`;
    }).join('');
    const rows = [];
    for (const q of [...model.quests, model.misc]) {
      for (const t of q.tasks) {
        rows.push(
          `<tr data-leader="${esc(leader)}" data-goal-key="${esc(scopedKey(leader, q.goal || ''))}" data-quest-key="${esc(scopedKey(leader, q.id))}" data-objective-key="${esc(`${leader}::${q.id}::${t.id}`)}">`
          + `<td data-label="Objective">${esc(t.label)}</td>`
          + `<td data-label="Quest">${esc(q.title)}</td>`
          + `<td data-label="Worker">${esc(t.worker)}</td>`
          + `<td data-label="State">${tackBadge(t)}</td></tr>`,
        );
      }
    }
    return `<section class="tack-scope-section" data-leader="${esc(leader)}" data-available="true">`
      + `<h2>${esc(leader)} <span class="tack-badge" data-state="active">Revision ${esc(entry.revision ?? 'unknown')}</span></h2>`
      + diag
      + `<div class="tack-goals">${goalCards}</div>`
      + `<table class="tack-table"><caption>Objectives</caption><thead><tr>`
      + `<th scope="col">Objective</th><th scope="col">Quest</th><th scope="col">Worker</th><th scope="col">State</th>`
      + `</tr></thead><tbody>${rows.join('') || '<tr><td data-label="Objective" colspan="4">No objectives</td></tr>'}</tbody></table>`
      + `</section>`;
  }).join('');

  const railAsks = [];
  for (const entry of scoped.leaders) {
    if (!entry.available || !entry.model) continue;
    for (const q of [...entry.model.quests, entry.model.misc]) {
      for (const t of q.tasks) {
        if (t.ask && !q.done) {
          railAsks.push(
            `<div class="tack-ask"><p><strong>${esc(t.label)}</strong> — ${esc(t.ask)}</p>`
            + `<form class="tack-answer-form" data-leader="${esc(entry.leader)}" data-goal="${esc(q.goal)}" data-goal-key="${esc(scopedKey(entry.leader, q.goal || ''))}" data-quest="${esc(q.id)}" data-quest-key="${esc(scopedKey(entry.leader, q.id))}" data-objective="${esc(t.id)}">`
            + '<input name="answer" aria-label="Your answer" placeholder="Your answer" autocomplete="off" required>'
            + '<button type="submit">Answer</button><span class="tack-answer-status" role="status"></span></form></div>',
          );
        }
      }
    }
  }
  const railLeaders = scoped.leaders.map((l) => (
    l.available
      ? `<li>${esc(l.leader)} — available (revision ${esc(l.revision ?? 'unknown')})</li>`
      : `<li>${esc(l.leader)} — unavailable</li>`
  )).join('');
  const leaderLinks = ['all', ...optionLeaders.filter((n) => n !== scoped.leaders.find((l) => !configured.includes(l.leader))?.leader || configured.includes(n))]
    .filter((v, i, a) => a.indexOf(v) === i)
    .map((name) => `<a class="tack-scope-link" href="${esc(scopeHref(name))}"${scope === name ? ' aria-current="page"' : ''}>${name === 'all' ? 'All leaders' : esc(name)}</a>`)
    .join(' ');
  const revisions = scoped.leaders.filter((l) => l.available).map((l) => String(l.revision ?? '')).join(',');
  const sessionTotal = scoped.leaders.reduce((n, l) => n + (l.sessionCount || 0), 0);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="tack-contract" content="${TACK_CONTRACT}">
<meta name="tack-scope" content="${TACK_SCOPE_CONTRACT}">
<title>${esc(title)} · Tack</title>
<link rel="icon" href="/assets/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/assets/tack.css">
</head><body class="tack-shell" data-tack-contract="${TACK_CONTRACT}" data-tack-scope="${TACK_SCOPE_CONTRACT}" data-scope="${esc(scope)}" data-revision="${esc(revisions)}">
<header class="tack-header">
<button class="tack-menu" id="tack-menu" aria-expanded="false" aria-controls="tack-nav" aria-label="Menu">Menu</button>
<p class="tack-brand">Tack</p><span class="tack-title">${esc(title)}</span>
<label class="tack-leader">Leader <select id="tack-leader" aria-label="Leader">${options}</select></label>
</header>
<div class="tack-layout">
<nav class="tack-nav" id="tack-nav" aria-label="Tack" data-route-slot="nav">
<a class="tack-scope-link" href="${esc(scopeHref(scope))}" aria-current="page">Board</a>
<a class="tack-scope-link" href="${esc(scopeHref(scope, '/routines'))}">Routines</a>
<a class="tack-scope-link" href="${esc(scopeHref(scope, '/journal'))}">Journal</a>
</nav>
<main class="tack-main" data-route="board">
<h1>${esc(heading)}</h1>
<p class="tack-leader-links">${leaderLinks}</p>
${notice}
${sections}
</main>
<aside class="tack-rail" aria-label="Contextual">
<details class="tack-card tack-details" data-route-slot="needs-you"><summary>Needs you (${scoped.needs})</summary>
${railAsks.join('') || '<p>Nothing needs you right now.</p>'}
</details>
<section class="tack-card" data-route-slot="leader"><h2>Leader</h2><ul>${railLeaders}</ul></section>
<section class="tack-card" data-route-slot="sessions"><h2>Sessions</h2><p>${sessionTotal} session${sessionTotal === 1 ? '' : 's'} attached to this board.</p></section>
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
        entries.push({ leader: grant.leader, snapshot: await loadSnapshotFor(grant), error: null });
      } catch (err) {
        if (!(err instanceof SnapshotError)) throw err;
        entries.push({ leader: grant.leader, snapshot: null, error: err.message });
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
    return data.items.filter((r0) => r0 && typeof r0 === 'object');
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
        if (path === '/' || path === '/tack' || path === '/journal' || path === '/snapshot.json' || path === '/routines') {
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
            send(200, tackPageFor(snapshot), 'text/html; charset=utf-8', headers);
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
        if (!actionCmd) {
          sendActionError(501, 'no action command configured', true);
          return;
        }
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
    routineContract: TACK_ROUTINE_CONTRACT,
  };
  return server;
}

// Python name, kept as an alias for ported callers.
export const makeServer = createBoardServer;
export const makeBoardServer = createBoardServer;

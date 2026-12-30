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
  for (const goal of (snapshot && snapshot.goals) || []) {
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

function pipsHtml(tasks) {
  const open = (tasks || []).filter((t) => !t.done);
  if (!open.length) return '<span class="tack-pip-summary">No open work</span>';
  const counts = {};
  for (const t of open) counts[boardStateOf(t)] = (counts[boardStateOf(t)] || 0) + 1;
  const summary = Object.entries(counts)
    .map(([s, n]) => `${n} ${BOARD_STATE_LABELS[s] || s}`)
    .join(' · ');
  const pips = open.map((t) => (
    `<span class="tack-pip" data-state="${esc(boardStateOf(t))}" title="${esc(`${BOARD_STATE_LABELS[boardStateOf(t)] || ''}: ${t.label}`)}"></span>`
  )).join('');
  return `<span class="tack-pips" role="img" aria-label="${esc(summary)}">${pips}</span> <span class="tack-pip-summary">${esc(summary)}</span>`;
}

function progressHtml(progress) {
  const done = progress?.done || 0;
  const total = progress?.total || 0;
  if (!total) return '<span class="tack-progress-text">No objectives yet</span>';
  const pct = Math.round((done / total) * 100);
  return `<span class="tack-progress" role="progressbar" aria-valuemin="0" aria-valuemax="${total}" aria-valuenow="${done}" aria-label="${done} of ${total} done"><span class="tack-progress-bar" style="width:${pct}%"></span></span> <span class="tack-progress-text">${done} of ${total} done</span>`;
}

// Goal cards (tack.board.v1): each quest links to its Journal view
// with the parent goal focused (?goal=), carries progress measured
// from the raw objectives and one state pip per open task.
function goalCardsHtml(model, { leader, progress = {}, journalQuestHref }) {
  return Object.entries(model.goals).map(([id, g]) => {
    const mine = model.quests.filter((q) => q.goal === id);
    const items = mine.map((q) => (
      `<li><a href="${esc(journalQuestHref(leader, q, id))}" data-quest-key="${esc(scopedKey(leader, q.id))}">${esc(q.title)}</a> `
      + progressHtml(progress[q.id]) + ' ' + pipsHtml(q.tasks)
      + (q.done ? ' <span class="tack-badge" data-state="done">Done</span>' : '')
      + `</li>`
    )).join('');
    return `<section class="tack-card tack-goal-card" data-leader="${esc(leader)}" data-goal="${esc(id)}" data-goal-key="${esc(scopedKey(leader, id))}">`
      + `<h3><span class="tack-swatch" style="--hue:${esc(g[1])}" aria-hidden="true"></span>${esc(g[0])}</h3>`
      + `<ul>${items || '<li>No open quests</li>'}</ul></section>`;
  }).join('');
}

// Misc below the goals: goal-less open work, explicitly titled.
function miscHtml(model, { leader, journalMiscHref }) {
  const tasks = (model.misc && model.misc.tasks) || [];
  const items = tasks.map((t) => (
    `<li><a href="${esc(journalMiscHref(leader))}">${esc(t.label)}</a> ${tackBadge(t)} <span class="tack-worker">${esc(t.worker)}</span></li>`
  )).join('');
  return `<section class="tack-card tack-misc" data-route-slot="misc"><h2>Miscellaneous</h2>`
    + (items ? `<ul>${items}</ul>` : '<p>No miscellaneous tasks.</p>')
    + '</section>';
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

function needsStripHtml(items, total) {
  const list = items.map(({ leader, quest, task, href }) => (
    `<li><a href="${esc(href)}" data-quest-key="${esc(scopedKey(leader, quest.id))}">${esc(task.label)}</a> — ${esc(quest.title)}</li>`
  )).join('');
  return `<section class="tack-needs-strip" data-route-slot="needs-you-strip" aria-label="Needs you">`
    + `<h2>Needs you (${total})</h2>`
    + (list ? `<ul>${list}</ul>` : '<p>Nothing needs you right now.</p>')
    + '</section>';
}

function railBoardHtml({ running = [], stuck = [], routines = [], routinesError = null, routinesRetryHref = '' }) {
  const runningList = running.map(({ quest, task, href, leader }) => (
    `<li><a href="${esc(href)}">${esc(task.label)}</a> — ${esc(quest.title)}${leader ? ` (${esc(leader)})` : ''}</li>`
  )).join('');
  const stuckList = stuck.map(({ quest, task, href, leader }) => (
    `<li><a href="${esc(href)}">${esc(task.label)}</a> — ${esc(quest.title)}${leader ? ` (${esc(leader)})` : ''}${task.stuck_reason ? ` · ${esc(task.stuck_reason)}` : ''}</li>`
  )).join('');
  const routineList = routines.map((r) => (
    `<li><strong>${esc(r.title)}</strong> — ${esc(r.schedule || 'schedule unknown')}${r.timezone ? ` (${esc(r.timezone)})` : ''}${r.leader ? ` · ${esc(r.leader)}` : ''}</li>`
  )).join('');
  // Partial data stays explicit without hiding healthy reads: a
  // failed leader's routines are unavailable (with retry), but
  // routines read successfully for another leader stay visible
  // and counted — the heading count is the visible list's length.
  const routinesErrorHtml = routinesError
    ? `<p class="tack-unavailable" role="status">Routines unavailable — upcoming routines could not be read: ${esc(routinesError)}. <a href="${esc(routinesRetryHref)}">Retry — refresh</a></p>`
    : '';
  const routinesBody = (routineList || routinesErrorHtml)
    ? (routineList ? `<ul>${routineList}</ul>` : '') + routinesErrorHtml
    : '<p>No upcoming routines.</p>';
  return `<section class="tack-card" data-route-slot="running"><h2>Running (${running.length})</h2>`
    + (runningList ? `<ul>${runningList}</ul>` : '<p>Nothing running right now.</p>')
    + '</section>'
    + `<section class="tack-card" data-route-slot="stuck"><h2>Stuck (${stuck.length})</h2>`
    + (stuckList ? `<ul>${stuckList}</ul>` : '<p>Nothing is stuck right now.</p>')
    + '</section>'
    + `<section class="tack-card" data-route-slot="routines"><h2>Routines (${routines.length})</h2>`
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
  return `<details class="tack-card tack-details" data-route-slot="new-task"><summary>New task</summary>`
    + '<form class="tack-new-task-form">'
    + `<label>Goal <select name="goal" aria-label="Goal" required><option value="" selected>Choose a goal…</option>${goalOptions.join('')}<option value="misc">Misc (no goal)</option></select></label>`
    + leaderSelect
    + '<label>Title <input name="title" aria-label="Task title" placeholder="Task title" autocomplete="off" required></label>'
    + '<button type="submit">New task</button><span class="tack-new-task-status" role="status"></span></form></details>';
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
  const goalCards = goalCardsHtml(model, { leader, progress, journalQuestHref });
  const goalsEmpty = Object.keys(model.goals).length
    ? '' : '<p class="tack-empty">No goals yet for this leader.</p>';
  const items = boardItems(model, leader, journalQuestHref);
  const strip = needsStripHtml(items.needs, needsCount(model));
  const misc = miscHtml(model, { leader, journalMiscHref });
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
<meta name="tack-board" content="${TACK_BOARD_CONTRACT}">
<title>${esc(title)} · Tack</title>
<link rel="icon" href="/assets/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/assets/tack.css">
</head><body class="tack-shell" data-tack-contract="${TACK_CONTRACT}" data-tack-board="${TACK_BOARD_CONTRACT}" data-revision="${esc(snapshot.revision ?? '')}">
<header class="tack-header">
<button class="tack-menu" id="tack-menu" aria-expanded="false" aria-controls="tack-nav" aria-label="Menu">Menu</button>
<p class="tack-brand">Tack</p><span class="tack-title">${esc(title)}</span>
<label class="tack-leader">Leader <select id="tack-leader" aria-label="Leader"><option selected>${esc(leader)}</option></select></label>
</header>
<div class="tack-layout">
<nav class="tack-nav" id="tack-nav" aria-label="Tack" data-route-slot="nav">
<a href="/tack" aria-current="page">Board</a>
<a href="/journal">Journal</a>
</nav>
<main class="tack-main" data-route="board">
<h1>${esc(title)}</h1>
${notice}
${strip}
${goalsEmpty}<div class="tack-goals">${goalCards}</div>
${misc}
<table class="tack-table"><caption>Objectives</caption><thead><tr>
<th scope="col">Objective</th><th scope="col">Quest</th><th scope="col">Worker</th><th scope="col">State</th>
</tr></thead><tbody>${tableRows}</tbody></table>
</main>
<aside class="tack-rail" aria-label="Contextual">
<details class="tack-card tack-details" data-route-slot="needs-you"><summary>Needs you (${needsCount(model)})</summary>
${railAsks || '<p>Nothing needs you right now.</p>'}
</details>
${railBoardHtml({ running: items.running, stuck: items.stuck, routines: sanitizeRoutines(routines, leader), routinesError, routinesRetryHref: '/tack' })}
${newTaskHtml([{ leader, model }])}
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
    const goalCards = goalCardsHtml(model, { leader, progress: entry.progress || {}, journalQuestHref });
    const goalsEmpty = Object.keys(model.goals).length
      ? '' : '<p class="tack-empty">No goals yet for this leader.</p>';
    const misc = miscHtml(model, { leader, journalMiscHref });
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
      + goalsEmpty
      + `<div class="tack-goals">${goalCards}</div>`
      + misc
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
<meta name="tack-board" content="${TACK_BOARD_CONTRACT}">
<title>${esc(title)} · Tack</title>
<link rel="icon" href="/assets/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/assets/tack.css">
</head><body class="tack-shell" data-tack-contract="${TACK_CONTRACT}" data-tack-scope="${TACK_SCOPE_CONTRACT}" data-tack-board="${TACK_BOARD_CONTRACT}" data-scope="${esc(scope)}" data-revision="${esc(revisions)}">
<header class="tack-header">
<button class="tack-menu" id="tack-menu" aria-expanded="false" aria-controls="tack-nav" aria-label="Menu">Menu</button>
<p class="tack-brand">Tack</p><span class="tack-title">${esc(title)}</span>
<label class="tack-leader">Leader <select id="tack-leader" aria-label="Leader">${options}</select></label>
</header>
<div class="tack-layout">
<nav class="tack-nav" id="tack-nav" aria-label="Tack" data-route-slot="nav">
<a class="tack-scope-link" href="${esc(scopeHref(scope))}" aria-current="page">Board</a>
<a class="tack-scope-link" href="${esc(scopeHref(scope, '/journal'))}">Journal</a>
</nav>
<main class="tack-main" data-route="board">
<h1>${esc(heading)}</h1>
<p class="tack-leader-links">${leaderLinks}</p>
${notice}
${strip}
${sections}
</main>
<aside class="tack-rail" aria-label="Contextual">
<details class="tack-card tack-details" data-route-slot="needs-you"><summary>Needs you (${scoped.needs})</summary>
${railAsks.join('') || '<p>Nothing needs you right now.</p>'}
</details>
${railBoard}
${newTaskHtml(scoped.leaders)}
<section class="tack-card" data-route-slot="leader"><h2>Leader</h2><ul>${railLeaders}</ul></section>
<section class="tack-card" data-route-slot="sessions"><h2>Sessions</h2><p>${sessionTotal} session${sessionTotal === 1 ? '' : 's'} attached to this board.</p></section>
</aside>
</div>
<script id="data" type="application/json">${scriptJson(scoped)}</script>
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
        if (path === '/' || path === '/tack' || path === '/journal' || path === '/snapshot.json') {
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
    boardContract: TACK_BOARD_CONTRACT,
  };
  return server;
}

// Python name, kept as an alias for ported callers.
export const makeServer = createBoardServer;
export const makeBoardServer = createBoardServer;

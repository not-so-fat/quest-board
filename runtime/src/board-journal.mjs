// Map one quest-board-snapshot/1 board response onto the approved
// journal mockup's data shape (2026-12-13 rev 3, the page in
// runtime/assets/board.js renders it):
//
//   { goals:  { <goal id>: [banner, colour, title] },
//     quests: [ { id, title, summary, why, by, done_when, goal, done,
//                 lead, lead_state, tasks: [task],
//                 completed_count, completed_tasks: [task] } ],
//     misc:   { id, title, summary, lead, lead_state, tasks: [task],
//               completed_count: 0, completed_tasks: [] },
//     owner }
//   task = { id, label, ask, live, planned, done, worker }
//
// NOT-1924: each quest also carries its owner chat (`lead`, the
// wake routing hint, null when unowned) and `lead_state`
// (running/ended/unknown from Sessions, unowned when there is no
// lead) so the journal row can flag an inactive owner at scan
// time. Legacy snapshots without the additive fields derive the
// state from the snapshot's session signals; a lead with neither
// a producer state nor a signal reads unknown.
//
// Only what the journal shows leaves the server: no evidence, run
// logs, timestamps, sessions or raw records. Marks follow the
// mockup: ask (!) = waiting on the owner with a written ask; live
// (filled) = a run is underway; planned (hollow) = an agent picks
// it up next; otherwise no mark. Done objectives show dimmed, the
// most recent DONE_SHOWN per quest in the capped `tasks` (Tack
// views); NOT-1963 adds the full finished list beside it for the
// journal's Completed (N) disclosure. Canceled ones never show.
//
// NOT-1768: the ask mark is the shared owner-request predicate
// (open, waiting_on owner, concrete ask, not superseded). Board
// snapshot entries carry server-computed `status_reviews` codes, so
// superseded/ask-less rows are not asks here either; a snapshot
// without codes falls back to the same predicate without the
// supersession evidence. An objective whose events were unreadable
// on the server read fails closed: the entry carries
// `ask_unverifiable`, and a snapshot that only names the objective
// in `objective_events_unreadable` diagnostics is treated the same
// way here, so no surface presents an unverifiable ask as pending.
import { isOwnerRequest } from './status-invariants.mjs';
import { questLeadOf } from './quest-lead.mjs';

// Mockup goal palette, in goal order, for goals without a colour.
export const GOAL_COLOURS = [
  '#acc394', '#94b7d2', '#dba27b', '#75beb6',
  '#bf97a7', '#b6a2d5', '#d0c181', '#cf8587',
];
export const DONE_SHOWN = 5;
export const ASK_SHORT = 90;
export const MISC_SUMMARY = 'I keep these tasks outside the larger quests. Only unfinished work appears here.';

const OPEN_HIDDEN = new Set(['done', 'canceled']);
// NOT-1924: Quest owner states. The producer's additive
// `lead_state` wins; a legacy/partial snapshot without one derives
// the state from its Sessions signals, and a lead with no signal
// at all is `unknown` (flagged, never silently running). No lead
// is `unowned` -- wakes fall back to the leader's main chat.
const LEAD_STATES = new Set(['running', 'ended', 'unknown']);
const LEAD_GONE = new Set([
  'gone', 'dead', 'confirmed_gone', 'confirmed-gone', 'ended',
  'canceled', 'cancelled',
]);
const LEAD_LIVE = new Set([
  'running', 'live', 'pending', 'accepted', 'uncertain',
  'active', 'in-flight', 'inflight', 'queued', 'open',
]);

function questOwner(quest, sessionStates) {
  const { lead } = questLeadOf(quest);
  if (!lead) return { lead: null, lead_state: 'unowned' };
  if (LEAD_STATES.has(quest.lead_state)) {
    return { lead, lead_state: quest.lead_state };
  }
  const raw = String(sessionStates.get(lead) || '').toLowerCase();
  if (LEAD_GONE.has(raw)) return { lead, lead_state: 'ended' };
  if (LEAD_LIVE.has(raw)) return { lead, lead_state: 'running' };
  return { lead, lead_state: 'unknown' };
}
const RUN_ENDED = new Set(['completed', 'done', 'failed', 'canceled', 'closed', 'lost']);
const WORKERS = { codex: 'Codex', claude: 'Claude', cursor: 'Cursor', muse: 'Muse' };

const str = (v) => (typeof v === 'string' ? v.trim() : '');

// Raw record IDs never reach the page: a parenthetical naming a
// ticket, run, PR or session is dropped, and a leading ticket key
// ("NOT-123: ") goes with it. The rest of the wording is kept.
const RAW_ID = String.raw`(?:\b[A-Z]{2,}-\d+\b|\br?run-[0-9A-Za-z-]{6,}|#\d+\b|\b[0-9a-f]{7,40}\b|\b(?:claude|codex|orca)(?:-rc)?:[0-9a-f-]{8,})`;
const RAW_PAREN = new RegExp(String.raw`\s*\((?=[^()]*${RAW_ID})[^()]*\)`, 'g');
const RAW_LEAD = /^(?:[A-Z]{2,}-\d+(?:\/\d+)*[:,]?\s+)+/;
function cleanLabel(text) {
  const t = str(text).replace(RAW_PAREN, '').replace(RAW_LEAD, '').replace(/\s{2,}/g, ' ').trim();
  return t || str(text);
}
export function readable(text) {
  const t = cleanLabel(text);
  return t ? t[0].toUpperCase() + t.slice(1) : str(text);
}
const rev = (o) => Number(o && o.revision) || 0;

function colourOf(goal, index) {
  const c = goal && goal.color;
  if (typeof c === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(c)) return c;
  return GOAL_COLOURS[index % GOAL_COLOURS.length];
}

export function isAsk(o) {
  return isOwnerRequest(o);
}

export function isLive(o) {
  if (OPEN_HIDDEN.has(o.status) || isAsk(o)) return false;
  if (o.signal_state === 'running' || o.signal_state === 'live') return true;
  return o.waiting_on === 'run' && !RUN_ENDED.has(o.signal_state);
}

export function isPlanned(o) {
  if (OPEN_HIDDEN.has(o.status) || isAsk(o) || isLive(o)) return false;
  // A finished run hands the objective back to its leader.
  if (o.waiting_on === 'run') return true;
  return o.status === 'active' && (o.waiting_on === 'none' || !o.waiting_on);
}

function workerOf(o) {
  if (isAsk(o)) return 'You';
  if (o.dealer_issue) return 'Dealer';
  const client = str(o.client).toLowerCase().split(/[^a-z]/)[0];
  return WORKERS[client] || (client ? client[0].toUpperCase() + client.slice(1) : 'Claude');
}

function task(o) {
  return {
    id: String(o.id),
    label: cleanLabel(str(o.label) || str(o.title)),
    ask: isAsk(o) ? str(o.ask) : '',
    live: isLive(o),
    planned: isPlanned(o),
    done: o.status === 'done',
    worker: workerOf(o),
    rev: rev(o),
  };
}

// Mockup order: open before done; asks, then live, then the rest;
// newest first within each tier (the service revision is the
// recency every record carries).
function sortTasks(tasks) {
  const tier = (t) => (t.done ? 0 : 1 + (t.ask ? 4 : 0) + (t.live ? 2 : 0) + (t.planned ? 1 : 0));
  return tasks.sort((a, b) => tier(b) - tier(a) || b.rev - a.rev);
}

function visibleTasks(objectives, { openOnly = false } = {}) {
  const shown = objectives.filter((o) => o && o.status !== 'canceled' && !(openOnly && o.status === 'done'));
  const tasks = sortTasks(shown.map((o) => task(o)));
  const open = tasks.filter((t) => !t.done);
  const done = tasks.filter((t) => t.done).slice(0, DONE_SHOWN);
  return [...open, ...done].map(({ rev: _r, ...t }) => t);
}

// Complete variant for the goal detail page (tack.goal.v1): every
// non-canceled objective, with no DONE_SHOWN cap. Detail rows must
// agree with the snapshot's progress counts, so a quest with more
// than five completed objectives keeps every check.
function completeTasks(objectives) {
  const shown = objectives.filter((o) => o && o.status !== 'canceled');
  const tasks = sortTasks(shown.map((o) => task(o)));
  return tasks.map(({ rev: _r, ...t }) => t);
}

// NOT-1963: the journal's real finished list beside the capped
// `tasks` above (which Tack views keep using unchanged). Every
// objective of the quest with status done, newest first, canceled
// excluded; its length is the Completed (N) count. The journal page
// renders this behind a closed disclosure instead of the loose
// finished rows the capped list used to show.
function completedTasksOf(objectives) {
  const done = (objectives || []).filter((o) => o && o.status === 'done');
  const tasks = sortTasks(done.map((o) => task(o)));
  return tasks.map(({ rev: _r, ...t }) => t);
}

export function journalModel(snapshot, { complete = false } = {}) {
  // Keep owner metadata separate from the second-person ask label.
  const named = str(snapshot && snapshot.owner && snapshot.owner.name);
  const owner = named && named !== str(snapshot && snapshot.leader) ? named : 'You';
  // Fail closed on objectives the server could not read events for
  // (see the module note): mark their entries unverifiable before
  // the shared predicate sees them, without mutating the snapshot.
  const unreadableIds = new Set();
  for (const d of (snapshot && snapshot.diagnostics) || []) {
    if (d && d.code === 'objective_events_unreadable') {
      const id = d.objective_id || d.id;
      if (id) unreadableIds.add(String(id));
    }
  }
  const asRead = (o) => (o && unreadableIds.has(String(o.id)) && o.ask_unverifiable !== true
    ? { ...o, ask_unverifiable: true }
    : o);
  // Sessions states by label, for deriving a partial snapshot's
  // Quest owner state when the producer carried no lead_state.
  const sessionStates = new Map();
  for (const sig of (snapshot && snapshot.signals) || []) {
    if (sig && sig.kind === 'session' && sig.key) {
      sessionStates.set(String(sig.key), sig.state ? String(sig.state) : '');
    }
  }
  const goals = {};
  const quests = [];
  const miscObjectives = [];
  // Goal-direct objectives: open work carrying a goal_id but no
  // quest (quest 'misc'), created goal-first. They belong under
  // their goal on the Board — never in Misc — while the Journal
  // misc list (no quest page to show them under) keeps them too.
  const goalDirect = new Map();
  let colourIndex = 0;
  for (const goal of (snapshot && snapshot.goals) || []) {
    const objectives = goal.objectives || [];
    const banner = str(goal.banner) || str(goal.title);
    const listed = goal.id !== 'none' && goal.state !== 'done' && banner;
    // Complete (goal detail) mode keeps the quests of done goals
    // too: opening a completed goal from the snapshot must show
    // its quests and checks, not an empty section beside a
    // nonzero progress count. The goals map (board listing)
    // keeps the journal's listed semantics in both modes.
    const questListed = complete ? (Boolean(goal.id) && goal.id !== 'none') : listed;
    if (listed) goals[goal.id] = [banner, colourOf(goal, colourIndex++), str(goal.title)];
    const byQuest = new Map();
    for (const o of objectives) {
      const key = o && o.quest ? String(o.quest) : '';
      if (!byQuest.has(key)) byQuest.set(key, []);
      byQuest.get(key).push(asRead(o));
    }
    const questIds = new Set();
    for (const q of goal.quests || []) {
      if (!questListed) continue;
      questIds.add(String(q.id));
      const mine = byQuest.get(String(q.id)) || [];
      const state = q.state || q.status;
      quests.push({
        id: String(q.id),
        title: readable(q.title),
        summary: str(q.summary),
        // NOT-1963: the two short summary lines under the title. The
        // snapshot already carries why/by/done_when (all nullable);
        // the page resolves fallbacks (summary, not recorded).
        why: str(q.why),
        by: str(q.by),
        done_when: str(q.done_when),
        goal: goal.id,
        done: state === 'done' || q.group === 'done',
        ...questOwner(q, sessionStates),
        tasks: complete ? completeTasks(mine) : visibleTasks(mine),
        completed_count: mine.filter((o) => o && o.status === 'done').length,
        completed_tasks: completedTasksOf(mine),
        updated: str(q.updated) || str(q.done),
      });
    }
    for (const [key, list] of byQuest) {
      if (!questIds.has(key)) miscObjectives.push(...list);
      // The same unmatched objectives also group under their goal
      // when one is named (explicit goal_id, else the snapshot
      // nesting under a listed goal): the Board renders them on
      // that goal's card and keeps them out of Board Misc.
      const goalId = questListed ? goal.id : null;
      for (const o of list) {
        if (questIds.has(key)) continue;
        const gid = (o && o.goal_id && goals[String(o.goal_id)])
          ? String(o.goal_id) : goalId;
        if (!gid) continue;
        if (!goalDirect.has(gid)) goalDirect.set(gid, []);
        goalDirect.get(gid).push(o);
      }
    }
  }
  // Latest-touched quest first, board order as the tiebreak.
  const ordered = quests
    .map((q, i) => [q, i])
    .sort(([a, ai], [b, bi]) => (a.updated === b.updated ? ai - bi : a.updated < b.updated ? 1 : -1))
    .map(([{ updated: _u, ...q }]) => q);
  return {
    owner,
    goals,
    quests: ordered,
    goalTasks: Object.fromEntries(
      [...goalDirect.entries()].map(([gid, list]) => [gid, complete ? completeTasks(list) : visibleTasks(list)]),
    ),
    misc: {
      id: 'misc',
      title: 'Miscellaneous',
      summary: MISC_SUMMARY,
      why: '',
      by: '',
      done_when: '',
      goal: '',
      done: false,
      lead: null,
      lead_state: 'unowned',
      tasks: visibleTasks(miscObjectives, { openOnly: true }),
      completed_count: 0,
      completed_tasks: [],
    },
  };
}

export function needsCount(model) {
  return [...model.quests.filter((q) => !q.done), model.misc]
    .reduce((n, q) => n + q.tasks.filter((t) => t.ask).length, 0);
}

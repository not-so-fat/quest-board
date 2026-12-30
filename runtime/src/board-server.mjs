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
  };
  return server;
}

// Python name, kept as an alias for ported callers.
export const makeServer = createBoardServer;
export const makeBoardServer = createBoardServer;

// Server-side page for the live board: the approved 2026-12-13
// journal mockup (rev 3) markup, verbatim, with its embedded
// snapshot replaced by the journal model built from this load's
// GET /v1/leaders/{leader}/board response (board-journal.mjs).
// Styles, font and script ship as /assets/*; the page script
// renders the top frame, the quest list and the selected quest
// from the injected JSON exactly as the mockup did. The Sessions
// list stays, collapsed below the journal.

import { journalModel, needsCount } from './board-journal.mjs';
import { questLeadOf } from './quest-lead.mjs';

export { journalModel, needsCount };

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#x27;');
}

// JSON inside <script type="application/json">: escape every '<'
// (and the line separators JS treats as newlines) so no value can
// close the script element or start a comment.
export function scriptJson(value) {
  return JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? Number(v) : v))
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function sessionRows(snapshot) {
  // Sessions only: run/dealer-issue signals are not sessions and
  // never appear here. Each row shows the lifecycle state and the
  // memory the board response carries, each as the literal
  // "unknown" when the response has no value for it.
  const rows = [];
  const seen = new Set();
  const memoryOf = (sig) => {
    const value = sig && sig.memory;
    return typeof value === 'string' && value ? value
      : typeof value === 'number' && Number.isFinite(value) ? String(value)
      : 'unknown';
  };
  for (const sig of snapshot.signals || []) {
    if (!sig || sig.kind !== 'session') continue;
    rows.push({
      label: String(sig.key || 'unknown'),
      state: sig.state ? String(sig.state) : 'unknown',
      memory: memoryOf(sig),
    });
    if (sig.key) seen.add(String(sig.key));
  }
  for (const goal of snapshot.goals || []) {
    // NOT-1924: a Quest lead with no Sessions signal still belongs
    // in the collapsed list, as unknown -- the same state its
    // journal row flags -- instead of being invisible there.
    for (const quest of goal.quests || []) {
      const { lead } = questLeadOf(quest);
      if (lead && !seen.has(String(lead))) {
        seen.add(String(lead));
        rows.push({ label: String(lead), state: 'unknown', memory: 'unknown' });
      }
    }
    for (const objective of goal.objectives || []) {
      if (objective && objective.session && !seen.has(String(objective.session))
        && objective.status !== 'done' && objective.status !== 'canceled') {
        seen.add(String(objective.session));
        rows.push({ label: String(objective.session), state: 'unknown', memory: 'unknown' });
      }
    }
  }
  return rows;
}

function sessionsSection(snapshot) {
  const rows = sessionRows(snapshot);
  const items = rows.map((r) => (
    `<li><span class="session-key">${esc(r.label)}</span>`
    + ` · <span class="session-memory">memory ${esc(r.memory)}</span>`
    + ` · <span class="session-state">${esc(r.state)}</span></li>`
  )).join('') || '<li>none</li>';
  return `<details class="sessions" id="sessions"><summary>Sessions (${rows.length})</summary><ul>${items}</ul></details>`;
}

export function renderPage(snapshot, { backHref = '', backLeader = '', moveToNewChat = false } = {}) {
  const model = journalModel(snapshot);
  // NOT-1924: the scoped leader identity rides the model so the
  // journal's Move-to-a-new-chat action posts the same leader the
  // server rendered. The action itself is advertised only when
  // the server says the box supports it (an action command is
  // configured); without support the flag is absent and board.js
  // renders no button.
  model.leader = String(backLeader || snapshot.leader || '');
  if (moveToNewChat) model.move_to_new_chat = true;
  const title = snapshot.title || 'Quests';
  // Scoped Journal (tack.scope.v1): the Board -> Journal link must
  // always have a path back to the same scoped board. When the
  // server supplies backHref, render that nav (with every filter
  // preserved in the href; board.js re-applies the live quest
  // selection as #quest=<leader>::<quest>). Without it the
  // standalone journal is unchanged.
  const leaderForBack = String(backLeader || snapshot.leader || '');
  const backNav = backHref
    ? `<nav class="tack-journal-nav" aria-label="Tack"><a class="tack-journal-back" id="tack-journal-back" data-tack-leader="${esc(leaderForBack)}" href="${esc(backHref)}">← Board</a></nav>`
    : '';
  return `<!doctype html><html lang=en><head><meta charset=utf-8><meta name=viewport content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="300">
<title>${esc(title)}</title>
<link rel="icon" href="/assets/favicon.svg" type="image/svg+xml">
<link rel="preload" href="/assets/barlow-condensed-medium.ttf" as="font" type="font/ttf" crossorigin>
<link rel="stylesheet" href="/assets/board.css">
</head><body data-revision="${esc(snapshot.revision ?? '')}" data-needs-count="${needsCount(model)}">
${backNav}
<main class="board journal"><header><div class=switch><button id=prev aria-label="Previous quest"><svg viewBox="0 0 20 24"><path d="M3 12 16 2V22Z M10 7 15 12 10 17"/></svg></button>Quests<button id=next aria-label="Next quest"><svg viewBox="0 0 20 24"><path d="M17 12 4 2V22Z M10 7 5 12 10 17"/></svg></button></div><button id=needs></button><div class=key></div><div class=goals></div></header>
<div class=frame><nav aria-label="Quest list"><div id=list></div><div id=misc></div><details><summary>Completed</summary><div id=completed></div></details></nav>
<article><button id=back>‹ &nbsp; Quests</button><div id=page tabindex=0></div></article></div></main>
${sessionsSection(snapshot)}
<script id="data" type="application/json">${scriptJson(model)}</script>
<script src="/assets/board.js"></script>
</body></html>
`;
}

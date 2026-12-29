// Server-side rendering of a board response to the journal page
// (NOT-1686). Ported design: goal colour bar + legend, NEEDS YOU
// (n) cycling to the next owner ask, latest active quest first
// with n/m done, objective rows with filled/hollow state marks
// whose click opens initially-closed detail (answer + continue),
// and session signals below the quests. All data comes from the
// one GET /v1/leaders/{leader}/board response; the page only
// counts and orders the rows that response carries.

export const GROUP_LABELS = [
  ['needs-you', 'Needs you'],
  ['left-to-do', 'Left to do'],
  ['in-flight', 'In flight'],
  ['waiting', 'Waiting'],
];

// Presentation palette used only when a goal carries no colour of
// its own in the board response.
const GOAL_PALETTE = [
  '#b3261e', '#2471a3', '#229954', '#b9770e',
  '#7d3c98', '#117a65', '#935116', '#566573',
];

function esc(value) {
  const text = value === null || value === undefined ? 'None'
    : value === true ? 'True'
    : value === false ? 'False'
    : String(value);
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#x27;');
}

function goalColour(goal, index) {
  const colour = goal && goal.color;
  if (typeof colour === 'string' && (/^#[0-9a-fA-F]{3,8}$/.test(colour) || /^[a-zA-Z]+$/.test(colour))) {
    return colour;
  }
  return GOAL_PALETTE[index % GOAL_PALETTE.length];
}

// An objective needs the owner when the board response says it is
// waiting on the owner and carries an ask. This is the count the
// NEEDS YOU (n) button shows.
export function needsYou(objective) {
  return !!objective
    && objective.waiting_on === 'owner'
    && typeof objective.ask === 'string'
    && objective.ask.length > 0;
}

function stateMark(objective) {
  if (objective.status === 'done') {
    return '<span class="mark mark-done" role="img" aria-label="Done">✓</span>';
  }
  const signal = objective.signal_state;
  if (signal === 'running' || signal === 'live') {
    return '<span class="mark mark-running" role="img" aria-label="Running">◀</span>';
  }
  const label = objective.status === 'active' || !objective.status ? 'Planned' : String(objective.status);
  return `<span class="mark mark-planned" role="img" aria-label="${esc(label)}">◁</span>`;
}

function metaLine(entries) {
  const kept = entries.filter((e) => e);
  return kept.length ? `<p class="meta">${kept.join(' · ')}</p>` : '';
}

function actionButtons(goalId, quest, objective) {
  const questId = (objective && objective.quest) || (quest && quest.id) || '';
  const objectiveId = objective ? ` data-objective-id="${esc(objective.id)}"` : '';
  if (objective) {
    if (!questId) return '';
    const buttons = [];
    // A counted ask (waiting on the owner with an ask) can be
    // answered right here: the typed value travels in the POST
    // /actions/answer payload (see assets/board.js).
    if (needsYou(objective)) {
      buttons.push(
        `<textarea class="answer-input" data-answer-input="${esc(objective.id)}" rows="2" placeholder="Your answer" aria-label="Your answer to: ${esc(objective.ask || objective.title)}"></textarea>`
        + `<button type="button" class="action answer" data-action="answer" data-goal-id="${esc(goalId)}" data-quest-id="${esc(questId)}"${objectiveId}>Answer</button>`,
      );
    }
    buttons.push(`<button type="button" class="action continue" data-action="resume" data-goal-id="${esc(goalId)}" data-quest-id="${esc(questId)}"${objectiveId}>Continue</button>`);
    return buttons.join('');
  }
  return [['hold', 'Hold'], ['start', 'Start'], ['resume', 'Resume']]
    .map(([name, label]) => `<button type="button" class="action" data-action="${name}" data-goal-id="${esc(goalId)}" data-quest-id="${esc(questId)}">${label}</button>`)
    .join('');
}

function objectiveRow(goalId, quest, objective) {
  const needs = needsYou(objective);
  const parts = [
    `<details class="objective" data-objective-id="${esc(objective.id)}"${needs ? ' data-needs-you="true"' : ''}>`,
    `<summary><span class="objective-head">${stateMark(objective)}<span class="objective-title">${esc(objective.title)}</span>`
      + `${needs ? '<span class="ask-badge">asks you</span>' : ''}</span></summary>`,
    '<div class="objective-detail">',
  ];
  if (objective.detail) parts.push(`<p class="detail">${esc(objective.detail)}</p>`);
  const ask = objective.ask || (quest && quest.ask);
  if (ask) parts.push(`<p class="ask">Ask: ${esc(ask)}</p>`);
  const answer = objective.latest_answer || (quest && quest.latest_answer);
  if (answer) parts.push(`<p class="answer">Answer: ${esc(answer)}</p>`);
  const next = objective.next || (quest && quest.next);
  if (next) parts.push(`<p class="next">Next: ${esc(next)}</p>`);
  const meta = [];
  if (objective.status) meta.push(esc(objective.status));
  if (objective.waiting_on) meta.push(`waiting on ${esc(objective.waiting_on)}`);
  if (objective.check_by) meta.push(`check by ${esc(objective.check_by)}`);
  if (objective.session) meta.push(esc(objective.session));
  if (objective.signal_state && objective.signal_state !== 'unknown') meta.push(esc(objective.signal_state));
  if (meta.length) parts.push(metaLine(meta));
  parts.push(`<p class="actions">${actionButtons(goalId, quest, objective)}<span class="action-result" role="status"></span></p>`);
  parts.push('</div></details>');
  return parts.join('\n');
}

function sortQuests(quests) {
  // Latest active quest first: active/in-flight quests before the
  // rest, newest `updated` first within each tier, board order as
  // the tiebreak.
  const active = (q) => {
    const state = q.status || q.state || '';
    return state === 'active' || q.group === 'in-flight' || q.group === 'needs-you';
  };
  return quests
    .map((q, i) => [q, i])
    .sort(([a, ai], [b, bi]) => {
      if (active(a) !== active(b)) return active(a) ? -1 : 1;
      // Compare activity as instants, not strings: board stamps may
      // carry different UTC offsets for the same wall-clock day, and
      // lexicographic order would then misrank them.
      const at = Date.parse(a.updated || '');
      const bt = Date.parse(b.updated || '');
      if (!Number.isNaN(at) && !Number.isNaN(bt)) {
        if (at !== bt) return bt - at;
      } else {
        const au = typeof a.updated === 'string' ? a.updated : '';
        const bu = typeof b.updated === 'string' ? b.updated : '';
        if (au !== bu) return au < bu ? 1 : -1;
      }
      return ai - bi;
    })
    .map(([q]) => q);
}

function questBlock(goal, quest, objectives, index) {
  const mine = objectives.filter((o) => o.quest === quest.id);
  const doneCount = mine.filter((o) => o.status === 'done').length;
  const parts = [
    `<article class="quest" data-task-id="${esc(quest.id)}" data-group="${esc(quest.group || 'left-to-do')}">`,
    `<div class="quest-head"><h3>${esc(quest.title)}</h3>`
      + (mine.length ? `<span class="quest-done">${doneCount}/${mine.length} done</span>` : '')
      + '</div>',
  ];
  const meta = [];
  if (quest.status || quest.state) meta.push(esc(quest.status || quest.state));
  if (quest.updated) meta.push(`updated ${esc(quest.updated)}`);
  if (quest.check_by) meta.push(`check by ${esc(quest.check_by)}`);
  if (meta.length) parts.push(metaLine(meta));
  if (quest.ask) parts.push(`<p class="ask">Ask: ${esc(quest.ask)}</p>`);
  if (quest.latest_answer) parts.push(`<p class="answer">Answer: ${esc(quest.latest_answer)}</p>`);
  if (quest.next) parts.push(`<p class="next">Next: ${esc(quest.next)}</p>`);
  const evidence = quest.evidence || [];
  if (evidence.length) {
    parts.push(`<ul class="evidence">${evidence.map((e) => `<li>${esc(e)}</li>`).join('')}</ul>`);
  }
  for (const objective of mine) parts.push(objectiveRow(goal.id, quest, objective));
  parts.push(`<p class="actions">${actionButtons(goal.id, quest, null)}<span class="action-result" role="status"></span></p>`);
  parts.push('</article>');
  return { html: parts.join('\n'), mine, index };
}

function goalSection(goal, index) {
  const colour = goalColour(goal, index);
  const objectives = goal.objectives || [];
  const quests = goal.quests || [];
  const parts = [
    `<section class="goal" id="goal-${esc(goal.id)}">`,
    `<div class="goal-bar" style="background:${esc(colour)}"><h2>${esc(goal.title)}</h2></div>`,
  ];
  if (goal.why) parts.push(`<p class="why">Why: ${esc(goal.why)}</p>`);
  if (goal.done_when) parts.push(`<p class="done-when">Done when: ${esc(goal.done_when)}</p>`);
  const grouped = new Set();
  const blocks = sortQuests(quests).map((quest, qi) => {
    const block = questBlock(goal, quest, objectives, qi);
    for (const o of block.mine) grouped.add(o.id);
    return block.html;
  });
  parts.push(...blocks);
  // Objectives the board carries under the goal but under no quest
  // listed there still belong on the journal, in board order.
  const ungrouped = objectives.filter((o) => !grouped.has(o.id));
  if (ungrouped.length) {
    parts.push('<div class="quest ungrouped"><div class="quest-head"><h3>Objectives</h3></div>');
    for (const objective of ungrouped) parts.push(objectiveRow(goal.id, null, objective));
    parts.push('</div>');
  }
  const done = goal.done || [];
  if (done.length) {
    const items = done.map((d) => `<li>${esc(d.title)} <span class="meta">${esc('date' in d ? d.date : '')}</span></li>`).join('');
    parts.push(`<h3 class="group">Done (${done.length})</h3><ul class="done-list">${items}</ul>`);
  }
  parts.push('</section>');
  return parts.join('\n');
}

function sessionsSection(snapshot) {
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
    const label = sig.key || 'unknown';
    rows.push({
      label: String(label), kind: 'session',
      state: sig.state ? String(sig.state) : 'unknown',
      memory: memoryOf(sig),
    });
    if (sig.key) seen.add(String(sig.key));
  }
  for (const goal of snapshot.goals || []) {
    for (const objective of goal.objectives || []) {
      if (objective.session && !seen.has(String(objective.session))) {
        seen.add(String(objective.session));
        rows.push({ label: String(objective.session), kind: 'session', state: 'unknown', memory: 'unknown' });
      }
    }
  }
  if (!rows.length) rows.push({ label: 'unknown', kind: 'session', state: 'unknown', memory: 'unknown' });
  const items = rows.map((r) => (
    `<li><span class="session-kind">${esc(r.kind)}</span> <span class="session-key">${esc(r.label)}</span>`
    + ` <span class="session-memory">memory ${esc(r.memory || 'unknown')}</span>`
    + ` <span class="session-state">${esc(r.state || 'unknown')}</span></li>`
  )).join('');
  const overall = snapshot.signal_state === 'unknown' ? ' <span class="meta">(signal state: unknown)</span>' : '';
  return `<section class="sessions" id="sessions"><h2>Sessions</h2>${overall}<ul>${items}</ul></section>`;
}

export function renderPage(snapshot) {
  const title = snapshot.title || 'Quest Board';
  const owner = (snapshot.owner || {}).name ?? '';
  const goals = snapshot.goals ?? [];
  let needs = 0;
  for (const goal of goals) {
    for (const o of goal.objectives || []) {
      if (needsYou(o)) needs += 1;
    }
  }
  const legend = goals.map((goal, i) => (
    `<span class="legend-item"><i class="legend-swatch" style="background:${esc(goalColour(goal, i))}"></i>${esc(goal.title)}</span>`
  )).join('');
  const sections = goals.map((g, i) => goalSection(g, i)).join('\n');
  const ownerLine = owner ? `<p class="owner">${esc(owner)}</p>` : '';
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="300">
<title>${esc(title)}</title>
<link rel="icon" href="/assets/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/assets/board.css">
</head>
<body>
<main class="board journal">
<header>
<div class="topbar">
<nav class="legend" aria-label="Goal legend">${legend}</nav>
<button type="button" class="needs-you" id="needs-you" data-needs-count="${needs}" aria-label="Cycle to the next item waiting on you">NEEDS YOU (${needs})</button>
</div>
<h1>${esc(title)}</h1>
${ownerLine}
<p class="meta">Snapshot generated ${esc('generated_at' in snapshot ? snapshot.generated_at : '')} · refreshes every 300 seconds</p>
</header>
${sections}
${sessionsSection(snapshot)}
</main>
<script src="/assets/board.js" defer></script>
</body>
</html>
`;
}

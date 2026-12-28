// Server-side rendering of a validated snapshot to one HTML page.
// Port of src/quest_board/render.py: same groups, same placement,
// same escaping (html.escape with quote=True).

export const GROUP_LABELS = [
  ['needs-you', 'Needs you'],
  ['left-to-do', 'Left to do'],
  ['in-flight', 'In flight'],
  ['waiting', 'Waiting'],
];

function esc(value) {
  // Python str() for the scalar spellings html.escape would see.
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

function questCard(goalId, quest) {
  const group = quest.group || 'left-to-do';
  let badge = '';
  if (quest.waiting_on === 'human' || group === 'needs-you') {
    badge = '<b class="bang" role="img" aria-label="Waiting on human">WAITING ON HUMAN</b> ';
  }
  const parts = [
    `<article class="quest" data-task-id="${esc(quest.id)}" data-group="${esc(group)}">`,
    `<h3>${badge}${esc(quest.title)}</h3>`,
  ];
  const meta = [];
  if (quest.status) meta.push(esc(quest.status));
  if (quest.updated) meta.push(`updated ${esc(quest.updated)}`);
  if (quest.check_by) meta.push(`check by ${esc(quest.check_by)}`);
  if (meta.length) parts.push(`<p class="meta">${meta.join(' · ')}</p>`);
  if (quest.ask) parts.push(`<p class="ask">Ask: ${esc(quest.ask)}</p>`);
  if (quest.latest_answer) parts.push(`<p class="answer">Latest answer: ${esc(quest.latest_answer)}</p>`);
  if (quest.next) parts.push(`<p class="next">Next: ${esc(quest.next)}</p>`);
  const evidence = quest.evidence || [];
  if (evidence.length) {
    const items = evidence.map((e) => `<li>${esc(e)}</li>`).join('');
    parts.push(`<ul class="evidence">${items}</ul>`);
  }
  const actions = [['hold', 'Hold'], ['start', 'Start'], ['resume', 'Resume']]
    .map(([name, label]) => `<button type="button" class="action" data-action="${name}" data-goal-id="${esc(goalId)}" data-quest-id="${esc(quest.id)}">${label}</button>`)
    .join('');
  parts.push(`<p class="actions">${actions}<span class="action-result" role="status"></span></p>`);
  parts.push('</article>');
  return parts.join('\n');
}

function goalSection(goal) {
  const parts = [`<section class="goal" id="goal-${esc(goal.id)}">`];
  parts.push(`<h2>${esc(goal.id)} · ${esc(goal.title)}</h2>`);
  if (goal.why) parts.push(`<p class="why">Why: ${esc(goal.why)}</p>`);
  if (goal.done_when) parts.push(`<p class="done-when">Done when: ${esc(goal.done_when)}</p>`);
  const objectives = goal.objectives || [];
  if (objectives.length) {
    const items = objectives.map((objective) => {
      const detail = objective.detail ? ` — ${esc(objective.detail)}` : '';
      return `<li><b>${esc(objective.id)}</b> ${esc(objective.title)}${detail}</li>`;
    });
    parts.push(`<ol class="objectives">${items.join('')}</ol>`);
  }
  const quests = goal.quests || [];
  for (const [groupKey, label] of GROUP_LABELS) {
    const members = quests.filter((q) => (q.group || 'left-to-do') === groupKey);
    if (!members.length) continue;
    parts.push(`<h3 class="group">${label} (${members.length})</h3>`);
    parts.push('<div class="quests">');
    for (const q of members) parts.push(questCard(goal.id, q));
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

export function renderPage(snapshot) {
  const title = snapshot.title || 'Quest Board';
  const owner = (snapshot.owner || {}).name ?? '';
  let needs = 0;
  for (const goal of snapshot.goals ?? []) {
    for (const q of goal.quests || []) {
      if ((q.group || 'left-to-do') === 'needs-you') needs += 1;
    }
  }
  const sections = (snapshot.goals ?? []).map((g) => goalSection(g)).join('\n');
  const ownerLine = owner ? `<p class="owner">${esc(owner)}</p>` : '';
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="300">
<title>${esc(title)}</title>
<link rel="stylesheet" href="/assets/board.css">
</head>
<body>
<main class="board">
<header>
<h1>${esc(title)}</h1>
${ownerLine}
<p class="meta">Snapshot generated ${esc('generated_at' in snapshot ? snapshot.generated_at : '')} · refreshes every 300 seconds</p>
<p class="needs" data-count="${needs}">Needs you (${needs})</p>
</header>
${sections}
</main>
<script src="/assets/board.js" defer></script>
</body>
</html>
`;
}

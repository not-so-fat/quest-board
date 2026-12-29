// Journal interactions: NEEDS YOU cycling and board actions.
// Actions keep the POST /actions/<name> envelope (NOT-1660):
// JSON body {goal_id, quest_id[, objective_id][, answer]}; a
// successful write reloads so the next load reflects it. The
// answer action carries the value typed into that objective's
// answer field as payload.answer.
(function () {
  let needsIndex = -1;

  function cycleNeedsYou() {
    const targets = [...document.querySelectorAll('[data-needs-you="true"]')];
    if (!targets.length) return;
    needsIndex = (needsIndex + 1) % targets.length;
    for (const t of targets) t.classList.remove('needs-focus');
    const target = targets[needsIndex];
    target.open = true;
    target.classList.add('needs-focus');
    target.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }

  const needsButton = document.getElementById('needs-you');
  if (needsButton) needsButton.addEventListener('click', cycleNeedsYou);

  document.addEventListener('click', async (event) => {
    const button = event.target.closest('button.action');
    if (!button) return;
    const container = button.closest('.objective, .quest') || document;
    const result = container.querySelector('.action-result');
    const payload = {
      goal_id: button.dataset.goalId,
      quest_id: button.dataset.questId,
    };
    if (button.dataset.objectiveId) payload.objective_id = button.dataset.objectiveId;
    if (button.dataset.action === 'answer') {
      // Read the answer field belonging to this objective, not just
      // the first answer field on the page.
      const selector = button.dataset.objectiveId
        ? '[data-answer-input="' + button.dataset.objectiveId + '"]'
        : '[data-answer-input]';
      const input = container.querySelector(selector)
        || document.querySelector(selector);
      const value = input ? input.value.trim() : '';
      if (!value) {
        if (result) result.textContent = 'Write an answer first';
        return;
      }
      payload.answer = value;
    }
    button.disabled = true;
    try {
      const response = await fetch(`/actions/${button.dataset.action}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await response.json().catch(() => ({}));
      if (response.ok && data.ok !== false) {
        if (result) result.textContent = 'Done';
        window.location.reload();
      } else if (result) {
        result.textContent = 'Failed';
      }
    } catch {
      if (result) result.textContent = 'Failed';
    } finally {
      button.disabled = false;
    }
  });
})();

// Wire board action buttons to POST /actions/<name>.
document.addEventListener("click", async (event) => {
  const button = event.target.closest("button.action");
  if (!button) return;
  const result = button.parentElement.querySelector(".action-result");
  const payload = {
    goal_id: button.dataset.goalId,
    quest_id: button.dataset.questId,
  };
  button.disabled = true;
  try {
    const response = await fetch(`/actions/${button.dataset.action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await response.json().catch(() => ({}));
    result.textContent = response.ok && data.ok !== false ? "Done" : "Failed";
  } catch {
    result.textContent = "Failed";
  } finally {
    button.disabled = false;
  }
});

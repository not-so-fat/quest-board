"""Server-side rendering of a validated snapshot to one HTML page."""
import html
import time
from datetime import datetime, timezone

GROUP_LABELS = [
    ("needs-you", "Needs you"),
    ("left-to-do", "Left to do"),
    ("in-flight", "In flight"),
    ("waiting", "Waiting"),
]


def _esc(value):
    return html.escape(str(value), quote=True)


def _parse_epoch(value):
    if not isinstance(value, str) or not value.strip():
        return None
    text = value.strip()
    if text.endswith(("Z", "z")):
        text = text[:-1] + "+00:00"
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.timestamp()


def format_age(seconds):
    total = max(0, int(seconds))
    if total < 5:
        return "just now"
    if total < 60:
        return f"{total} sec ago"
    if total < 3600:
        return f"{total // 60} min ago"
    if total < 86400:
        return f"{total // 3600} hr ago"
    days = total // 86400
    return "1 day ago" if days == 1 else f"{days} days ago"


def _metadata_line(snapshot, fetched_at=None, now=None, age_seconds=None):
    generated = snapshot.get("generated_at", "") or ""
    gen_epoch = _parse_epoch(generated)
    phrase = None
    from_generation = False
    if age_seconds is not None:
        phrase = format_age(age_seconds)
        from_generation = gen_epoch is not None
    elif now is not None and gen_epoch is not None:
        phrase = format_age(now - gen_epoch)
        from_generation = True
    elif fetched_at is not None and now is not None:
        phrase = format_age(now - fetched_at)
    elif gen_epoch is not None:
        phrase = format_age(time.time() - gen_epoch)
        from_generation = True
    if phrase is not None and from_generation:
        return (
            f"Snapshot generated {_esc(generated)} · {_esc(phrase)}"
            " · refreshes every 300 seconds"
        )
    if phrase is not None:
        return f"Cached {_esc(phrase)} · refreshes every 300 seconds"
    if generated:
        return (
            f"Snapshot generated {_esc(generated)} · refreshes every 300 seconds"
        )
    return "refreshes every 300 seconds"


def _quest_card(goal_id, quest):
    group = quest.get("group") or "left-to-do"
    badge = ""
    if quest.get("waiting_on") == "human" or group == "needs-you":
        badge = '<b class="bang" role="img" aria-label="Waiting on human">WAITING ON HUMAN</b> '
    parts = [
        f'<article class="quest" data-task-id="{_esc(quest["id"])}" data-group="{_esc(group)}">',
        f'<h3>{badge}{_esc(quest["title"])}</h3>',
    ]
    meta = []
    if quest.get("status"):
        meta.append(_esc(quest["status"]))
    if quest.get("updated"):
        meta.append("updated " + _esc(quest["updated"]))
    if quest.get("check_by"):
        meta.append("check by " + _esc(quest["check_by"]))
    if meta:
        parts.append(f'<p class="meta">{" · ".join(meta)}</p>')
    if quest.get("ask"):
        parts.append(f'<p class="ask">Ask: {_esc(quest["ask"])}</p>')
    if quest.get("latest_answer"):
        parts.append(f'<p class="answer">Latest answer: {_esc(quest["latest_answer"])}</p>')
    if quest.get("next"):
        parts.append(f'<p class="next">Next: {_esc(quest["next"])}</p>')
    evidence = quest.get("evidence") or []
    if evidence:
        items = "".join(f"<li>{_esc(e)}</li>" for e in evidence)
        parts.append(f'<ul class="evidence">{items}</ul>')
    actions = "".join(
        f'<button type="button" class="action" data-action="{name}" '
        f'data-goal-id="{_esc(goal_id)}" data-quest-id="{_esc(quest["id"])}">{label}</button>'
        for name, label in (("hold", "Hold"), ("start", "Start"), ("resume", "Resume"))
    )
    parts.append(f'<p class="actions">{actions}<span class="action-result" role="status"></span></p>')
    parts.append("</article>")
    return "\n".join(parts)


def _goal_section(goal):
    parts = [f'<section class="goal" id="goal-{_esc(goal["id"])}">']
    parts.append(f"<h2>{_esc(goal['id'])} · {_esc(goal['title'])}</h2>")
    if goal.get("why"):
        parts.append(f'<p class="why">Why: {_esc(goal["why"])}</p>')
    if goal.get("done_when"):
        parts.append(f'<p class="done-when">Done when: {_esc(goal["done_when"])}</p>')
    objectives = goal.get("objectives") or []
    if objectives:
        items = []
        for objective in objectives:
            detail = f" — {_esc(objective['detail'])}" if objective.get("detail") else ""
            items.append(f"<li><b>{_esc(objective['id'])}</b> {_esc(objective['title'])}{detail}</li>")
        parts.append(f'<ol class="objectives">{"".join(items)}</ol>')
    quests = goal.get("quests") or []
    for group_key, label in GROUP_LABELS:
        members = [q for q in quests if (q.get("group") or "left-to-do") == group_key]
        if not members:
            continue
        parts.append(f'<h3 class="group">{label} ({len(members)})</h3>')
        parts.append('<div class="quests">')
        parts.extend(_quest_card(goal["id"], q) for q in members)
        parts.append("</div>")
    done = goal.get("done") or []
    if done:
        items = "".join(
            f"<li>{_esc(d['title'])} <span class=\"meta\">{_esc(d.get('date', ''))}</span></li>"
            for d in done
        )
        parts.append(f'<h3 class="group">Done ({len(done)})</h3><ul class="done-list">{items}</ul>')
    parts.append("</section>")
    return "\n".join(parts)


def render_page(snapshot, *, fetched_at=None, now=None, age_seconds=None):
    """Render a validated snapshot dict to a full HTML page.

    ``now``/``fetched_at`` are epoch seconds (the server passes its clock);
    when the snapshot's ``generated_at`` parses, the metadata line ages
    from generation time, otherwise it is labelled as cache age.
    """
    title = snapshot.get("title") or "Quest Board"
    owner = (snapshot.get("owner") or {}).get("name", "")
    needs = sum(
        1
        for goal in snapshot.get("goals", [])
        for q in goal.get("quests") or []
        if (q.get("group") or "left-to-do") == "needs-you"
    )
    sections = "\n".join(_goal_section(g) for g in snapshot.get("goals", []))
    owner_line = f'<p class="owner">{_esc(owner)}</p>' if owner else ""
    return f"""<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="300">
<title>{_esc(title)}</title>
<link rel="stylesheet" href="/assets/board.css">
</head>
<body>
<main class="board">
<header>
<h1>{_esc(title)}</h1>
{owner_line}
<p class="meta">{_metadata_line(snapshot, fetched_at=fetched_at, now=now, age_seconds=age_seconds)}</p>
<p class="needs" data-count="{needs}">Needs you ({needs})</p>
</header>
{sections}
</main>
<script src="/assets/board.js" defer></script>
</body>
</html>
"""

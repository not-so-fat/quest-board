"""Load and validate quest-board-snapshot/1 documents.

The canonical JSON Schema copy lives in schema/quest-board-snapshot-1.schema.json;
this module is the dependency-free validator the server runs on every
snapshot it is handed, so a malformed document fails closed with a
readable SnapshotError instead of a half-rendered page.
"""
import shlex
import subprocess

SNAPSHOT_SCHEMA = "quest-board-snapshot/1"
GROUPS = ("needs-you", "left-to-do", "in-flight", "waiting", "done")
GOAL_STATES = ("active", "paused", "done")


class SnapshotError(ValueError):
    """Raised when a snapshot command fails or its output is invalid."""


def _require_str(obj, field, where):
    value = obj.get(field)
    if not isinstance(value, str) or not value:
        raise SnapshotError(f"{where}: {field!r} must be a non-empty string")
    return value


def _optional_str(obj, field, where):
    value = obj.get(field)
    if value is not None and not isinstance(value, str):
        raise SnapshotError(f"{where}: {field!r} must be a string")


def _check_item(obj, where, need_detail=False):
    if not isinstance(obj, dict):
        raise SnapshotError(f"{where}: must be an object")
    _require_str(obj, "id", where)
    _require_str(obj, "title", where)
    if need_detail:
        _optional_str(obj, "detail", where)


def validate_snapshot(data):
    """Validate a parsed snapshot document; raise SnapshotError if bad."""
    if not isinstance(data, dict):
        raise SnapshotError("snapshot: top level must be an object")
    if data.get("schema") != SNAPSHOT_SCHEMA:
        raise SnapshotError(
            f"snapshot: schema must be {SNAPSHOT_SCHEMA!r}, got {data.get('schema')!r}"
        )
    _require_str(data, "generated_at", "snapshot")
    goals = data.get("goals")
    if not isinstance(goals, list):
        raise SnapshotError("snapshot: 'goals' must be an array")
    owner = data.get("owner")
    if owner is not None:
        if not isinstance(owner, dict):
            raise SnapshotError("snapshot: 'owner' must be an object")
        _require_str(owner, "name", "snapshot.owner")
    for gi, goal in enumerate(goals):
        _validate_goal(goal, f"goals[{gi}]")
    return data


def _validate_goal(goal, where):
    if not isinstance(goal, dict):
        raise SnapshotError(f"{where}: must be an object")
    _require_str(goal, "id", where)
    _require_str(goal, "title", where)
    state = goal.get("state")
    if state is not None and state not in GOAL_STATES:
        raise SnapshotError(f"{where}: state must be one of {GOAL_STATES}, got {state!r}")
    priority = goal.get("priority")
    if priority is not None and not isinstance(priority, int):
        raise SnapshotError(f"{where}: priority must be an integer")
    for field in ("why", "done_when"):
        _optional_str(goal, field, where)
    objectives = goal.get("objectives", [])
    if not isinstance(objectives, list):
        raise SnapshotError(f"{where}: objectives must be an array")
    for oi, objective in enumerate(objectives):
        _check_item(objective, f"{where}.objectives[{oi}]", need_detail=True)
    quests = goal.get("quests", [])
    if not isinstance(quests, list):
        raise SnapshotError(f"{where}: quests must be an array")
    for qi, quest in enumerate(quests):
        _validate_quest(quest, f"{where}.quests[{qi}]")
    done = goal.get("done", [])
    if not isinstance(done, list):
        raise SnapshotError(f"{where}: done must be an array")
    for di, item in enumerate(done):
        _check_item(item, f"{where}.done[{di}]")
        _optional_str(item, "date", f"{where}.done[{di}]")


def _validate_quest(quest, where):
    if not isinstance(quest, dict):
        raise SnapshotError(f"{where}: must be an object")
    _require_str(quest, "id", where)
    _require_str(quest, "title", where)
    group = quest.get("group")
    if group is not None and group not in GROUPS:
        raise SnapshotError(f"{where}: group must be one of {GROUPS}, got {group!r}")
    for field in ("status", "waiting_on", "next", "updated", "check_by", "ask", "latest_answer", "session"):
        _optional_str(quest, field, where)
    evidence = quest.get("evidence", [])
    if evidence is not None and (
        not isinstance(evidence, list) or not all(isinstance(e, str) for e in evidence)
    ):
        raise SnapshotError(f"{where}: evidence must be an array of strings")


def run_snapshot_cmd(cmd, timeout=10):
    """Run a snapshot command (no shell), parse and validate its stdout."""
    import json

    argv = shlex.split(cmd)
    if not argv:
        raise SnapshotError("snapshot command is empty")
    try:
        proc = subprocess.run(
            argv, capture_output=True, text=True, timeout=timeout, check=False
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise SnapshotError(f"snapshot command failed to run: {exc}") from exc
    if proc.returncode != 0:
        detail = (proc.stderr or "").strip().splitlines()
        raise SnapshotError(
            f"snapshot command exited {proc.returncode}"
            + (f": {detail[-1][:200]}" if detail else "")
        )
    try:
        data = json.loads(proc.stdout)
    except json.JSONDecodeError as exc:
        raise SnapshotError(f"snapshot command did not print JSON: {exc}") from exc
    return validate_snapshot(data)

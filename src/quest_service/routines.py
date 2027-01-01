"""Scheduled routines inside the quest service (NOT-1629).

A routine is a persisted schedule owned by one leader. When the
service clock reaches a due instant, ``tick`` fires the routine by
the same routine-objective creation path manual ``form=routine``
creation uses (``insert_routine_objective``): an ordinary objective
carrying ``routine_id``/``routine_firing_id`` and ``wake=true``,
plus one ``routine.fired`` journal event — the wake. The firing is
keyed by (leader, routine, due instant) in the firing ledger, so
retries and restarts produce exactly one objective per occurrence.
Manual fire goes through the same creation path under a separate
``manual`` key and never consumes the scheduled slot.

Schedule forms (all evaluated in the routine's own time zone):
``daily HH:MM``, ``HH:MM``, ``weekly <mon..sun> HH:MM``, and a
five-field cron subset ``<minute> <hour> * * <dow>`` with numeric
minute/hour and ``dow`` one of ``*``, a number (0=Sunday) or a
comma list of numbers. On a tick, only the most recent due instant
at or before now fires (catch-up fires the latest missed occurrence
once); dues before the routine was created or last enabled never
fire, which is what makes a paused occurrence stay skipped after
resume. A routine with ``hosted_scheduler=true`` is owned by the
hosted scheduler: enabling it locally is refused
(``scheduler_conflict``) and ticks never fire it — never both
schedulers for one routine.
"""
import copy
import hashlib
import json
import re
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from .errors import ApiError
from .repository import merge_objective_fields

ROUTINE_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]*$")
_WEEKDAYS = {"mon": 0, "tue": 1, "wed": 2, "thu": 3, "fri": 4,
             "sat": 5, "sun": 6}
_PLACEHOLDERS = {"", "?", "...", "todo", "tbd", "wip", "n/a", "none", "null"}


def _readable(value):
    return isinstance(value, str) and value.strip().lower() not in _PLACEHOLDERS \
        and any(c.isalnum() for c in value.strip())


def _err(status, code, message, field=None):
    return ApiError(status, code, message, field)


def _event(repo, clock, etype, leader, entity_id, body=None):
    return repo.append_event({
        "type": etype, "leader": leader, "entity_id": entity_id,
        "at": clock.now_iso(), "body": body or {},
    })


def _clean(record):
    return {k: v for k, v in copy.deepcopy(record or {}).items()
            if not k.startswith("_")}


# ---------- schedule parsing / due computation ----------

def _hhmm(token):
    m = re.match(r"^(\d{1,2}):(\d{2})$", token or "")
    if not m:
        raise ValueError(f"invalid time {token!r}: expected HH:MM")
    hour, minute = int(m.group(1)), int(m.group(2))
    if hour > 23 or minute > 59:
        raise ValueError(f"invalid time {token!r}: hour/minute out of range")
    return hour, minute


def parse_schedule(schedule):
    """Parse a schedule string into a spec dict with a canonical form."""
    if not isinstance(schedule, str) or not schedule.strip():
        raise ValueError("schedule is required")
    parts = schedule.strip().split()
    if len(parts) == 1 and ":" in parts[0]:
        hour, minute = _hhmm(parts[0])
        return {"kind": "daily", "hour": hour, "minute": minute,
                "weekdays": None, "canonical": f"daily {hour:02d}:{minute:02d}"}
    if len(parts) == 2 and parts[0] == "daily":
        hour, minute = _hhmm(parts[1])
        return {"kind": "daily", "hour": hour, "minute": minute,
                "weekdays": None, "canonical": f"daily {hour:02d}:{minute:02d}"}
    if len(parts) == 3 and parts[0] == "weekly":
        dow = parts[1].lower()[:3]
        if dow not in _WEEKDAYS or not parts[1].isalpha():
            raise ValueError(f"invalid weekday {parts[1]!r}: expected mon..sun")
        hour, minute = _hhmm(parts[2])
        day = _WEEKDAYS[dow]
        names = {v: k for k, v in _WEEKDAYS.items()}
        return {"kind": "weekly", "hour": hour, "minute": minute,
                "weekdays": {day},
                "canonical": f"weekly {names[day]} {hour:02d}:{minute:02d}"}
    if len(parts) == 5:
        minute_t, hour_t, dom, month, dow_t = parts
        if dom != "*" or month != "*":
            raise ValueError("cron day-of-month and month must be * "
                             "(daily/weekly schedules only)")
        if not minute_t.isdigit() or not hour_t.isdigit():
            raise ValueError("cron minute and hour must be numbers")
        minute, hour = int(minute_t), int(hour_t)
        if minute > 59 or hour > 23:
            raise ValueError("cron minute/hour out of range")
        if dow_t == "*":
            weekdays = None
        else:
            weekdays = set()
            for piece in dow_t.split(","):
                if not piece.isdigit() or int(piece) > 6:
                    raise ValueError(f"invalid cron day-of-week {piece!r}: "
                                     "expected 0-6 (0=Sunday)")
                # cron 0=Sunday .. 6=Saturday -> python Mon=0 .. Sun=6
                weekdays.add((int(piece) + 6) % 7)
        return {"kind": "cron", "hour": hour, "minute": minute,
                "weekdays": weekdays,
                "canonical": f"{minute} {hour} * * {dow_t}"}
    raise ValueError(f"unsupported schedule {schedule!r}: expected "
                     "'daily HH:MM', 'weekly <day> HH:MM' or 'M H * * <dow>'")


def latest_due(spec, tz, now_dt):
    """Most recent due instant at or before ``now_dt`` (aware, in tz)."""
    local = now_dt.astimezone(tz)
    day = local.date()
    for _ in range(8):
        if spec["weekdays"] is None or day.weekday() in spec["weekdays"]:
            candidate = datetime(day.year, day.month, day.day,
                                 spec["hour"], spec["minute"], tzinfo=tz)
            if candidate <= local:
                return candidate
        day = day - timedelta(days=1)
    return None


def _parse_instant(value):
    if isinstance(value, datetime):
        dt = value
    elif isinstance(value, str) and value.strip():
        try:
            dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
        except ValueError:
            return None
    else:
        return None
    return dt if dt.tzinfo is not None else dt.replace(tzinfo=timezone.utc)


def normalize_routine_id(leader, raw):
    """A routine id is bare; a '<leader>/' prefix is stripped."""
    if not isinstance(raw, str):
        return None
    rid = raw.strip()
    prefix = f"{leader}/" if leader else ""
    if prefix and rid.startswith(prefix):
        rid = rid[len(prefix):]
    return rid if ROUTINE_ID_RE.match(rid) else None


# ---------- shared routine-objective creation ----------

def base_routine_objective(leader, body, oid, session):
    rec = {
        "id": oid, "leader": leader, "title": body.get("title", ""),
        "label": body.get("label"), "owner": body.get("owner") or f"leader:{leader}",
        "session": session, "raised_in": session,
        "status": "active", "waiting_on": "none", "check_by": None,
        "goal_id": None, "quest": "misc", "no_goal_reason": None, "parent": None,
        "depends_on": [], "keys": [], "skip": False, "action_class": None,
        "done_tier": None, "done_check": None, "client": None, "wake": False,
        "handed_over": False, "reported": False, "ask": None, "asked_at": None,
        "proposal_ids": [], "recommendations": None, "dealer_issue": None,
        "routine_id": None, "routine_firing_id": None,
        "form": body.get("form"), "version": 1, "extra": {},
    }
    return merge_objective_fields(rec, body)


def insert_routine_objective(repo, clock, leader, body, session,
                             validate_merged=None):
    """The one creation path for form=routine objectives.

    Hash-replays a repeated given id (same payload -> the existing
    objective, different payload -> 409 payload_conflict), stamps
    ``create_hash``, validates the merged record, upserts and emits
    ``objective.created``. Callers hold ``repo.atomic()`` so a
    scheduled firing's objective, ledger row and wake event commit
    together or not at all. Returns (status, record, created).
    """
    given_id = body.get("id")
    payload_hash = hashlib.sha256(
        json.dumps(body, sort_keys=True, default=str).encode()).hexdigest()
    existing = repo.get_objective(given_id)
    if existing is not None:
        stored = (existing.get("extra") or {}).get("create_hash")
        if stored == payload_hash:
            return 200, existing, False
        raise _err(409, "payload_conflict",
                   "id already exists with a different payload", "id")
    rec = base_routine_objective(leader, body, given_id, session)
    rec["extra"] = dict(rec.get("extra") or {})
    rec["extra"]["create_hash"] = payload_hash
    warnings = validate_merged(rec) if validate_merged is not None else None
    saved = repo.upsert_objective(rec)
    if warnings:
        # NOT-1927: named warnings ride the returned copy only;
        # they are never stored on the row.
        from .settle import format_write_warnings
        saved = dict(saved)
        saved["warnings"] = format_write_warnings(warnings)
    _event(repo, clock, "objective.created", leader, given_id,
           {"form": body.get("form") or "routine"})
    return 201, saved, True


def _validate_goal_quest_routine(repo, leader, goal_id, quest, no_goal_reason):
    """Mirror of the service objective rule for routine objectives."""
    if goal_id == "none":
        if not _readable(no_goal_reason):
            raise _err(422, "validation_failed",
                       "goal_id none needs no_goal_reason", "no_goal_reason")
        if quest != "misc":
            raise _err(422, "invalid_quest",
                       "goal_id none requires quest misc", "quest")
        return
    if quest == "misc":
        if goal_id:
            goal = repo.get_goal(goal_id)
            if goal is None or goal.get("leader") != leader:
                raise _err(422, "invalid_quest",
                           "goal_id does not name a goal of this leader", "goal_id")
            if goal.get("state") != "active":
                raise _err(422, "invalid_quest", "goal is not active", "goal_id")
        return
    quest_rec = repo.get_quest(quest or "")
    if quest_rec is None or quest_rec.get("leader") != leader:
        raise _err(422, "invalid_quest",
                   "quest does not name a quest of this leader", "quest")
    if quest_rec.get("state") in ("done", "dropped"):
        raise _err(422, "closed_quest",
                   "a closed quest takes no new objective", "quest")
    if quest_rec.get("state") != "active":
        raise _err(422, "invalid_quest", "quest is not active", "quest")
    if not goal_id or goal_id != quest_rec.get("goal_id"):
        raise _err(422, "invalid_quest", "quest is not under goal_id", "goal_id")
    goal = repo.get_goal(goal_id)
    if goal is None or goal.get("leader") != leader or goal.get("state") != "active":
        raise _err(422, "invalid_quest",
                   "goal_id does not name an active goal", "goal_id")


def _validate_merged_routine(repo, record):
    """Merged-record checks a freshly fired routine objective went
    through as refusals. NOT-1927: they warn instead — a fired
    routine objective with a vague merged check or a missing
    check_by is created carrying the named warnings, never refused.
    Returns warning dicts."""
    from .settle import validate_merged_check
    warnings = []
    merged_warning = validate_merged_check(record)
    if merged_warning:
        warnings.append(merged_warning)
    if record.get("waiting_on") in ("owner", "other") \
            and not _readable(record.get("check_by")):
        warnings.append({
            "code": "check_by_required",
            "message": "waiting_on owner/other needs check_by",
            "field": "check_by"})
    return warnings


# ---------- handlers ----------

class RoutineHandlers:
    def __init__(self, repo, clock):
        self.repo = repo
        self.clock = clock

    # -- helpers
    def _routine_or_404(self, leader, raw_id):
        rid = normalize_routine_id(leader, raw_id)
        rec = self.repo.get_routine(leader, rid) if rid else None
        if rec is None:
            raise _err(404, "not_found", f"routine {raw_id} not found", "id")
        return rec

    def _append_instructions(self, obj, instructions):
        existing = self.repo.list_objective_events(obj["id"])
        ev = {
            "id": f"{obj['id']}/E{len(existing) + 1}",
            "objective_id": obj["id"], "leader": obj.get("leader"),
            "kind": "evidence",
            "body": f"routine instructions: {instructions}",
            "at": self.clock.now_iso(),
        }
        ev["seq"] = self.repo.revision
        ev["revision"] = self.repo.revision
        self.repo.put_objective_event(ev)

    def _fire(self, leader, routine, kind, due_dt, session):
        """Fire one occurrence. Caller holds repo.atomic(); the
        objective, instruction evidence, ledger row, wake event and
        routine last-fired stamp commit in that one transaction."""
        rid = routine["id"]
        if kind == "scheduled":
            due_iso = due_dt.astimezone(timezone.utc).isoformat()
            firing_id = f"{leader}/{rid}@{due_iso}"
            token = due_dt.astimezone(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
            oid = f"{leader}/routine-{rid}-{token}"
        else:
            seq = 1 + sum(1 for f in self.repo.list_routine_firings(leader, rid)
                          if f.get("kind") == "manual")
            due_iso = None
            firing_id = f"{leader}/{rid}@manual-{seq}"
            oid = f"{leader}/routine-{rid}-manual-{seq}"
        body = {
            "id": oid, "form": "routine", "title": routine.get("title") or rid,
            "label": routine.get("label"),
            "instructions": routine.get("instructions"),
            "goal_id": routine.get("goal_id"),
            "quest": routine.get("quest") or "misc",
            "no_goal_reason": routine.get("no_goal_reason"),
            "action_class": routine.get("action_class"),
            "done_tier": routine.get("done_tier"),
            "done_check": routine.get("done_check"),
            "routine_id": rid, "routine_firing_id": firing_id,
            "wake": True,
        }
        _validate_goal_quest_routine(self.repo, leader, body["goal_id"],
                                     body["quest"], body["no_goal_reason"])
        _status, saved, created = insert_routine_objective(
            self.repo, self.clock, leader, body, session,
            validate_merged=lambda rec: _validate_merged_routine(self.repo, rec))
        if created:
            self._append_instructions(saved, routine.get("instructions") or "")
            firing = {
                "key": firing_id, "leader": leader, "routine_id": rid,
                "due_at": due_iso, "firing_id": firing_id,
                "objective_id": oid, "kind": kind,
                "fired_at": self.clock.now_iso(),
            }
            self.repo.put_routine_firing(firing)
            updated = copy.deepcopy(routine)
            updated["last_fired_at"] = self.clock.now_iso()
            updated["last_objective_id"] = oid
            if kind == "scheduled":
                extra = dict(updated.get("extra") or {})
                extra["last_scheduled_fired_at"] = updated["last_fired_at"]
                updated["extra"] = extra
            self.repo.upsert_routine(updated)
            _event(self.repo, self.clock, "routine.fired", leader, oid, {
                "routine_id": rid, "routine_firing_id": firing_id,
                "due_at": due_iso, "kind": kind,
            })
        return saved

    def _tick_leader(self, leader, now_dt, session):
        fired, skipped = [], []
        routines = sorted(self.repo.list_routines(leader),
                          key=lambda r: r.get("id") or "")
        for routine in routines:
            rid = routine.get("id")
            try:
                with self.repo.atomic():
                    current = self.repo.get_routine(leader, rid) or routine
                    if current.get("hosted_scheduler"):
                        skipped.append({"routine_id": rid,
                                        "reason": "hosted_scheduler"})
                        continue
                    if not current.get("enabled"):
                        skipped.append({"routine_id": rid, "reason": "paused"})
                        continue
                    try:
                        spec = parse_schedule(current.get("schedule"))
                        tz = ZoneInfo(current.get("timezone")
                                      or "America/Los_Angeles")
                    except (ValueError, ZoneInfoNotFoundError):
                        skipped.append({"routine_id": rid,
                                        "reason": "invalid_schedule"})
                        continue
                    due = latest_due(spec, tz, now_dt)
                    enabled_at = _parse_instant(
                        (current.get("extra") or {}).get("enabled_at")
                        or current.get("created_at"))
                    if due is None or (enabled_at is not None
                                       and due < enabled_at):
                        skipped.append({"routine_id": rid,
                                        "reason": "not_due"})
                        continue
                    due_iso = due.astimezone(timezone.utc).isoformat()
                    firing_id = f"{leader}/{rid}@{due_iso}"
                    if self.repo.get_routine_firing(firing_id) is not None:
                        skipped.append({"routine_id": rid,
                                        "reason": "already_fired"})
                        continue
                    saved = self._fire(leader, current, "scheduled", due,
                                       session)
                    fired.append({
                        "routine_id": rid, "due_at": due_iso,
                        "routine_firing_id": firing_id,
                        "objective_id": saved["id"], "kind": "scheduled",
                    })
            except ApiError as exc:
                skipped.append({"routine_id": rid, "reason": exc.code,
                                "message": exc.message})
        return {"leader": leader, "now": now_dt.isoformat(),
                "fired": fired, "skipped": skipped}

    # -- operations
    def createRoutine(self, ctx):
        leader, body, token = ctx["params"]["l"], ctx["body"] or {}, ctx["token"]
        rid = normalize_routine_id(leader, body.get("id"))
        if not rid:
            raise _err(422, "validation_failed",
                       "a routine id like 'morning-check' is required", "id")
        try:
            spec = parse_schedule(body.get("schedule"))
        except ValueError as exc:
            raise _err(422, "validation_failed", str(exc), "schedule")
        tz_name = body.get("timezone") or "America/Los_Angeles"
        try:
            ZoneInfo(tz_name)
        except (ZoneInfoNotFoundError, ValueError, TypeError):
            raise _err(422, "validation_failed",
                       f"unknown time zone {tz_name!r}", "timezone")
        if not _readable(body.get("instructions")):
            raise _err(422, "validation_failed",
                       "instructions are required", "instructions")
        enabled = body.get("enabled", True)
        if not isinstance(enabled, bool):
            raise _err(422, "validation_failed",
                       "enabled must be a boolean", "enabled")
        hosted = bool(body.get("hosted_scheduler", False))
        if enabled and hosted:
            raise _err(422, "scheduler_conflict",
                       "a routine has one scheduler: disable the hosted "
                       "scheduler before enabling the local one",
                       "hosted_scheduler")
        quest = body.get("quest") or "misc"
        with self.repo.atomic():
            if self.repo.get_routine(leader, rid) is not None:
                raise _err(409, "payload_conflict",
                           f"routine {rid} already exists", "id")
            _validate_goal_quest_routine(self.repo, leader,
                                         body.get("goal_id"), quest,
                                         body.get("no_goal_reason"))
            now_iso = self.clock.now_iso()
            rec = {
                "id": rid, "leader": leader,
                "title": body.get("title") or body.get("label") or rid,
                "label": body.get("label"),
                "schedule": spec["canonical"], "timezone": tz_name,
                "instructions": body.get("instructions"),
                "enabled": enabled, "hosted_scheduler": hosted,
                "goal_id": body.get("goal_id"), "quest": quest,
                "no_goal_reason": body.get("no_goal_reason"),
                "action_class": body.get("action_class"),
                "done_tier": body.get("done_tier"),
                "done_check": body.get("done_check"),
                "owner": body.get("owner") or f"leader:{leader}",
                "created_at": now_iso, "last_fired_at": None,
                "last_objective_id": None, "version": 1, "extra": {},
            }
            known = set(rec) | {"version", "revision"}
            for k, v in body.items():
                if k not in known and k != "id":
                    rec["extra"][k] = copy.deepcopy(v)
            rec["extra"]["enabled_at"] = now_iso if enabled else None
            saved = self.repo.upsert_routine(rec)
            _event(self.repo, self.clock, "routine.created", leader, rid,
                   {"schedule": spec["canonical"], "timezone": tz_name,
                    "enabled": enabled})
            return 201, _clean(saved), {}

    def listRoutines(self, ctx):
        leader = ctx["params"]["l"]
        items = [_clean(r) for r in self.repo.list_routines(leader)]
        items.sort(key=lambda r: r.get("id") or "")
        return 200, {"leader": leader, "items": items,
                     "revision": self.repo.revision}, {}

    def pauseRoutine(self, ctx):
        leader = ctx["params"]["l"]
        with self.repo.atomic():
            rec = self._routine_or_404(leader, ctx["params"]["id"])
            if rec.get("enabled"):
                updated = copy.deepcopy(rec)
                updated["enabled"] = False
                extra = dict(updated.get("extra") or {})
                extra["paused_at"] = self.clock.now_iso()
                updated["extra"] = extra
                rec = self.repo.upsert_routine(updated)
                _event(self.repo, self.clock, "routine.paused", leader,
                       rec["id"])
            return 200, _clean(rec), {}

    def resumeRoutine(self, ctx):
        leader = ctx["params"]["l"]
        with self.repo.atomic():
            rec = self._routine_or_404(leader, ctx["params"]["id"])
            if rec.get("hosted_scheduler"):
                raise _err(422, "scheduler_conflict",
                           "a hosted-scheduler routine cannot be enabled "
                           "locally; disable the hosted scheduler first",
                           "hosted_scheduler")
            if not rec.get("enabled"):
                updated = copy.deepcopy(rec)
                updated["enabled"] = True
                extra = dict(updated.get("extra") or {})
                # dues before this instant stay skipped: an occurrence
                # missed while paused is not caught up on resume
                extra["enabled_at"] = self.clock.now_iso()
                extra["resumed_at"] = extra["enabled_at"]
                updated["extra"] = extra
                rec = self.repo.upsert_routine(updated)
                _event(self.repo, self.clock, "routine.resumed", leader,
                       rec["id"])
            return 200, _clean(rec), {}

    def fireRoutine(self, ctx):
        """Manual fire: explicit, immediate, separate from schedule."""
        leader = ctx["params"]["l"]
        token = ctx.get("token") or {}
        with self.repo.atomic():
            rec = self._routine_or_404(leader, ctx["params"]["id"])
            saved = self._fire(leader, rec, "manual", None,
                               token.get("session"))
            return 201, _clean(saved), {}

    def tickRoutines(self, ctx):
        leader = ctx["params"]["l"]
        body = ctx.get("body") or {}
        now_dt = _parse_instant(body.get("now")) if body.get("now") \
            else self.clock.now()
        if now_dt is None:
            raise _err(422, "validation_failed",
                       "now must be an ISO datetime with an offset", "now")
        session = (ctx.get("token") or {}).get("session")
        return 200, self._tick_leader(leader, now_dt, session), {}

    def tick_all_leaders(self, now_dt=None):
        """Internal ticker entry point (quest-service serve
        --routine-tick-interval): fire every leader's due routines."""
        now_dt = now_dt or self.clock.now()
        leaders = sorted({r.get("leader") for r in self.repo.list_routines()
                          if r.get("leader")})
        return [self._tick_leader(leader, now_dt, None) for leader in leaders]

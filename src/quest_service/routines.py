"""Local routine scheduling (NOT-1629).

The quest service itself fires scheduled routines: a persisted
routine (leader, schedule, time zone, instructions, enabled state,
owning scheduler) is evaluated by ``tick`` against the service
clock, and each due occurrence creates exactly one ordinary
``form=routine`` Objective through the same creation path a manual
fire uses.

Occurrence identity is the triple (leader, routine, due instant):
the firing record, the ``routine_firing_id`` and the objective id
are all derived from it, so retries and restarts replay to the
same rows instead of duplicating them. Manual fires stay separate:
they carry a caller-chosen firing id, never touch the schedule
cursor and never consume a scheduled occurrence.

Schedule forms:
* ``daily HH:MM`` (or bare ``HH:MM``): every day at that local time
  in the routine's time zone;
* a five-field cron ``minute hour day-of-month month day-of-week``
  with ``*``, lists, ranges and steps. When both day-of-month and
  day-of-week are restricted, either may match (cron semantics).

A routine whose ``scheduler`` is not ``local`` is owned by another
scheduler (for example the hosted one); the local tick never fires
it, and a routine can never be enabled under both schedulers at
once (enforced by the handlers in service.py).

The schedule cursor records the last due instant already
processed (fired while enabled, or skipped while paused), so a
tick only ever looks at occurrences after it. Pausing therefore
drops occurrences that pass while paused instead of queueing
them, whether or not a tick ran during the pause.
"""
import re
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

LOCAL_SCHEDULER = "local"
HOSTED_SCHEDULER = "hosted"
SCHEDULERS = (LOCAL_SCHEDULER, HOSTED_SCHEDULER)
DEFAULT_TIMEZONE = "America/Los_Angeles"
_MAX_CRON_MINUTES = 200_000

_TIME_RE = re.compile(r"^(\d{1,2}):(\d{2})$")


def parse_timezone(name):
    """Return the ZoneInfo for an IANA name, or raise ValueError."""
    if not isinstance(name, str) or not name.strip():
        raise ValueError("timezone is required")
    try:
        return ZoneInfo(name.strip())
    except (ZoneInfoNotFoundError, ValueError, KeyError) as exc:
        raise ValueError(f"unknown timezone {name!r}") from exc


def _parse_time(text):
    m = _TIME_RE.match(text.strip())
    if not m:
        raise ValueError(f"expected HH:MM, got {text!r}")
    hour, minute = int(m.group(1)), int(m.group(2))
    if hour > 23 or minute > 59:
        raise ValueError(f"time out of range: {text!r}")
    return hour, minute


def _parse_field(expr, lo, hi, label):
    values = set()
    for part in expr.split(","):
        part = part.strip()
        if not part:
            raise ValueError(f"empty {label} field in cron schedule")
        step = 1
        if "/" in part:
            part, _, step_text = part.partition("/")
            if not step_text.isdigit() or int(step_text) < 1:
                raise ValueError(f"bad step in cron {label} field {expr!r}")
            step = int(step_text)
        if part == "*":
            start, end = lo, hi
        elif "-" in part:
            lo_text, _, hi_text = part.partition("-")
            if not (lo_text.isdigit() and hi_text.isdigit()):
                raise ValueError(f"bad range in cron {label} field {expr!r}")
            start, end = int(lo_text), int(hi_text)
        elif part.isdigit():
            start = int(part)
            end = hi if step != 1 else start
        else:
            raise ValueError(f"bad cron {label} field {expr!r}")
        if start < lo or end > hi or start > end:
            raise ValueError(f"cron {label} field out of range {lo}-{hi}: {expr!r}")
        values.update(range(start, end + 1, step))
    return values


def parse_schedule(schedule):
    """Validate a schedule string and return its parsed form.

    Raises ValueError with a human-readable message."""
    if not isinstance(schedule, str) or not schedule.strip():
        raise ValueError("schedule is required")
    text = schedule.strip()
    if text.startswith("daily "):
        hour, minute = _parse_time(text[len("daily "):])
        return ("daily", hour, minute)
    if _TIME_RE.match(text):
        hour, minute = _parse_time(text)
        return ("daily", hour, minute)
    fields = text.split()
    if len(fields) != 5:
        raise ValueError(
            "schedule must be 'daily HH:MM' or a five-field cron expression")
    minute = _parse_field(fields[0], 0, 59, "minute")
    hour = _parse_field(fields[1], 0, 23, "hour")
    dom = _parse_field(fields[2], 1, 31, "day-of-month")
    month = _parse_field(fields[3], 1, 12, "month")
    dow = _parse_field(fields[4], 0, 7, "day-of-week")
    dow = {0 if v == 7 else v for v in dow}  # both 0 and 7 mean Sunday
    return ("cron", minute, hour, dom, month, dow,
            fields[2] != "*", fields[4] != "*")


def _cron_matches(parsed, wall):
    _, minute, hour, dom, month, dow, dom_restricted, dow_restricted = parsed
    if wall.minute not in minute or wall.hour not in hour or wall.month not in month:
        return False
    dom_hit = wall.day in dom
    cron_dow = (wall.weekday() + 1) % 7  # Monday=0 in Python; Sunday=0 in cron
    dow_hit = cron_dow in dow
    if dom_restricted and dow_restricted:
        return dom_hit or dow_hit
    return dom_hit and dow_hit


def due_between(parsed, tz, start, end):
    """Due instants in (start, end], as aware datetimes in ``tz``."""
    if end <= start:
        return []
    out = []
    if parsed[0] == "daily":
        _, hour, minute = parsed
        day = start.astimezone(tz).date() - timedelta(days=1)
        last = end.astimezone(tz).date() + timedelta(days=1)
        while day <= last:
            cand = datetime(day.year, day.month, day.day, hour, minute, tzinfo=tz)
            if start < cand <= end:
                out.append(cand)
            day += timedelta(days=1)
        return out
    # cron: walk local wall-clock minutes
    wall_start = start.astimezone(tz).replace(tzinfo=None, second=0, microsecond=0)
    wall_end = end.astimezone(tz).replace(tzinfo=None, second=0, microsecond=0)
    wall = wall_start + timedelta(minutes=1)
    steps = 0
    while wall <= wall_end:
        steps += 1
        if steps > _MAX_CRON_MINUTES:
            break
        if _cron_matches(parsed, wall):
            cand = wall.replace(tzinfo=tz)
            if start < cand <= end:
                out.append(cand)
        wall += timedelta(minutes=1)
    return out


def _parse_dt(value):
    if value is None:
        return None
    if isinstance(value, datetime):
        return value if value.tzinfo else value.replace(tzinfo=timezone.utc)
    try:
        dt = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def _iso_utc(dt):
    return dt.astimezone(timezone.utc).isoformat()


def firing_identity(leader, routine_id, due):
    """(firing_id, objective_id, due_at) keyed by leader+routine+due."""
    due_at = _iso_utc(due)
    compact = due.astimezone(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    safe = re.sub(r"[^A-Za-z0-9_-]+", "-", str(routine_id)).strip("-") or "routine"
    objective_id = f"{leader}/routine-{safe}-{compact}"
    firing_id = f"{leader}/{routine_id}@{due_at}"
    return firing_id, objective_id, due_at


def routine_dues(routine, start, end):
    """Due instants of a stored routine record inside (start, end]."""
    tz = parse_timezone(routine.get("timezone") or DEFAULT_TIMEZONE)
    return due_between(parse_schedule(routine.get("schedule")), tz, start, end)


def cursor_of(routine, fallback):
    return _parse_dt(routine.get("schedule_cursor")) or fallback


def tick_routines(repo, clock, fire_one, leader=None):
    """Fire every due occurrence of every enabled local routine.

    ``fire_one(routine, due, identity)`` creates the occurrence
    objective (and its events) and returns the objective record.
    Runs in one repository transaction; the firing record for an
    occurrence is written in the same commit, so a retry or a
    restart after any tick finds it and fires nothing twice.
    Returns {"fired": [...], "skipped": [...]} where skipped lists
    occurrences dropped because the routine was paused.
    """
    now = clock.now()
    fired, skipped = [], []
    with repo.atomic():
        routines = sorted(repo.list_routines(leader),
                          key=lambda r: (r.get("leader") or "", r.get("id") or ""))
        for routine in routines:
            if (routine.get("scheduler") or LOCAL_SCHEDULER) != LOCAL_SCHEDULER:
                continue
            cursor = cursor_of(routine, now)
            if now <= cursor:
                continue
            try:
                dues = routine_dues(routine, cursor, now)
            except ValueError:
                continue  # stored schedules are validated on write
            if not dues:
                continue
            rec = dict(routine)
            if not routine.get("enabled"):
                rec["schedule_cursor"] = _iso_utc(dues[-1])
                repo.upsert_routine(rec)
                skipped.extend(
                    {"leader": routine.get("leader"), "routine_id": routine.get("id"),
                     "due_at": _iso_utc(d)} for d in dues)
                continue
            for due in dues:
                identity = firing_identity(routine["leader"], routine["id"], due)
                firing_id, objective_id, due_at = identity
                existing = repo.get_routine_firing(routine["leader"], routine["id"], due_at)
                if existing is None:
                    if repo.get_objective(objective_id) is None:
                        fire_one(routine, due, identity)
                    repo.put_routine_firing({
                        "leader": routine["leader"], "routine_id": routine["id"],
                        "due_at": due_at, "firing_id": firing_id,
                        "objective_id": objective_id, "source": "scheduled-local",
                        "created_at": clock.now_iso(), "extra": {},
                    })
                    fired.append({
                        "leader": routine["leader"], "routine_id": routine["id"],
                        "due_at": due_at, "firing_id": firing_id,
                        "objective_id": objective_id, "wake": True,
                    })
                rec["schedule_cursor"] = due_at
                rec["last_due_at"] = due_at
            if rec.get("schedule_cursor") != routine.get("schedule_cursor") \
                    or rec.get("last_due_at") != routine.get("last_due_at"):
                repo.upsert_routine(rec)
    return {"fired": fired, "skipped": skipped}

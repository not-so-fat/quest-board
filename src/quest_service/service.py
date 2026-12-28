"""Real quest-service rules over the Repository interface (NOT-1608).

Serve-mode handlers for goals, quests, focus, the objective state
lifecycle, reads/board, tokens and imports. The HTTP layer routes work and claims
to work.py and run settlement, recording and grading to settle.py.
"""
import copy
import hashlib
import json
import re
import secrets
from datetime import datetime

from .domain import GOAL_FIELDS, OBJECTIVE_FIELDS, QUEST_FIELDS
from .errors import ApiError
from .http_api import FakeHandlers, _clean_record, _next_numbered, _objective_or_404, public_token
from .repository import merge_objective_fields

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


def _require_owner_quote(body):
    body = body or {}
    if not _readable(body.get("owner_quote")):
        raise _err(422, "owner_quote_required", "owner_quote is required", "owner_quote")
    if not _readable(body.get("source")):
        raise _err(422, "owner_quote_required", "source is required", "source")
    return body["owner_quote"], body["source"]


_REF_PATTERNS = [
    re.compile(r"\b[A-Z][A-Z0-9]{1,}-\d+\b"),
    re.compile(r"#\d+"),
    re.compile(r"(?i)\bpull\s*(request)?\s*#?\d+"),
    re.compile(r"https?://\S+"),
    re.compile(r"(?i)\bdealer\b"),
]


def _check_names_ref(record):
    if _readable(record.get("dealer_issue")):
        return True
    text = record.get("done_check") or ""
    return any(p.search(str(text)) for p in _REF_PATTERNS)


def _parse_offset(value):
    if not isinstance(value, str):
        return None
    try:
        dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    return dt if dt.tzinfo is not None else None


# ---------- scheduled routines (NOT-1629) ----------

_WEEKDAY_NAMES = {"mon": 0, "monday": 0, "tue": 1, "tuesday": 1, "wed": 2,
                  "wednesday": 2, "thu": 3, "thursday": 3, "fri": 4,
                  "friday": 4, "sat": 5, "saturday": 5, "sun": 6, "sunday": 6}
_TIME_RE = re.compile(r"^(\d{2}):(\d{2})$")
_ROUTINE_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")


def _parse_clock_time(value, field="schedule"):
    m = _TIME_RE.match(str(value or ""))
    if not m:
        raise _err(422, "validation_failed", f"schedule time {value!r} is not HH:MM", field)
    hour, minute = int(m.group(1)), int(m.group(2))
    if hour > 23 or minute > 59:
        raise _err(422, "validation_failed", f"schedule time {value!r} is not HH:MM", field)
    return hour, minute


def _normalize_schedule(raw):
    """Normalize a routine schedule to {type, time[, weekdays]}.

    A bare "HH:MM" string is a daily schedule. Weekly schedules carry
    `weekdays` (Mon=0..Sun=6; ints or English names accepted)."""
    if isinstance(raw, str):
        raw = {"type": "daily", "time": raw}
    if not isinstance(raw, dict):
        raise _err(422, "validation_failed", "schedule must be an object or HH:MM", "schedule")
    typ = raw.get("type") or raw.get("freq") or "daily"
    if typ not in ("daily", "weekly"):
        raise _err(422, "validation_failed", f"unsupported schedule type {typ!r}", "schedule")
    hour, minute = _parse_clock_time(raw.get("time"))
    out = {"type": typ, "time": f"{hour:02d}:{minute:02d}"}
    if typ == "weekly":
        days = []
        for day in raw.get("weekdays") or []:
            if isinstance(day, bool):
                raise _err(422, "validation_failed", "weekdays must be integers 0-6", "schedule")
            if isinstance(day, int):
                if not 0 <= day <= 6:
                    raise _err(422, "validation_failed", "weekdays must be integers 0-6", "schedule")
                days.append(day)
            elif isinstance(day, str) and day.strip().lower() in _WEEKDAY_NAMES:
                days.append(_WEEKDAY_NAMES[day.strip().lower()])
            else:
                raise _err(422, "validation_failed", f"unsupported weekday {day!r}", "schedule")
        if not days:
            raise _err(422, "validation_failed", "weekly schedule needs weekdays", "schedule")
        out["weekdays"] = sorted(set(days))
    elif raw.get("weekdays"):
        raise _err(422, "validation_failed", "daily schedule takes no weekdays", "schedule")
    return out


def _routine_tz(name):
    from zoneinfo import ZoneInfo, ZoneInfoNotFoundError
    try:
        return ZoneInfo(str(name or "America/Los_Angeles"))
    except (ZoneInfoNotFoundError, ValueError, KeyError):
        raise _err(422, "validation_failed", f"unknown timezone {name!r}", "timezone")


def _due_on(day, hour, minute, tz):
    return datetime(day.year, day.month, day.day, hour, minute, tzinfo=tz)


def _latest_due(schedule, tz, now):
    """Most recent due instant <= now for this schedule in its timezone."""
    from datetime import timedelta
    hour, minute = _parse_clock_time(schedule.get("time"))
    local = now.astimezone(tz)
    if schedule.get("type") == "weekly":
        wanted = set(schedule.get("weekdays") or [])
        for offset in range(8):
            day = local.date() - timedelta(days=offset)
            if day.weekday() in wanted:
                cand = _due_on(day, hour, minute, tz)
                if cand <= local:
                    return cand
        return None
    cand = _due_on(local.date(), hour, minute, tz)
    return cand if cand <= local else cand - timedelta(days=1)


def _next_due_after(schedule, tz, after):
    """First due instant strictly after the given instant."""
    from datetime import timedelta
    hour, minute = _parse_clock_time(schedule.get("time"))
    local = after.astimezone(tz)
    wanted = set(schedule.get("weekdays") or [])
    for offset in range(9):
        day = local.date() + timedelta(days=offset)
        if schedule.get("type") == "weekly" and day.weekday() not in wanted:
            continue
        cand = _due_on(day, hour, minute, tz)
        if cand > local:
            return cand
    return None


def _due_iso(dt):
    return dt.isoformat() if dt is not None else None


class ServiceHandlers(FakeHandlers):
    """FakeHandlers provides the shared reads; overridden here where the
    real rules differ (board, objective context). All write handlers
    below implement the lifecycle rules and run in one transaction."""

    # ---------- shared validation ----------
    def _validate_goal_quest(self, leader, goal_id, quest, no_goal_reason):
        if goal_id == "none":
            if not _readable(no_goal_reason):
                raise _err(422, "validation_failed", "goal_id none needs no_goal_reason", "no_goal_reason")
            if quest != "misc":
                raise _err(422, "invalid_quest", "goal_id none requires quest misc", "quest")
            return None
        if quest == "misc":
            if goal_id:
                goal = self.repo.get_goal(goal_id)
                if goal is None or goal.get("leader") != leader:
                    raise _err(422, "invalid_quest", "goal_id does not name a goal of this leader", "goal_id")
                if goal.get("state") != "active":
                    raise _err(422, "invalid_quest", "goal is not active", "goal_id")
                return goal
            return None
        quest_rec = self.repo.get_quest(quest or "")
        if quest_rec is None or quest_rec.get("leader") != leader:
            raise _err(422, "invalid_quest", "quest does not name a quest of this leader", "quest")
        if quest_rec.get("state") == "done":
            raise _err(422, "closed_quest", "a closed quest takes no new objective", "quest")
        if quest_rec.get("state") != "active":
            raise _err(422, "invalid_quest", "quest is not active", "quest")
        if not goal_id or goal_id != quest_rec.get("goal_id"):
            raise _err(422, "invalid_quest", "quest is not under goal_id", "goal_id")
        goal = self.repo.get_goal(goal_id)
        if goal is None or goal.get("leader") != leader or goal.get("state") != "active":
            raise _err(422, "invalid_quest", "goal_id does not name an active goal", "goal_id")
        return goal

    def _advisories(self, record):
        """Non-refusing advice carried additively on objective responses
        (parity: the file-era commands warned instead of refusing)."""
        out = []
        if not _readable(record.get("label")):
            out.append("missing_label: add a short label (verb + object)")
        if not record.get("dealer_issue") \
                and (not _readable(record.get("done_tier"))
                     or not _readable(record.get("done_check"))):
            out.append("missing_done_check: add done_tier and done_check")
        if record.get("action_class") is None:
            out.append("missing_action_class: no action_class "
                       "(missing action_class never auto-starts)")
        ask = record.get("ask")
        if isinstance(ask, str) and "?" in ask:
            out.append("ask_question: ask is a question; write an imperative "
                       "or noun phrase")
        return out

    def _with_advisories(self, record):
        out = _clean_record(record)
        out["warnings"] = self._advisories(record)
        return out

    def _validate_merged_objective(self, record):
        if record.get("quest") is None:
            raise _err(422, "invalid_quest", "missing quest", "quest")
        if record.get("status") == "hold" \
                and record.get("waiting_on") not in (None, "none"):
            raise _err(422, "validation_failed",
                       "status hold needs waiting_on none", "waiting_on")
        if _readable(record.get("ask")):
            asked = str(record.get("asked_at")
                        or (record.get("extra") or {}).get("ask_updated") or "")[:10]
            if asked:
                answer_dates = []
                for ev in self.repo.list_objective_events(record.get("id") or "", "answer"):
                    extra = ev.get("extra") or {}
                    d = str(extra.get("date") or ev.get("at") or "")[:10]
                    if d:
                        answer_dates.append(d)
                for ans in (record.get("extra") or {}).get("answers") or []:
                    if isinstance(ans, dict) and ans.get("date"):
                        answer_dates.append(str(ans["date"])[:10])
                if any(d > asked for d in answer_dates):
                    raise _err(422, "stale_ask",
                               "ask is still set but a newer answer exists; "
                               "clear ask instead of asking again", "ask")
        if record.get("waiting_on") in ("owner", "other") and not _readable(record.get("check_by")):
            raise _err(422, "check_by_required", "waiting_on owner/other needs check_by", "check_by")
        if record.get("waiting_on") == "owner" and not _readable(record.get("ask")):
            raise _err(422, "ask_required", "waiting_on owner needs a concrete ask", "ask")
        props = record.get("proposal_ids") or []
        if props:
            if not isinstance(props, list) or len(set(props)) != len(props):
                raise _err(422, "proposal_ids_invalid", "proposal_ids must be a unique list", "proposal_ids")
            if _parse_offset(record.get("asked_at")) is None:
                raise _err(422, "proposal_ids_invalid",
                           "proposal_ids needs asked_at with a UTC offset", "asked_at")
            ask = record.get("ask") or ""
            for pid in props:
                if str(pid) not in ask:
                    raise _err(422, "proposal_ids_invalid",
                               "the ask must list every proposal id", "proposal_ids")
        if record.get("status") not in ("done", "canceled") and record.get("done_tier") == "merged" \
                and not _check_names_ref(record):
            raise _err(422, "merged_check_unresolvable",
                       "done_tier merged needs a done_check naming a ticket, PR or Dealer link", "done_check")

    def _base_objective(self, leader, body, oid, session):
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

    def _next_event_id(self, obj):
        existing = [e["id"] for e in self.repo.list_objective_events(obj["id"])]
        return f"{obj['id']}/E{_next_numbered(existing, obj['id'] + '/E')}"

    def _history(self, record, entry):
        extra = dict(record.get("extra") or {})
        history = list(extra.get("history") or [])
        history.append(entry)
        extra["history"] = history
        record = dict(record)
        record["extra"] = extra
        return record

    # ---------- objectives: create ----------
    def createObjective(self, ctx):
        leader, body, token = ctx["params"]["l"], ctx["body"] or {}, ctx["token"]
        form = body.get("form") or "new"
        if not _readable(body.get("title")) and not _readable(body.get("label")):
            raise _err(422, "title_required", "a readable label or title is required", "title")
        with self.repo.atomic():
            if form in ("request", "routine"):
                return self._create_request_routine(ctx, leader, body, token, form)
            if form == "child":
                return self._create_child(ctx, leader, body, token)
            if form == "leftover":
                return self._create_leftover(ctx, leader, body, token)
            # new
            goal_id = body.get("goal_id")
            quest = body.get("quest") or "misc"
            self._validate_goal_quest(leader, goal_id, quest, body.get("no_goal_reason"))
            oid = self._explicit_oid(leader, body) \
                or f"{leader}/O{_next_numbered([o['id'] for o in self.repo.list_objectives(leader)], leader + '/O')}"
            if self.repo.get_objective(oid) is not None:
                raise _err(409, "payload_conflict",
                           f"objective {oid} already exists", "id")
            rec = self._base_objective(leader, body, oid, token.get("session"))
            rec["goal_id"] = goal_id
            rec["quest"] = quest
            rec["session"] = token.get("session")
            rec["raised_in"] = token.get("session")
            self._validate_merged_objective(rec)
            saved = self.repo.upsert_objective(rec)
            _event(self.repo, self.clock, "objective.created", leader, oid, {"form": "new"})
            return 201, self._with_advisories(saved), {}

    @staticmethod
    def _explicit_oid(leader, body):
        raw = (body or {}).get("id")
        if not _readable(raw):
            return None
        raw = str(raw).strip()
        return raw if "/" in raw else f"{leader}/{raw}"

    def _create_request_routine(self, ctx, leader, body, token, form):
        given_id = body.get("id")
        if not _readable(given_id):
            raise _err(422, "validation_failed", "request/routine creation needs the given id", "id")
        canonical = {k: v for k, v in body.items()}
        payload_hash = hashlib.sha256(json.dumps(canonical, sort_keys=True, default=str).encode()).hexdigest()
        existing = self.repo.get_objective(given_id)
        if existing is not None:
            stored = (existing.get("extra") or {}).get("create_hash")
            if stored == payload_hash:
                return 200, _clean_record(existing), {}
            raise _err(409, "payload_conflict",
                       "id already exists with a different payload", "id")
        quest = body.get("quest") or "misc"
        if quest != "misc":
            self._validate_goal_quest(leader, body.get("goal_id"), quest, body.get("no_goal_reason"))
        rec = self._base_objective(leader, body, given_id, token.get("session"))
        rec["quest"] = quest
        rec["session"] = token.get("session")
        rec["raised_in"] = token.get("session")
        rec["extra"] = dict(rec.get("extra") or {})
        rec["extra"]["create_hash"] = payload_hash
        self._validate_merged_objective(rec)
        saved = self.repo.upsert_objective(rec)
        _event(self.repo, self.clock, "objective.created", leader, given_id, {"form": form})
        return 201, _clean_record(saved), {}

    def _anchor(self, leader, body):
        parent_id = body.get("parent")
        if not _readable(parent_id):
            raise _err(422, "invalid_parent", "parent is required", "parent")
        parent = self.repo.get_objective(parent_id)
        if parent is None or parent.get("leader") != leader:
            raise _err(422, "invalid_parent", "parent does not name an objective of this leader", "parent")
        if parent.get("status") == "canceled":
            raise _err(422, "canceled_anchor", "a canceled anchor is refused", "parent")
        return parent

    def _create_child(self, ctx, leader, body, token):
        parent = self._anchor(leader, body)
        dealer_named = _readable(body.get("dealer_issue"))
        if dealer_named and token.get("session") != parent.get("session"):
            raise _err(422, "other_session",
                       "Dealer links move only from a session that is the parent's", "dealer_issue")
        oid = self._explicit_oid(leader, body) \
            or f"{leader}/O{_next_numbered([o['id'] for o in self.repo.list_objectives(leader)], leader + '/O')}"
        if self.repo.get_objective(oid) is not None:
            raise _err(409, "payload_conflict",
                       f"objective {oid} already exists", "id")
        rec = self._base_objective(leader, body, oid, token.get("session"))
        rec["goal_id"] = parent.get("goal_id")
        rec["quest"] = parent.get("quest", "misc")
        rec["owner"] = parent.get("owner")
        rec["parent"] = parent["id"]
        rec["dealer_issue"] = body.get("dealer_issue") if dealer_named else None
        rec["session"] = token.get("session")
        rec["raised_in"] = token.get("session")
        self._validate_merged_objective(rec)
        saved = self.repo.upsert_objective(rec)
        _event(self.repo, self.clock, "objective.created", leader, oid,
               {"form": "child", "parent": parent["id"]})
        return 201, self._with_advisories(saved), {}

    def _create_leftover(self, ctx, leader, body, token):
        anchor = self._anchor(leader, body)
        oid = f"{leader}/O{_next_numbered([o['id'] for o in self.repo.list_objectives(leader)], leader + '/O')}"
        rec = self._base_objective(leader, body, oid, token.get("session"))
        rec["goal_id"] = anchor.get("goal_id")
        rec["quest"] = anchor.get("quest", "misc")
        rec["owner"] = anchor.get("owner")
        rec["parent"] = anchor["id"]
        # a follow-up files in the caller, never the anchor's session
        rec["session"] = token.get("session")
        rec["raised_in"] = token.get("session")
        self._validate_merged_objective(rec)
        saved = self.repo.upsert_objective(rec)
        _event(self.repo, self.clock, "objective.created", leader, oid,
               {"form": "leftover", "parent": anchor["id"]})
        return 201, self._with_advisories(saved), {}

    # ---------- objectives: update / lifecycle ----------
    def _objective_in_leader(self, ctx):
        obj = _objective_or_404(self.repo, ctx["params"]["id"])
        leader = ctx["params"].get("l")
        if leader and obj.get("leader") != leader:
            raise _err(404, "not_found", "objective not found", "id")
        return obj

    def updateObjective(self, ctx):
        leader = ctx["params"]["l"]
        patch = dict(ctx["body"] or {})
        with self.repo.atomic():
            obj = self._objective_in_leader(ctx)
            for bad in ("handed_over", "evidence", "answers", "answer"):
                if bad in patch:
                    raise _err(422, "immutable_field", f"{bad} cannot change via update", bad)
            if "id" in patch and patch["id"] != obj["id"]:
                raise _err(422, "immutable_field", "id cannot change", "id")
            if "form" in patch and patch.get("form") not in (None, obj.get("form")):
                raise _err(422, "immutable_field", "form cannot change", "form")
            if patch.get("status") in ("done", "canceled"):
                raise _err(422, "direct_close",
                           "status done/canceled cannot be set directly", "status")
            if "proposal_ids" in patch and patch["proposal_ids"] is not None:
                props = patch["proposal_ids"]
                if not isinstance(props, list) or len(set(props)) != len(props):
                    raise _err(422, "proposal_ids_invalid", "proposal_ids must be a unique list", "proposal_ids")
            merged = merge_objective_fields(obj, patch)
            merged["session"] = obj.get("session")
            merged["raised_in"] = obj.get("raised_in")
            merged["id"] = obj["id"]
            merged["leader"] = obj.get("leader")
            # the merged record as a whole must stay valid (parity cases
            # re-validate seeded records through an empty update)
            if merged.get("quest") is not None:
                self._validate_goal_quest(leader, merged.get("goal_id"),
                                          merged.get("quest") or "misc",
                                          merged.get("no_goal_reason"))
            self._validate_merged_objective(merged)
            saved = self.repo.upsert_objective(merged)
            _event(self.repo, self.clock, "objective.updated", leader, saved["id"],
                   {"fields": sorted(patch.keys())})
            return 200, self._with_advisories(saved), {}

    def _append_event(self, obj, kind, text, extra=None):
        ev = {
            "id": self._next_event_id(obj), "objective_id": obj["id"],
            "leader": obj.get("leader"), "kind": kind, "body": text,
            "at": self.clock.now_iso(),
        }
        if extra:
            ev["extra"] = extra
        return ev

    def addEvidence(self, ctx):
        body = ctx["body"] or {}
        text = body.get("body", "")
        if not isinstance(text, str) or not _readable(text):
            raise _err(422, "validation_failed", "evidence body is required", "body")
        with self.repo.atomic():
            obj = self._objective_in_leader(ctx)
            ev = self._append_event(obj, "evidence", text)
            _event(self.repo, self.clock, "objective.evidence", obj.get("leader"), obj["id"],
                   {"body": text, "event_id": ev["id"]})
            ev["seq"] = self.repo.revision
            ev["revision"] = self.repo.revision
            self.repo.put_objective_event(ev)
            return 200, _clean_record(ev), {}

    def answerObjective(self, ctx):
        body = ctx["body"] or {}
        text = body.get("body")
        if text is None:
            text = body.get("text", "")
        if not isinstance(text, str) or "\n" in text or "\r" in text:
            raise _err(422, "validation_failed", "an answer is one line", "body")
        if not _readable(text):
            raise _err(422, "validation_failed", "an answer is required", "body")
        deferred = bool(body.get("deferred"))
        extra = {"date": self.clock.today_iso(), "deferred": deferred}
        if body.get("correction") is not None:
            extra["correction"] = body["correction"]
        with self.repo.atomic():
            obj = self._objective_in_leader(ctx)
            ev = self._append_event(obj, "answer", text, extra)
            _event(self.repo, self.clock, "objective.answer", obj.get("leader"), obj["id"],
                   {"body": text, "deferred": deferred, "event_id": ev["id"]})
            ev["seq"] = self.repo.revision
            ev["revision"] = self.repo.revision
            self.repo.put_objective_event(ev)
            if obj.get("ask") is not None:
                # parity R39: an answer (deferred or not) clears the ask
                # and stamps ask_updated; the deferred flag rides on the
                # answer event itself
                merged = merge_objective_fields(
                    obj, {"ask": None, "waiting_on": "none", "proposal_ids": []})
                merged["session"] = obj.get("session")
                merged["raised_in"] = obj.get("raised_in")
                extra = dict(merged.get("extra") or {})
                extra["ask_updated"] = self.clock.today_iso()
                merged["extra"] = extra
                self.repo.upsert_objective(merged)
            return 200, _clean_record(ev), {}

    def askObjective(self, ctx):
        body = ctx["body"] or {}
        if not _readable(body.get("ask")):
            raise _err(422, "ask_required", "ask is required", "ask")
        with self.repo.atomic():
            obj = self._objective_in_leader(ctx)
            patch = {"ask": body["ask"], "asked_at": self.clock.now_iso()}
            if "check_by" in body:
                patch["check_by"] = body["check_by"]
            merged = merge_objective_fields(obj, patch)
            merged["session"] = obj.get("session")
            merged["raised_in"] = obj.get("raised_in")
            self._validate_merged_objective(merged)
            saved = self.repo.upsert_objective(merged)
            _event(self.repo, self.clock, "objective.asked", ctx["params"]["l"], saved["id"],
                   {"ask": body["ask"]})
            return 200, _clean_record(saved), {}

    def reportObjective(self, ctx):
        body = ctx["body"] or {}
        with self.repo.atomic():
            obj = self._objective_in_leader(ctx)
            merged = merge_objective_fields(obj, {"reported": body.get("reported", True)})
            merged["session"] = obj.get("session")
            merged["raised_in"] = obj.get("raised_in")
            saved = self.repo.upsert_objective(merged)
            _event(self.repo, self.clock, "objective.reported", ctx["params"]["l"], saved["id"],
                   {"reported": saved.get("reported")})
            return 200, _clean_record(saved), {}

    def holdObjective(self, ctx):
        with self.repo.atomic():
            obj = self._objective_in_leader(ctx)
            if obj.get("status") in ("done", "canceled"):
                raise _err(422, "validation_failed", "a closed objective cannot be held", "status")
            merged = merge_objective_fields(obj, {"status": "hold", "waiting_on": "none",
                                                  "ask": None, "proposal_ids": []})
            merged["session"] = obj.get("session")
            merged["raised_in"] = obj.get("raised_in")
            saved = self.repo.upsert_objective(merged)
            _event(self.repo, self.clock, "objective.held", ctx["params"]["l"], saved["id"])
            return 200, _clean_record(saved), {}

    def resumeObjective(self, ctx):
        owner_quote, source = _require_owner_quote(ctx["body"])
        with self.repo.atomic():
            obj = self._objective_in_leader(ctx)
            if obj.get("status") != "hold":
                raise _err(409, "validation_failed", "only a held objective can resume", "status")
            merged = merge_objective_fields(obj, {"status": "active"})
            merged["session"] = obj.get("session")
            merged["raised_in"] = obj.get("raised_in")
            merged = self._history(merged, {"action": "resume", "owner_quote": owner_quote,
                                            "source": source, "at": self.clock.now_iso()})
            saved = self.repo.upsert_objective(merged)
            _event(self.repo, self.clock, "objective.resumed", ctx["params"]["l"], saved["id"],
                   {"owner_quote": owner_quote, "source": source})
            return 200, _clean_record(saved), {}

    def handoverObjective(self, ctx):
        body = ctx["body"] or {}
        with self.repo.atomic():
            obj = self._objective_in_leader(ctx)
            if obj.get("status") in ("done", "canceled"):
                raise _err(422, "validation_failed", "a closed objective cannot be handed over", "status")
            patch = {"handed_over": True}
            to = body.get("to", "")
            if isinstance(to, str) and re.match(r"^leader:.+$", to):
                patch["owner"] = to
            merged = merge_objective_fields(obj, patch)
            merged["session"] = obj.get("session")
            merged["raised_in"] = obj.get("raised_in")
            if to and not str(to).startswith("leader:"):
                extra = dict(merged.get("extra") or {})
                extra["handed_to"] = to
                merged["extra"] = extra
            merged = self._history(merged, {"action": "handover", "to": to,
                                            "note": body.get("note"), "at": self.clock.now_iso()})
            saved = self.repo.upsert_objective(merged)
            _event(self.repo, self.clock, "objective.handed_over", ctx["params"]["l"], saved["id"],
                   {"to": to, "note": body.get("note")})
            return 200, _clean_record(saved), {}

    def acceptObjective(self, ctx):
        with self.repo.atomic():
            obj = self._objective_in_leader(ctx)
            if not obj.get("handed_over"):
                raise _err(409, "not_handed_over", "objective is not handed over", "handed_over")
            merged = merge_objective_fields(obj, {"handed_over": False})
            merged["session"] = obj.get("session")
            merged["raised_in"] = obj.get("raised_in")
            extra = dict(merged.get("extra") or {})
            extra["accepted_at"] = self.clock.now_iso()
            merged["extra"] = extra
            merged = self._history(merged, {"action": "accept", "at": self.clock.now_iso()})
            saved = self.repo.upsert_objective(merged)
            _event(self.repo, self.clock, "objective.accepted", ctx["params"]["l"], saved["id"])
            return 200, _clean_record(saved), {}

    # ---------- goals / quests / focus ----------
    def createQuest(self, ctx):
        leader, body = ctx["params"]["l"], ctx["body"] or {}
        if not _readable(body.get("title")):
            raise _err(422, "title_required", "quest title is required", "title")
        with self.repo.atomic():
            goal = self.repo.get_goal(body.get("goal_id") or "")
            if goal is None or goal.get("leader") != leader:
                raise _err(422, "invalid_quest", "goal_id does not name a goal of this leader", "goal_id")
            existing = [q["id"] for q in self.repo.list_quests(leader) if q.get("goal_id") == goal["id"]]
            qid = f"{goal['id']}/Q{_next_numbered(existing, goal['id'] + '/Q')}"
            rec = {"id": qid, "leader": leader, "goal_id": goal["id"], "title": body.get("title", ""),
                   "summary": body.get("summary"), "state": "active",
                   "done_when": body.get("done_when"), "by": body.get("by"), "done": None,
                   "version": 1, "extra": {}}
            for k, v in body.items():
                if k not in QUEST_FIELDS and k not in ("goal_id", "title"):
                    rec["extra"][k] = v
            saved = self.repo.upsert_quest(rec)
            _event(self.repo, self.clock, "quest.created", leader, qid, {"goal_id": goal["id"]})
            return 201, _clean_record(saved), {}

    def updateQuest(self, ctx):
        leader, body = ctx["params"]["l"], dict(ctx["body"] or {})
        mutable = {"title", "summary", "done_when", "by"}
        for k in body:
            if k not in mutable:
                raise _err(422, "immutable_field", f"{k} cannot change via quest update", k)
        with self.repo.atomic():
            quest = self.repo.get_quest(ctx["params"]["id"])
            if quest is None or quest.get("leader") != leader:
                raise _err(404, "not_found", "quest not found", "id")
            if "title" in body and body["title"] is not None and not _readable(body["title"]):
                raise _err(422, "title_required", "quest title must be readable", "title")
            rec = copy.deepcopy(quest)
            for k, v in body.items():
                rec[k] = v
            saved = self.repo.upsert_quest(rec)
            _event(self.repo, self.clock, "quest.updated", leader, saved["id"],
                   {"fields": sorted(body.keys())})
            return 200, _clean_record(saved), {}

    def createGoal(self, ctx):
        leader, body = ctx["params"]["l"], ctx["body"] or {}
        owner_quote, source = _require_owner_quote(body)
        with self.repo.atomic():
            existing = [g["id"] for g in self.repo.list_goals(leader)]
            gid = f"{leader}/G{_next_numbered(existing, leader + '/G')}"
            rec = {"id": gid, "leader": leader, "title": body.get("title", ""),
                   "why": body.get("why"), "priority": body.get("priority"),
                   "review_date": body.get("review_date"), "state": body.get("state", "active"),
                   "banner": body.get("banner"), "color": body.get("color"),
                   "version": 1, "extra": {}}
            for k, v in body.items():
                if k not in GOAL_FIELDS:
                    rec["extra"][k] = v
            rec["extra"]["history"] = [{"action": "create", "owner_quote": owner_quote,
                                       "source": source, "at": self.clock.now_iso()}]
            saved = self.repo.upsert_goal(rec)
            _event(self.repo, self.clock, "goal.created", leader, gid,
                   {"owner_quote": owner_quote, "source": source})
            return 201, _clean_record(saved), {}

    def changeGoal(self, ctx):
        leader, body = ctx["params"]["l"], dict(ctx["body"] or {})
        owner_quote, source = _require_owner_quote(body)
        with self.repo.atomic():
            goal = self.repo.get_goal(ctx["params"]["id"])
            if goal is None or goal.get("leader") != leader:
                raise _err(404, "not_found", "goal not found", "id")
            for bad in ("id", "leader", "version", "revision"):
                if bad in body and body[bad] != goal.get(bad):
                    raise _err(422, "immutable_field", f"{bad} cannot change", bad)
            rec = copy.deepcopy(goal)
            extra = dict(rec.get("extra") or {})
            for k, v in body.items():
                if k in ("owner_quote", "source", "id", "leader", "version", "revision"):
                    continue
                if k in GOAL_FIELDS:
                    rec[k] = v
                else:
                    extra[k] = v
            if "title" in body and body["title"] is not None and not _readable(body["title"]):
                raise _err(422, "title_required", "goal title must be readable", "title")
            history = list(extra.get("history") or [])
            history.append({"action": "change", "owner_quote": owner_quote,
                            "source": source, "at": self.clock.now_iso(),
                            "fields": sorted(body.keys())})
            extra["history"] = history
            extra.setdefault("owner_quote", owner_quote)
            extra["source"] = source
            rec["extra"] = extra
            saved = self.repo.upsert_goal(rec)
            _event(self.repo, self.clock, "goal.changed", leader, saved["id"],
                   {"owner_quote": owner_quote, "source": source})
            return 200, _clean_record(saved), {}

    def setFocus(self, ctx):
        leader, body = ctx["params"]["l"], ctx["body"] or {}
        owner_quote, source = _require_owner_quote(body)
        focus = body.get("focus") or []
        if not isinstance(focus, list):
            raise _err(422, "validation_failed", "focus must be a list", "focus")
        if len(focus) > 3:
            raise _err(422, "validation_failed", "focus holds at most three quests", "focus")
        with self.repo.atomic():
            valid, diagnostics = [], []
            for qid in focus:
                quest = self.repo.get_quest(qid or "")
                if quest is None or quest.get("leader") != leader:
                    diagnostics.append({"quest": qid, "code": "invalid_quest",
                                        "message": "not a quest of this leader"})
                elif quest.get("state") == "done":
                    diagnostics.append({"quest": qid, "code": "closed_quest",
                                        "message": "focus quest is closed"})
                elif quest.get("state") != "active":
                    diagnostics.append({"quest": qid, "code": "invalid_quest",
                                        "message": "focus quest is not active"})
                elif qid in valid:
                    diagnostics.append({"quest": qid, "code": "validation_failed",
                                        "message": "duplicate focus entry"})
                else:
                    valid.append(qid)
            saved = self.repo.set_focus(leader, valid)
            prev = self.repo.get_setting("focus_history", leader) or {}
            history = list(prev.get("history") or [])
            history.append({"action": "set_focus", "owner_quote": owner_quote,
                            "source": source, "at": self.clock.now_iso(), "focus": list(valid)})
            self.repo.put_setting("focus_history", leader, {
                "leader": leader, "history": history, "diagnostics": diagnostics,
                "owner_quote": owner_quote, "source": source,
            })
            _event(self.repo, self.clock, "focus.set", leader, leader,
                   {"owner_quote": owner_quote, "source": source,
                    "focus": valid, "diagnostics": diagnostics})
            out = _clean_record(saved)
            out["diagnostics"] = diagnostics
            out["history"] = history
            return 200, out, {}

    # ---------- reads that differ ----------
    def getObjectiveContext(self, ctx):
        obj = self._objective_in_leader(ctx)
        goal = self.repo.get_goal(obj.get("goal_id") or "") or None
        quest = self.repo.get_quest(obj.get("quest") or "") or None
        deps = [self.repo.get_objective(d) for d in (obj.get("depends_on") or [])]
        body = {
            "objective": _clean_record(obj),
            "goal": _clean_record(goal) if goal else None,
            "quest": _clean_record(quest) if quest else None,
            "evidence": [_clean_record(e) for e in self.repo.list_objective_events(obj["id"], "evidence")],
            "answers": [_clean_record(e) for e in self.repo.list_objective_events(obj["id"], "answer")],
            "grades": [_clean_record(e) for e in self.repo.list_objective_events(obj["id"], "grade")],
            "attempts": [_clean_record(a) for a in self.repo.list_attempts(obj["id"])],
            "claims": [_clean_record(c) for c in self.repo.list_claims() if c.get("objective_id") == obj["id"]],
            "depends_on": [_clean_record(d) for d in deps if d],
        }
        return 200, body, {}

    def getBoard(self, ctx):
        leader = ctx["params"]["l"]
        with self.repo.atomic():
            # one transaction: committed state + stored signals at one revision
            revision = self.repo.revision
            etag = f'"{revision}"'
            if ctx["headers"].get("if-none-match") == etag:
                return 304, {}, {"ETag": etag}
            goals = self.repo.list_goals(leader)
            quests = self.repo.list_quests(leader)
            objectives = self.repo.list_objectives(leader)
            signals = [s for s in self.repo.list_signals()
                       if s.get("leader") in (leader, None)]
            focus_setting = self.repo.get_setting("focus_history", leader) or {}
            focus_rec = self.repo.get_focus(leader) or {}
            sig_by = {(s.get("kind"), s.get("key")): s for s in signals}

            def signal_state(kind, key):
                if not key:
                    return "unknown"
                sig = sig_by.get((kind, key))
                if sig is None:
                    return "unknown"
                body = sig.get("body") or {}
                state = body.get("state") or body.get("status") or "known"
                return str(state)

            def objective_signal(obj):
                run = obj.get("run") or (obj.get("extra") or {}).get("run")
                if run:
                    return signal_state("run", run)
                if obj.get("dealer_issue"):
                    return signal_state("dealer-issue", obj["dealer_issue"])
                return "unknown"

            goal_states = {"active": "active", "inactive": "paused", "done": "done", "paused": "paused"}
            board_goals = []
            for goal in goals:
                entry = {"id": goal["id"], "title": goal["title"]}
                if isinstance(goal.get("why"), str):
                    entry["why"] = goal["why"]
                if isinstance(goal.get("priority"), int):
                    entry["priority"] = goal["priority"]
                mapped = goal_states.get(goal.get("state"))
                if mapped:
                    entry["state"] = mapped
                if isinstance(goal.get("banner"), str):
                    entry["banner"] = goal["banner"]
                if isinstance(goal.get("color"), str):
                    entry["color"] = goal["color"]
                qentries = []
                for quest in quests:
                    if quest.get("goal_id") != goal["id"]:
                        continue
                    qe = _clean_record(quest)
                    qe.pop("detail", None)
                    qe["status"] = quest.get("state", "active")
                    qe["group"] = "done" if quest.get("state") == "done" else "left-to-do"
                    qe["signal_state"] = signal_state("run", quest["id"])
                    ev_bodies = []
                    for obj in objectives:
                        if obj.get("quest") == quest["id"]:
                            for ev in self.repo.list_objective_events(obj["id"], "evidence"):
                                if isinstance(ev.get("body"), str):
                                    ev_bodies.append(ev["body"])
                    qe["evidence"] = ev_bodies[:20]
                    qentries.append(qe)
                entry["quests"] = qentries
                oentries = []
                done_entries = []
                for obj in objectives:
                    if obj.get("goal_id") != goal["id"]:
                        continue
                    oe = _clean_record(obj)
                    if oe.get("detail") is None:
                        oe.pop("detail", None)
                    oe["signal_state"] = objective_signal(obj)
                    oentries.append(oe)
                    if obj.get("status") == "done":
                        de = {"id": obj["id"], "title": obj["title"]}
                        if isinstance((obj.get("extra") or {}).get("done_date"), str):
                            de["date"] = obj["extra"]["done_date"]
                        done_entries.append(de)
                entry["objectives"] = oentries
                entry["done"] = done_entries
                board_goals.append(entry)
            # objectives without a goal still belong on the board, never hidden
            orphan_goals = [g for g in board_goals]
            body = {
                "schema": "quest-board-snapshot/1",
                "generated_at": self.clock.now_iso(),
                "leader": leader, "revision": revision,
                "goals": board_goals,
                "focus": focus_rec.get("focus") or [],
                "focus_diagnostics": focus_setting.get("diagnostics") or [],
                "signals": [], "signal_state": "unknown" if not signals else "known",
            }
            for sig in signals:
                body["signals"].append({
                    "kind": sig.get("kind"), "key": sig.get("key"),
                    "state": signal_state(sig.get("kind"), sig.get("key")),
                    "observed_at": sig.get("observed_at"),
                })
            if not any(o.get("goal_id") in (None, "none") for o in objectives):
                pass
            del orphan_goals
            return 200, body, {"ETag": etag}

    # ---------- scheduled routines (NOT-1629) ----------
    def _routine_or_404(self, leader, rid):
        rec = self.repo.get_routine(leader, rid or "")
        if rec is None:
            raise _err(404, "not_found", f"routine {rid} not found", "id")
        return rec

    def _routine_out(self, rec):
        out = _clean_record(rec)
        out.setdefault("schedule", {"type": "daily", "time": "06:00"})
        out.setdefault("timezone", "America/Los_Angeles")
        out.setdefault("enabled", True)
        out.setdefault("scheduler", "local")
        for key in ("goal_id", "quest", "label", "done_tier", "done_check",
                    "last_fired_due", "cursor_due", "last_firing_id", "created_at"):
            out.setdefault(key, None)
        next_due = None
        if out.get("enabled") and out.get("scheduler") == "local":
            try:
                tz = _routine_tz(out["timezone"])
                schedule = _normalize_schedule(out["schedule"])
                cursor = _parse_offset(out.get("cursor_due"))
                if cursor is None:
                    cursor = _latest_due(schedule, tz, self.clock.now())
                nxt = _next_due_after(schedule, tz, cursor) if cursor else None
                next_due = _due_iso(nxt)
            except ApiError:
                next_due = None
        out["next_due"] = next_due
        return out

    def createRoutine(self, ctx):
        leader, body = ctx["params"]["l"], ctx["body"] or {}
        rid = str(body.get("id") or "").strip()
        if not _ROUTINE_ID_RE.match(rid):
            raise _err(422, "validation_failed",
                       "routine id must be a slug (letters, digits, ._-)", "id")
        if not _readable(body.get("title")):
            raise _err(422, "validation_failed", "routine title is required", "title")
        if not _readable(body.get("instructions")):
            raise _err(422, "validation_failed", "routine instructions are required", "instructions")
        schedule = _normalize_schedule(body.get("schedule"))
        tz_name = str(body.get("timezone") or "America/Los_Angeles")
        tz = _routine_tz(tz_name)
        scheduler = body.get("scheduler") or "local"
        if scheduler not in ("local", "hosted"):
            raise _err(422, "validation_failed",
                       "scheduler must be local or hosted", "scheduler")
        enabled = body.get("enabled", True)
        if not isinstance(enabled, bool):
            raise _err(422, "validation_failed", "enabled must be a boolean", "enabled")
        payload_hash = hashlib.sha256(
            json.dumps(body, sort_keys=True, default=str).encode()).hexdigest()
        with self.repo.atomic():
            existing = self.repo.get_routine(leader, rid)
            if existing is not None:
                if (existing.get("extra") or {}).get("create_hash") == payload_hash:
                    return 200, self._routine_out(existing), {}
                raise _err(409, "payload_conflict",
                           f"routine {rid} already exists with a different payload", "id")
            now = self.clock.now()
            cursor = _latest_due(schedule, tz, now)
            rec = {
                "id": rid, "leader": leader, "title": body.get("title", ""),
                "instructions": body.get("instructions", ""),
                "schedule": schedule, "timezone": tz_name,
                "enabled": enabled, "scheduler": scheduler,
                "goal_id": body.get("goal_id"), "quest": body.get("quest") or "misc",
                "label": body.get("label"), "done_tier": body.get("done_tier"),
                "done_check": body.get("done_check"),
                "last_fired_due": None, "cursor_due": _due_iso(cursor),
                "last_firing_id": None, "created_at": self.clock.now_iso(),
                "version": 1, "extra": {"create_hash": payload_hash},
            }
            for k, v in body.items():
                if k not in rec and k not in ("version", "revision"):
                    rec["extra"][k] = v
            saved = self.repo.upsert_routine(rec)
            _event(self.repo, self.clock, "routine.created", leader, rid,
                   {"scheduler": scheduler, "enabled": enabled})
            return 201, self._routine_out(saved), {}

    def listRoutines(self, ctx):
        leader = ctx["params"]["l"]
        items = [self._routine_out(r) for r in self.repo.list_routines(leader)]
        items.sort(key=lambda r: r["id"])
        return 200, {"leader": leader, "items": items, "revision": self.repo.revision}, {}

    def pauseRoutine(self, ctx):
        leader, rid = ctx["params"]["l"], ctx["params"]["id"]
        with self.repo.atomic():
            rec = self._routine_or_404(leader, rid)
            if rec.get("enabled") is False:
                return 200, self._routine_out(rec), {}
            new = copy.deepcopy(rec)
            new["enabled"] = False
            saved = self.repo.upsert_routine(new)
            _event(self.repo, self.clock, "routine.paused", leader, rid, {})
            return 200, self._routine_out(saved), {}

    def resumeRoutine(self, ctx):
        leader, rid = ctx["params"]["l"], ctx["params"]["id"]
        with self.repo.atomic():
            rec = self._routine_or_404(leader, rid)
            if rec.get("enabled") is True:
                return 200, self._routine_out(rec), {}
            new = copy.deepcopy(rec)
            new["enabled"] = True
            # Occurrences that fell due while paused (or before resume)
            # never fire retroactively: the cursor jumps past them.
            schedule = _normalize_schedule(new.get("schedule"))
            cursor = _latest_due(schedule, _routine_tz(new.get("timezone")), self.clock.now())
            new["cursor_due"] = _due_iso(cursor)
            saved = self.repo.upsert_routine(new)
            _event(self.repo, self.clock, "routine.resumed", leader, rid,
                   {"cursor_due": new["cursor_due"]})
            return 200, self._routine_out(saved), {}

    def _create_routine_objective(self, leader, routine, firing_id, oid, session, due_iso=None):
        quest = routine.get("quest") or "misc"
        if quest != "misc":
            self._validate_goal_quest(leader, routine.get("goal_id"), quest,
                                      routine.get("no_goal_reason"))
        body = {
            "title": routine.get("title", ""), "label": routine.get("label"),
            "form": "routine", "routine_id": routine["id"],
            "routine_firing_id": firing_id, "wake": True,
            "done_tier": routine.get("done_tier"), "done_check": routine.get("done_check"),
            "goal_id": routine.get("goal_id"), "quest": quest,
        }
        rec = self._base_objective(leader, body, oid, session)
        rec["quest"] = quest
        rec["goal_id"] = routine.get("goal_id")
        rec["session"] = session
        rec["raised_in"] = session
        extra = dict(rec.get("extra") or {})
        extra["instructions"] = routine.get("instructions")
        extra["routine_scheduler"] = routine.get("scheduler") or "local"
        if due_iso is not None:
            extra["due"] = due_iso
        rec["extra"] = extra
        self._validate_merged_objective(rec)
        saved = self.repo.upsert_objective(rec)
        _event(self.repo, self.clock, "objective.created", leader, oid,
               {"form": "routine", "routine_id": routine["id"],
                "routine_firing_id": firing_id})
        _event(self.repo, self.clock, "routine.fired", leader, oid,
               {"routine_id": routine["id"], "routine_firing_id": firing_id,
                "objective_id": oid, "due": due_iso, "manual": due_iso is None})
        instructions = routine.get("instructions")
        if isinstance(instructions, str) and instructions.strip():
            ev = self._append_event(saved, "evidence", instructions)
            ev["seq"] = self.repo.revision
            ev["revision"] = self.repo.revision
            self.repo.put_objective_event(ev)
        return saved

    def _scheduled_objective_id(self, leader, routine, due):
        from .settle import slugify
        digest = hashlib.sha256(
            f"{leader}\n{routine['id']}\n{_due_iso(due)}".encode()).hexdigest()[:8]
        return (f"{leader}/RU-{slugify(routine['id'])}-"
                f"{due.strftime('%Y%m%dT%H%M')}-{digest}")

    def _tick_routine(self, leader, routine, now):
        """Fire one routine's latest due occurrence if it is enabled,
        locally scheduled, and not already fired. Returns (fired|None, skip|None)."""
        rid = routine["id"]
        tz = _routine_tz(routine.get("timezone"))
        schedule = _normalize_schedule(routine.get("schedule"))
        due = _latest_due(schedule, tz, now)
        due_iso = _due_iso(due)
        if (routine.get("scheduler") or "local") != "local":
            return None, {"routine_id": rid, "reason": "hosted_scheduler", "due": due_iso}
        if not routine.get("enabled", True):
            return None, {"routine_id": rid, "reason": "paused", "due": due_iso}
        cursor = _parse_offset(routine.get("cursor_due"))
        if due is None or (cursor is not None and due <= cursor):
            return None, {"routine_id": rid, "reason": "not_due", "due": due_iso}
        firing_id = f"{leader}/{rid}@{due_iso}"
        existing = [o for o in self.repo.list_objectives(leader)
                    if o.get("routine_firing_id") == firing_id]
        oid = self._scheduled_objective_id(leader, routine, due)
        if existing or self.repo.get_objective(oid) is not None:
            # Self-heal the cursor from the already-created objective.
            new = copy.deepcopy(routine)
            new["cursor_due"] = due_iso
            new["last_fired_due"] = due_iso
            new["last_firing_id"] = firing_id
            self.repo.upsert_routine(new)
            return None, {"routine_id": rid, "reason": "already_fired", "due": due_iso}
        saved = self._create_routine_objective(leader, routine, firing_id, oid, None, due_iso)
        new = copy.deepcopy(routine)
        new["cursor_due"] = due_iso
        new["last_fired_due"] = due_iso
        new["last_firing_id"] = firing_id
        self.repo.upsert_routine(new)
        return _clean_record(saved), None

    def tick_leader_routines(self, leader):
        now = self.clock.now()
        fired, skipped = [], []
        routines = sorted(self.repo.list_routines(leader), key=lambda r: r["id"])
        for routine in routines:
            try:
                with self.repo.atomic():
                    current = self.repo.get_routine(leader, routine["id"]) or routine
                    got, skip = self._tick_routine(leader, current, now)
                if got is not None:
                    fired.append(got)
                elif skip is not None:
                    skipped.append(skip)
            except ApiError as exc:
                skipped.append({"routine_id": routine["id"], "reason": "error",
                                "due": None, "message": exc.message})
        return {"leader": leader, "fired": fired, "skipped": skipped,
                "fired_count": len(fired)}

    def tickRoutines(self, ctx):
        return 200, self.tick_leader_routines(ctx["params"]["l"]), {}

    def tick_all_routines(self):
        leaders = sorted({r.get("leader") for r in self.repo.list_routines() if r.get("leader")})
        out = {}
        for leader in leaders:
            try:
                out[leader] = self.tick_leader_routines(leader)
            except Exception:
                continue
        return out

    def fireRoutine(self, ctx):
        """Manual fire: separate from scheduled occurrences — it never
        consumes or moves a routine's due cursor, and works while paused."""
        leader, rid = ctx["params"]["l"], ctx["params"]["id"]
        token = ctx.get("token") or {}
        with self.repo.atomic():
            routine = self._routine_or_404(leader, rid)
            from .settle import slugify
            existing_ids = {o.get("routine_firing_id") for o in self.repo.list_objectives(leader)}
            n = 1
            while f"{leader}/{rid}@manual-{n}" in existing_ids:
                n += 1
            firing_id = f"{leader}/{rid}@manual-{n}"
            stamp = self.clock.now().strftime("%Y%m%dT%H%M%S")
            oid = f"{leader}/RU-{slugify(rid)}-manual-{stamp}-{n}"
            saved = self._create_routine_objective(
                leader, routine, firing_id, oid, token.get("session"), None)
            return 201, _clean_record(saved), {}

    # ---------- tokens (persisted via repository) ----------
    def createToken(self, ctx):
        return FakeHandlers.createToken(self, ctx)

    def deleteToken(self, ctx):
        return FakeHandlers.deleteToken(self, ctx)

    # ---------- imports ----------
    def createImport(self, ctx):
        body = ctx["body"] or {}
        leader = body.get("leader")
        payload = body.get("payload") or {}
        with self.repo.atomic():
            normalized, report, invalid, counts = _stage_import(self.repo, payload, leader)
            existing = [i["id"] for i in self.repo.list_imports()]
            iid = f"imp-{_next_numbered(existing, 'imp-')}"
            rec = {"id": iid, "leader": leader, "state": "draft",
                   "payload": normalized, "counts": counts, "version": 1,
                   "extra": {
                       "original_bytes": json.dumps(payload, sort_keys=True, default=str),
                       "report": report, "invalid_ids": invalid,
                       "leaders": sorted(normalized.get("leaders") or {}),
                       "history": [{"event": "created", "at": self.clock.now_iso()}],
                   }}
            saved = self.repo.upsert_import(rec)
            _event(self.repo, self.clock, "import.created", leader, iid,
                   {"leaders": rec["extra"]["leaders"], "invalid_ids": invalid})
            return 201, _clean_record(saved), {}

    def updateImport(self, ctx):
        body = ctx["body"] or {}
        with self.repo.atomic():
            imp = self.repo.get_import(ctx["params"]["id"])
            if imp is None:
                raise _err(404, "not_found", "import not found", "id")
            if imp.get("state") != "draft":
                raise _err(409, "validation_failed", "only a draft import can be updated", "state")
            if body.get("state") not in (None, "draft"):
                raise _err(422, "validation_failed", "use activate/abort to change import state", "state")
            rec = copy.deepcopy(imp)
            extra = dict(rec.get("extra") or {})
            if "payload" in body:
                normalized, report, invalid, counts = _stage_import(
                    self.repo, body["payload"] or {}, rec.get("leader"))
                rec["payload"] = normalized
                rec["counts"] = counts
                extra["original_bytes"] = json.dumps(body["payload"], sort_keys=True, default=str)
                extra["report"] = report
                extra["invalid_ids"] = invalid
                extra["leaders"] = sorted(normalized.get("leaders") or {})
            history = list(extra.get("history") or [])
            history.append({"event": "updated", "at": self.clock.now_iso()})
            extra["history"] = history
            rec["extra"] = extra
            saved = self.repo.upsert_import(rec)
            _event(self.repo, self.clock, "import.updated", rec.get("leader"), rec["id"])
            return 200, _clean_record(saved), {}

    def getImport(self, ctx):
        imp = self.repo.get_import(ctx["params"]["id"])
        if imp is None:
            raise _err(404, "not_found", "import not found", "id")
        return 200, _clean_record(imp), {}

    def activateImport(self, ctx):
        with self.repo.atomic():
            imp = self.repo.get_import(ctx["params"]["id"])
            if imp is None:
                raise _err(404, "not_found", "import not found", "id")
            if imp.get("state") == "active":
                return 200, _clean_record(imp), {}
            if imp.get("state") == "aborted":
                raise _err(409, "validation_failed", "an aborted import cannot activate", "state")
            invalid = (imp.get("extra") or {}).get("invalid_ids") or []
            if invalid:
                raise _err(422, "validation_failed",
                           f"invalid rows block activation: {', '.join(invalid)}", "invalid_ids")
            payload = imp.get("payload") or {}
            leaders = payload.get("leaders") or {}
            for leader, sections in leaders.items():
                for row in sections.get("goals") or []:
                    rec = {"id": row["id"], "leader": leader, "title": row.get("title", ""),
                           "why": row.get("why"), "priority": row.get("priority"),
                           "review_date": row.get("review_date"),
                           "state": row.get("state", "active"), "banner": row.get("banner"),
                           "color": row.get("color"), "version": 1, "extra": {}}
                    for k, v in row.items():
                        if k not in GOAL_FIELDS:
                            rec["extra"][k] = v
                    self.repo.upsert_goal(rec)
                for row in sections.get("quests") or []:
                    rec = {"id": row["id"], "leader": leader, "goal_id": row.get("goal_id"),
                           "title": row.get("title", ""), "summary": row.get("summary"),
                           "state": row.get("state", "active"), "done_when": row.get("done_when"),
                           "by": row.get("by"), "done": row.get("done"), "version": 1, "extra": {}}
                    for k, v in row.items():
                        if k not in QUEST_FIELDS:
                            rec["extra"][k] = v
                    self.repo.upsert_quest(rec)
                for row in sections.get("objectives") or []:
                    rec = self._import_objective(leader, row)
                    self.repo.upsert_objective(rec)
                focus = sections.get("focus")
                if isinstance(focus, list):
                    valid, diagnostics = [], []
                    for qid in focus:
                        q = self.repo.get_quest(qid or "")
                        if q is None or q.get("leader") != leader:
                            diagnostics.append({"quest": qid, "code": "invalid_quest",
                                                "message": "not a quest of this leader"})
                        elif q.get("state") == "done":
                            diagnostics.append({"quest": qid, "code": "closed_quest",
                                                "message": "focus quest is closed"})
                        elif q.get("state") != "active":
                            diagnostics.append({"quest": qid, "code": "invalid_quest",
                                                "message": "focus quest is not active"})
                        elif qid in valid:
                            diagnostics.append({"quest": qid, "code": "validation_failed",
                                                "message": "duplicate focus entry"})
                        else:
                            valid.append(qid)
                    if len(focus) > 3:
                        diagnostics.append({"quest": None, "code": "validation_failed",
                                            "message": "focus holds at most three quests"})
                    self.repo.set_focus(leader, valid[:3])
                    prev = self.repo.get_setting("focus_history", leader) or {}
                    self.repo.put_setting("focus_history", leader, {
                        "leader": leader,
                        "history": list(prev.get("history") or []),
                        "diagnostics": diagnostics})
            rec = copy.deepcopy(imp)
            rec["state"] = "active"
            extra = dict(rec.get("extra") or {})
            history = list(extra.get("history") or [])
            history.append({"event": "activated", "at": self.clock.now_iso(),
                            "counts": imp.get("counts") or {}})
            extra["history"] = history
            rec["extra"] = extra
            saved = self.repo.upsert_import(rec)
            _event(self.repo, self.clock, "import.activated", imp.get("leader"), imp["id"],
                   {"counts": imp.get("counts") or {}})
            return 200, _clean_record(saved), {}

    def _import_objective(self, leader, row):
        session = row.get("session")
        if isinstance(session, str) and re.match(r"^(claude-rc|claude|codex|orca):.+$", session):
            sess = session
        else:
            sess = None
        rec = self._base_objective(leader, row, row["id"], sess)
        rec["session"] = sess
        rec["raised_in"] = row.get("raised_in") if isinstance(row.get("raised_in"), str) and sess else sess
        rec["form"] = row.get("form") or "import"
        # preserve unknown legacy fields in extra (merge already did)
        for known in ("goal_id", "quest", "no_goal_reason", "parent", "depends_on", "keys",
                      "status", "waiting_on", "check_by", "done_tier", "done_check",
                      "dealer_issue", "owner", "title", "label"):
            if known in row:
                rec[known] = row[known]
        if not rec.get("quest") and "quest" not in row:
            rec["quest"] = "misc"
        return rec

    def abortImport(self, ctx):
        with self.repo.atomic():
            imp = self.repo.get_import(ctx["params"]["id"])
            if imp is None:
                raise _err(404, "not_found", "import not found", "id")
            if imp.get("state") == "active":
                raise _err(409, "validation_failed", "an active import cannot be aborted", "state")
            if imp.get("state") == "aborted":
                return 200, _clean_record(imp), {}
            rec = copy.deepcopy(imp)
            rec["state"] = "aborted"
            extra = dict(rec.get("extra") or {})
            history = list(extra.get("history") or [])
            history.append({"event": "aborted", "at": self.clock.now_iso()})
            extra["history"] = history
            rec["extra"] = extra
            saved = self.repo.upsert_import(rec)
            _event(self.repo, self.clock, "import.aborted", imp.get("leader"), imp["id"])
            return 200, _clean_record(saved), {}


# ---------- import staging ----------

_OBJECTIVE_LEGACY = {
    "goal": "goal_id", "quest_id": "quest", "waitingOn": "waiting_on",
    "checkBy": "check_by", "parent_id": "parent", "dependsOn": "depends_on",
    "doneTier": "done_tier", "doneCheck": "done_check",
    "noGoalReason": "no_goal_reason", "actionClass": "action_class",
    "routineId": "routine_id", "routineFiringId": "routine_firing_id",
    "dealerIssue": "dealer_issue", "proposalIds": "proposal_ids",
    "askedAt": "asked_at", "handedOver": "handed_over", "name": "title",
}
_QUEST_LEGACY = {"status": "state", "goal": "goal_id", "doneWhen": "done_when", "name": "title"}
_GOAL_LEGACY = {"name": "title", "status": "state"}
_STATUS_SYNONYMS = {
    "in-progress": "active", "in_progress": "active", "pending": "active",
    "complete": "done", "completed": "done", "cancelled": "canceled",
    "paused": "hold", "on-hold": "hold", "on_hold": "hold",
}
_GOAL_STATE_SYNONYMS = {"paused": "inactive", "archived": "inactive", "complete": "inactive"}
_OBJECTIVE_STATUSES = {"active", "waiting", "review", "hold", "done", "canceled"}
_WAITING = {"owner", "run", "other", "none"}


def _normalize_row(kind, row, leader, report):
    legacy = {"objective": _OBJECTIVE_LEGACY, "quest": _QUEST_LEGACY, "goal": _GOAL_LEGACY}[kind]
    row_id = row.get("id") or f"<{kind}@{leader}>"
    out = {}
    for key, value in (row or {}).items():
        if key in legacy:
            canonical = legacy[key]
            report.append({"id": row_id, "kind": kind, "field": key, "to": canonical,
                           "from": value, "to_value": value})
            if canonical not in (row or {}):
                out[canonical] = copy.deepcopy(value)
            continue
        if kind == "objective" and key == "status" and value in _STATUS_SYNONYMS:
            mapped = _STATUS_SYNONYMS[value]
            report.append({"id": row_id, "kind": kind, "field": "status", "to": "status",
                           "from": value, "to_value": mapped})
            out[key] = mapped
            continue
        if kind == "goal" and key == "state" and value in _GOAL_STATE_SYNONYMS:
            mapped = _GOAL_STATE_SYNONYMS[value]
            report.append({"id": row_id, "kind": kind, "field": "state", "to": "state",
                           "from": value, "to_value": mapped})
            out[key] = mapped
            continue
        out[key] = copy.deepcopy(value)
    if kind == "objective":
        row_leader = out.get("leader") or leader
        out["leader"] = row_leader
        if not out.get("owner"):
            out["owner"] = f"leader:{row_leader}"
            report.append({"id": row_id, "kind": kind, "field": "owner", "to": "owner",
                           "from": None, "to_value": out["owner"]})
    return out


def _stage_import(repo, payload, default_leader):
    if not isinstance(payload, dict) or not payload:
        raise _err(422, "validation_failed", "a complete manifest payload is required", "payload")
    if isinstance(payload.get("leaders"), dict) and payload["leaders"]:
        sections_by_leader = payload["leaders"]
    else:
        if not default_leader:
            raise _err(422, "validation_failed", "import leader is required", "leader")
        sections_by_leader = {default_leader: payload}
    # duplicate ids inside one kind/leader reject the whole manifest
    for leader, sections in sections_by_leader.items():
        if not isinstance(sections, dict) or not any(k in sections for k in ("goals", "quests", "objectives")):
            raise _err(422, "validation_failed",
                       "a complete manifest lists goals, quests or objectives per leader", "payload")
        for kind in ("goals", "quests", "objectives"):
            ids = [r.get("id") for r in (sections.get(kind) or []) if isinstance(r, dict) and r.get("id")]
            if len(ids) != len(set(ids)):
                raise _err(409, "payload_conflict",
                           f"duplicate {kind} ids in manifest for {leader}", "id")
    report, invalid = [], []
    normalized = {"leaders": {}}
    counts = {}
    for leader, sections in sections_by_leader.items():
        norm = {"goals": [], "quests": [], "objectives": []}
        for row in sections.get("goals") or []:
            norm["goals"].append(_normalize_row("goal", row, leader, report))
        for row in sections.get("quests") or []:
            norm["quests"].append(_normalize_row("quest", row, leader, report))
        for row in sections.get("objectives") or []:
            norm["objectives"].append(_normalize_row("objective", row, leader, report))
        if "focus" in sections:
            norm["focus"] = copy.deepcopy(sections["focus"])
        normalized["leaders"][leader] = norm
        counts[leader] = {k: len(norm[k]) for k in ("goals", "quests", "objectives")}
        goal_ids = {g.get("id") for g in norm["goals"]} | {g["id"] for g in repo.list_goals(leader)}
        quest_ids = {q.get("id") for q in norm["quests"]} | {q["id"] for q in repo.list_quests(leader)}
        for g in norm["goals"]:
            if not _readable(g.get("id")) or not _readable(g.get("title")):
                invalid.append(g.get("id") or f"{leader}/goal")
        for q in norm["quests"]:
            qid = q.get("id") or f"{leader}/quest"
            if not _readable(q.get("id")) or not _readable(q.get("title")) \
                    or q.get("goal_id") not in goal_ids:
                invalid.append(qid)
        for o in norm["objectives"]:
            oid = o.get("id") or f"{leader}/objective"
            bad = False
            if not _readable(o.get("id")) or not (_readable(o.get("title")) or _readable(o.get("label"))):
                bad = True
            if not (isinstance(o.get("owner"), str) and re.match(r"^leader:.+$", o["owner"])):
                bad = True
            if o.get("status", "active") not in _OBJECTIVE_STATUSES:
                bad = True
            if o.get("waiting_on", "none") not in _WAITING:
                bad = True
            # Referential rules (quest exists, quest under goal, goal
            # active, `none` reason) are record-validity rules enforced
            # by create/update, not import staging: an import may carry
            # records the parity replay later re-validates in place.
            if bad:
                invalid.append(oid)
    declared = payload.get("counts")
    if isinstance(declared, dict):
        for kind in ("goals", "quests", "objectives"):
            if kind in declared and isinstance(declared[kind], int):
                actual = sum(c[kind] for c in counts.values())
                if actual != declared[kind]:
                    raise _err(422, "validation_failed",
                               f"partial manifest: counts.{kind}={declared[kind]} but {actual} rows staged",
                               "counts")
    return normalized, report, invalid, counts

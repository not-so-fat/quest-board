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
from .http_api import OPENAPI, FakeHandlers, _clean_record, _next_numbered, _objective_or_404, public_token
from .repository import merge_objective_fields
from .settle import normalize_owner_yes, validate_quest_stances, validate_quest_why

_PLACEHOLDERS = {"", "?", "...", "todo", "tbd", "wip", "n/a", "none", "null"}

# NOT-1924: Sessions states for the board's additive Quest owner
# fields (mirrors work.mjs questLead). Confirmed-gone reads ended
# however old the signal is; a live state reads running only from a
# fresh signal (observed within _LEAD_SIGNAL_TTL_SECONDS of the read
# clock, the same 3600s horizon as work.mjs RUN_SIGNAL_TTL_SECONDS):
# a missing, stale or unobserved live signal reads unknown, never
# running.
_LEAD_SIGNAL_TTL_SECONDS = 3600
_LEAD_GONE_STATES = {"gone", "dead", "confirmed_gone", "confirmed-gone",
                     "ended", "canceled", "cancelled"}
_LEAD_LIVE_STATES = {"running", "live", "pending", "accepted", "uncertain",
                     "active", "in-flight", "inflight", "queued", "open"}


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
        if quest_rec.get("state") in ("done", "dropped"):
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
            if form == "request":
                # NOT-1928: retired creation path (the HTTP boundary
                # refuses first; direct handler callers get the same
                # explicit answer). Nothing is stored.
                raise _err(422, "unsupported_form",
                           "form=request is unsupported and retired: nothing was stored; "
                           "deliver cross-leader messages through the host wake/inbox instead", "form")
            if form == "routine":
                return self._create_routine(ctx, leader, body, token, form)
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

    def _create_routine(self, ctx, leader, body, token, form):
        # Shared with the scheduled-routine firing path (routines.py):
        # one creation route for form=routine objectives.
        from .routines import insert_routine_objective
        given_id = body.get("id")
        if not _readable(given_id):
            raise _err(422, "validation_failed", "routine creation needs the given id", "id")
        quest = body.get("quest") or "misc"
        canonical_body = dict(body, quest=quest, form=form)
        existing = self.repo.get_objective(given_id)
        if existing is not None:
            stored_hash = hashlib.sha256(
                json.dumps(canonical_body, sort_keys=True, default=str).encode()).hexdigest()
            if (existing.get("extra") or {}).get("create_hash") == stored_hash:
                return 200, _clean_record(existing), {}
            raise _err(409, "payload_conflict",
                       "id already exists with a different payload", "id")
        if quest != "misc":
            self._validate_goal_quest(leader, body.get("goal_id"), quest, body.get("no_goal_reason"))
        _status, saved, _created = insert_routine_objective(
            self.repo, self.clock, leader, canonical_body,
            token.get("session"), validate_merged=self._validate_merged_objective)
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
            # NOT-1932: clarification fields are stamped only when
            # supplied, so a quest created without them keeps its
            # exact pre-existing shape (mirrors handlers.mjs).
            if "why" in body:
                rec["why"] = validate_quest_why(body["why"])
            if "owner_yes" in body:
                rec["owner_yes"] = normalize_owner_yes(body["owner_yes"], body, self.clock)
            if "stances" in body:
                rec["stances"] = validate_quest_stances(body["stances"])
            for k, v in body.items():
                if k not in QUEST_FIELDS and k not in ("goal_id", "title"):
                    rec["extra"][k] = v
            saved = self.repo.upsert_quest(rec)
            _event(self.repo, self.clock, "quest.created", leader, qid, {"goal_id": goal["id"]})
            return 201, _clean_record(saved), {}

    def updateQuest(self, ctx):
        leader, body = ctx["params"]["l"], dict(ctx["body"] or {})
        # NOT-1932 (mirrors handlers.mjs serve): `state` may change
        # here only as a pause, a resume or an owner-word reopen;
        # closing (done/dropped) stays with its own endpoint.
        # `owner_quote`/`source` ride along as the reopening owner's
        # words and are never stored as quest fields; `session` is
        # the caller's plain chat label, never a stored field.
        mutable = {"title", "summary", "done_when", "by", "lead", "why",
                   "owner_yes", "stances", "pause_reason", "state",
                   "owner_quote", "source"}
        for k in body:
            if k != "session" and k not in mutable:
                raise _err(422, "immutable_field", f"{k} cannot change via quest update", k)
        with self.repo.atomic():
            quest = self.repo.get_quest(ctx["params"]["id"])
            if quest is None or quest.get("leader") != leader:
                raise _err(404, "not_found", "quest not found", "id")
            if "title" in body and body["title"] is not None and not _readable(body["title"]):
                raise _err(422, "title_required", "quest title must be readable", "title")
            has_why = "why" in body
            why_value = validate_quest_why(body["why"]) if has_why else None
            has_owner_yes = "owner_yes" in body
            owner_yes_value = (
                normalize_owner_yes(body["owner_yes"], body, self.clock)
                if has_owner_yes else None)
            has_stances = "stances" in body
            stances_value = validate_quest_stances(body["stances"]) if has_stances else None
            current_state = quest.get("state") or "active"
            closed = current_state in ("done", "dropped")
            transition = None
            pause_reason = None
            reopen_words = None
            if "state" in body:
                desired = body["state"]
                if desired not in ("active", "paused", "done", "dropped"):
                    raise _err(422, "validation_failed",
                               f"unknown quest state {desired}", "state")
                if desired in ("done", "dropped"):
                    raise _err(422, "immutable_field",
                               "state cannot change via quest update", "state")
                if desired == "paused":
                    if closed:
                        raise _err(422, "validation_failed",
                                   "a closed quest cannot be paused", "state")
                    if "pause_reason" in body:
                        pause_reason = body["pause_reason"]
                    elif current_state == "paused":
                        pause_reason = quest.get("pause_reason")
                    if not _readable(pause_reason):
                        raise _err(422, "validation_failed",
                                   "a paused quest needs a reason", "pause_reason")
                    if current_state != "paused":
                        transition = "pause"
                elif current_state == "paused":
                    transition = "resume"
                elif closed:
                    owner_quote, source = _require_owner_quote(body)
                    reopen_words = {"owner_quote": owner_quote, "source": source}
                    transition = "reopen"
            elif "pause_reason" in body:
                if current_state != "paused":
                    raise _err(422, "validation_failed",
                               "pause_reason is recorded by pausing the quest (state paused)",
                               "pause_reason")
                pause_reason = body["pause_reason"]
                if not _readable(pause_reason):
                    raise _err(422, "validation_failed",
                               "a paused quest needs a reason", "pause_reason")
            rec = copy.deepcopy(quest)
            for k, v in body.items():
                if k not in ("session", "owner_quote", "source"):
                    rec[k] = copy.deepcopy(v)
            if has_why:
                rec["why"] = why_value
            if has_owner_yes:
                rec["owner_yes"] = owner_yes_value
                if owner_yes_value:
                    rec = self._history(rec, {
                        "action": "owner_yes",
                        "owner_quote": owner_yes_value["answer"],
                        "source": owner_yes_value["source"],
                        "at": owner_yes_value["at"],
                    })
            if has_stances:
                rec["stances"] = stances_value
            if transition == "pause" or (rec.get("state") == "paused" and pause_reason):
                rec["pause_reason"] = pause_reason
            if transition == "resume":
                rec["pause_reason"] = None
            if transition == "reopen":
                rec["pause_reason"] = None
                rec["outcome"] = None
                rec["drop_reason"] = None
                rec["done"] = None
                rec = self._history(rec, {
                    "action": "reopen", "owner_quote": reopen_words["owner_quote"],
                    "source": reopen_words["source"], "at": self.clock.now_iso(),
                })
            saved = self.repo.upsert_quest(rec)
            _event(self.repo, self.clock, "quest.updated", leader, saved["id"],
                   {"fields": sorted(body.keys())})
            if transition == "pause":
                _event(self.repo, self.clock, "quest.paused", leader, saved["id"],
                       {"reason": pause_reason})
            elif transition == "resume":
                _event(self.repo, self.clock, "quest.resumed", leader, saved["id"], {})
            elif transition == "reopen":
                _event(self.repo, self.clock, "quest.reopened", leader, saved["id"],
                       dict(reopen_words))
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
                elif quest.get("state") in ("done", "dropped"):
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
            goals = self.repo.list_goals(leader)
            quests = self.repo.list_quests(leader)
            objectives = self.repo.list_objectives(leader)
            signals = [s for s in self.repo.list_signals()
                       if s.get("leader") in (leader, None)]
            focus_setting = self.repo.get_setting("focus_history", leader) or {}
            focus_rec = self.repo.get_focus(leader) or {}
            sig_by = {(s.get("kind"), s.get("key")): s for s in signals}
            now_dt = _parse_offset(self.clock.now_iso())

            def lead_value(quest):
                # Presence is authoritative, mirroring questLeadOf in
                # quest-lead.mjs: an explicit top-level lead -- even
                # null or empty -- means unowned and is never
                # overridden by a legacy extra.lead. The extra.lead
                # fallback applies only when the field is absent.
                if "lead" in quest:
                    return quest.get("lead") or None
                extra = quest.get("extra")
                if isinstance(extra, dict):
                    return extra.get("lead") or None
                return None

            def lead_signal(lead):
                sig = sig_by.get(("session", lead))
                if sig is None:
                    for s in signals:
                        if s.get("kind") != "session":
                            continue
                        body = s.get("body") if isinstance(s.get("body"), dict) else {}
                        if lead in (s.get("key"), body.get("session"),
                                    body.get("id"), body.get("key")):
                            sig = s
                            break
                return sig

            def lead_fresh(sig):
                observed_dt = _parse_offset(sig.get("observed_at"))
                return (now_dt is not None and observed_dt is not None
                        and 0 <= (now_dt - observed_dt).total_seconds()
                        <= _LEAD_SIGNAL_TTL_SECONDS)

            def lead_aged_out(quest):
                # A live lead signal that is no longer fresh has
                # crossed its TTL: a board cached while it read
                # running must not be revalidated as unchanged.
                lead = lead_value(quest)
                if not lead:
                    return False
                sig = lead_signal(lead)
                if sig is None:
                    return False
                body = sig.get("body") if isinstance(sig.get("body"), dict) else {}
                raw = str(body.get("state") or body.get("status")
                          or body.get("phase") or "").lower()
                if body.get("confirmed_gone") or body.get("gone_confirmed") \
                        or body.get("gone") is True or raw in _LEAD_GONE_STATES:
                    return False
                live = raw in _LEAD_LIVE_STATES or body.get("alive") is True \
                    or body.get("live") is True
                return live and not lead_fresh(sig)

            # Time-aware revalidation, mirroring serveGetBoard's
            # hasDueReview guard: the ETag stays revision-only, but
            # a conditional read is answered 304 only while no Quest
            # lead has aged out of its freshness window. Once one
            # has, the board is always sent in full (lead_state now
            # reads unknown) until a fresh signal is recorded.
            if ctx["headers"].get("if-none-match") == etag \
                    and not any(lead_aged_out(q) for q in quests):
                return 304, {}, {"ETag": etag}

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

            def quest_lead(quest):
                # NOT-1924: additive Quest owner + Sessions state.
                # Freshness-aware like work.mjs: confirmed-gone reads
                # ended at any age, but a live state reads running
                # only from a signal observed within the TTL of the
                # read clock -- a stale or unobserved (no observed_at)
                # live signal is unknown, never running.
                lead = lead_value(quest)
                if not lead:
                    return None, None
                sig = lead_signal(lead)
                if sig is None:
                    return lead, "unknown"
                body = sig.get("body") if isinstance(sig.get("body"), dict) else {}
                raw = str(body.get("state") or body.get("status")
                          or body.get("phase") or "").lower()
                if body.get("confirmed_gone") or body.get("gone_confirmed") \
                        or body.get("gone") is True or raw in _LEAD_GONE_STATES:
                    return lead, "ended"
                if not lead_fresh(sig):
                    return lead, "unknown"
                if raw in _LEAD_LIVE_STATES or body.get("alive") is True \
                        or body.get("live") is True:
                    return lead, "running"
                return lead, "unknown"

            def objective_entry(obj):
                oe = _clean_record(obj)
                if oe.get("detail") is None:
                    oe.pop("detail", None)
                oe["signal_state"] = objective_signal(obj)
                return oe

            def done_entry(obj):
                de = {"id": obj["id"], "title": obj["title"]}
                if isinstance((obj.get("extra") or {}).get("done_date"), str):
                    de["date"] = obj["extra"]["done_date"]
                return de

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
                    qe["group"] = "done" if quest.get("state") in ("done", "dropped") else "left-to-do"
                    qe["signal_state"] = signal_state("run", quest["id"])
                    ev_bodies = []
                    for obj in objectives:
                        if obj.get("quest") == quest["id"]:
                            for ev in self.repo.list_objective_events(obj["id"], "evidence"):
                                if isinstance(ev.get("body"), str):
                                    ev_bodies.append(ev["body"])
                    qe["evidence"] = ev_bodies[:20]
                    qe["lead"], qe["lead_state"] = quest_lead(quest)
                    qentries.append(qe)
                entry["quests"] = qentries
                oentries = []
                done_entries = []
                for obj in objectives:
                    if obj.get("goal_id") != goal["id"]:
                        continue
                    oentries.append(objective_entry(obj))
                    if obj.get("status") == "done":
                        done_entries.append(done_entry(obj))
                entry["objectives"] = oentries
                entry["done"] = done_entries
                board_goals.append(entry)
            # Objectives without a goal (goal_id null or literal "none",
            # or naming no goal of this leader) still belong on the
            # board, never hidden. They are exposed in a snapshot-only
            # bucket marked `unlinked: true` (id "none", title "No
            # goal"): no such goal exists in the store, and board
            # readers enumerate it like any other entry's objectives.
            # The bucket is appended only when unlinked rows exist, so
            # real goals, their counts and their quests are unaltered,
            # and every objective id appears exactly once.
            goal_ids = {goal["id"] for goal in goals}
            unlinked = [obj for obj in objectives
                        if obj.get("goal_id") not in goal_ids]
            if unlinked:
                bucket_id = "none" if "none" not in goal_ids else f"{leader}/none"
                board_goals.append({
                    "id": bucket_id,
                    "title": "No goal",
                    "unlinked": True,
                    "quests": [],
                    "objectives": [objective_entry(obj) for obj in unlinked],
                    "done": [done_entry(obj) for obj in unlinked
                             if obj.get("status") == "done"],
                })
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
                entry = {
                    "kind": sig.get("kind"), "key": sig.get("key"),
                    "state": signal_state(sig.get("kind"), sig.get("key")),
                    "observed_at": sig.get("observed_at"),
                }
                # Mirror work.mjs projectBoardSignal: client-cap
                # rows carry the whitelisted subscription-readiness
                # body fields (never state*, never other body keys
                # such as a recorded credential); session rows
                # carry memory plus the health naming fields.
                sig_body = sig.get("body") if isinstance(sig.get("body"), dict) else {}
                if sig.get("kind") == "client-cap":
                    fields = ("tool", "client", "label", "name", "plan",
                              "subscription", "plan_name", "used", "usage_used",
                              "used_units", "limit", "usage_limit", "limit_units",
                              "capped", "disabled", "connected", "disconnected",
                              "slots", "cap", "until", "capped_until", "until_at",
                              "blocked_until", "reset_at", "resets_at", "resetAt")
                elif sig.get("kind") == "session":
                    mem = sig_body.get("memory", sig_body.get(
                        "memory_bytes", sig_body.get("memory_mb")))
                    entry["memory"] = mem if isinstance(mem, str) and mem else (
                        str(mem) if isinstance(mem, (int, float)) else None)
                    fields = ("tool", "client", "label", "name")
                else:
                    fields = ()
                projected = {
                    name: sig_body[name] for name in fields
                    if isinstance(sig_body.get(name), (str, bool, int, float))
                    and sig_body.get(name) is not None
                }
                # Mirror work.mjs projectBoardSignal: the service
                # holds a client whenever body.cap is non-null,
                # including object/array/empty values the scalar
                # projection drops; carry only its presence as a
                # safe boolean, never the raw cap value.
                if sig.get("kind") == "client-cap" and sig_body.get("cap") is not None:
                    projected["cap"] = True
                if projected:
                    entry["body"] = projected
                body["signals"].append(entry)
            return 200, body, {"ETag": etag}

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
                    # NOT-1932: clarification fields ride along when
                    # the imported row carries them (legacy rows keep
                    # their exact pre-existing shape).
                    for k in ("why", "owner_yes", "stances", "pause_reason",
                              "drop_reason", "outcome"):
                        if k in row:
                            rec[k] = copy.deepcopy(row[k])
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
                        elif q.get("state") in ("done", "dropped"):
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
# The OpenAPI enum for Objective.action_class (null/absent stay valid):
# an unsupported class reaching storage fails response validation on
# every leader read, so staging rejects it into the invalid-row report.
_ACTION_CLASSES = tuple(
    v for v in OPENAPI["components"]["schemas"]["Objective"]["properties"]["action_class"]["enum"]
    if v is not None)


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
            # action_class (after legacy-alias normalization above) must
            # stay inside the OpenAPI enum; absent/null are valid
            if o.get("action_class") is not None and o.get("action_class") not in _ACTION_CLASSES:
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

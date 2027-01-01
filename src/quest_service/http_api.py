"""HTTP layer shared by `quest-service serve` and `quest-service fake`.

Routing table is generated from openapi/quest-service.openapi.json.
Cross-cutting rules (bearer auth + scopes, write session requirement,
Idempotency-Key, per-entity If-Match, error rendering, injectable PT
clock) live here. Serve mode dispatches to lifecycle, work and settle
handlers. Fake mode shares settlement rules, supports scripted responses
and exposes /__fake/* control APIs over the in-memory repository.
"""
import copy
import hashlib
import json
import re
import secrets
import socketserver
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from .clock import PTClock
from .domain import GOAL_FIELDS, OBJECTIVE_FIELDS, QUEST_FIELDS
from .errors import ApiError
from .repository import InMemoryRepository, merge_objective_fields
from .routines import RoutineHandlers
from .settle import (ServiceHandlers as SettleHandlers, normalize_owner_yes,
                     quest_close_rows, quest_readable, validate_merged_check,
                     validate_quest_stances, validate_quest_why)
from .validation import Validator
from .work import ServeHandlers

DATA_DIR = Path(__file__).parent / "data"
OPENAPI = json.loads((DATA_DIR / "quest-service.openapi.json").read_text())
VALIDATOR = Validator(OPENAPI)

OBJECTIVE_OPS = {
    "createObjective", "updateObjective", "addEvidence", "askObjective",
    "answerObjective", "reportObjective", "holdObjective", "resumeObjective",
    "handoverObjective", "acceptObjective", "claimObjective", "createAttempt",
    "acceptAttempt", "uncertainAttempt", "failAttempt", "completeAttempt",
    "reconcileAttempt", "runEnd", "recordObjective", "gradeInterruptedAttempt",
}
ATTEMPT_STATE_BY_OP = {
    "acceptAttempt": "accepted", "uncertainAttempt": "uncertain",
    "failAttempt": "failed", "completeAttempt": "complete",
}


def load_openapi():
    return OPENAPI


def seed_token(repo, secret, leader, scopes, session=None, run=None, token_id=None, label="seeded"):
    token_id = token_id or f"tok-{secrets.token_hex(4)}"
    return repo.put_token({
        "id": token_id, "leader": leader, "label": label, "scopes": list(scopes),
        "session": session, "run": run, "revoked": False, "_secret": secret,
        "created_at": None,
    })


def public_token(record):
    return {k: v for k, v in copy.deepcopy(record or {}).items() if not k.startswith("_")}


# ---------- routing ----------

class Route:
    def __init__(self, template, method, operation):
        self.template = template
        self.method = method.upper()
        self.op = operation
        self.opid = operation["operationId"]
        # entity ids themselves contain slashes (mara/O1, mara/O1/A1), so
        # path params match greedily; build_routes orders longest-first.
        pat = re.sub(r"\{(\w+)\}", r"(?P<\1>.+)", template)
        self.regex = re.compile("^" + pat + "$")

    def match(self, method, path):
        if method.upper() != self.method:
            return None
        m = self.regex.match(path)
        return m.groupdict() if m else None


def build_routes(doc=None):
    doc = doc or OPENAPI
    routes = []
    for template, methods in doc["paths"].items():
        for method, operation in methods.items():
            routes.append(Route(template, method, operation))
    # longest templates first so /objectives/{id}/context wins over /objectives/{id}
    routes.sort(key=lambda r: (-len(r.template), r.template, r.method))
    return routes


ROUTES = build_routes()


def _expand_scope(scope, params, token):
    leader = params.get("l") or token.get("leader")
    run = params.get("run") or token.get("run")
    return scope.replace("<leader>", leader or "").replace("<run>", run or "")


def _scope_satisfied(needed, token, params):
    scopes = token.get("scopes") or []
    if "admin" in scopes:
        return True
    for template in needed:
        expanded = _expand_scope(template, params, token)
        if expanded in scopes:
            return True
        # a <leader> read/write scope on a token bound to that leader also
        # covers leader-less reads such as /claims and /events
        if "<leader>" in template and token.get("leader"):
            if template.replace("<leader>", token["leader"]) in scopes:
                return True
    return False


def _parse_if_match(value):
    if value is None:
        return None
    v = value.strip()
    v = re.sub(r"^(W/)?\"?|\"?$", "", v)
    try:
        return int(v)
    except ValueError:
        return -1


# ---------- fake handlers ----------

def _next_numbered(ids, prefix):
    n = 1
    nums = set()
    for raw in ids:
        m = re.match(r"^" + re.escape(prefix) + r"(\d+)$", raw or "")
        if m:
            nums.add(int(m.group(1)))
    while n in nums:
        n += 1
    return n


def _objective_or_404(repo, oid):
    obj = repo.get_objective(oid)
    if obj is None:
        raise ApiError(404, "not_found", f"objective {oid} not found", "id")
    return obj


def _clean_record(record):
    return {k: v for k, v in copy.deepcopy(record).items() if not k.startswith("_")}


def _event(repo, clock, etype, leader, entity_id, body=None):
    return repo.append_event({
        "type": etype, "leader": leader, "entity_id": entity_id,
        "at": clock.now_iso(), "body": body or {},
    })


class FakeHandlers:
    def __init__(self, repo, clock):
        self.repo = repo
        self.clock = clock
        # NOT-1602: settle/record/grading/quest-close rules are shared
        # with serve mode; the fake delegates for those operations.
        self.settle = SettleHandlers(repo, clock)
        # NOT-1629: scheduled routines share one handler in both modes.
        self.routine_handlers = RoutineHandlers(repo, clock)

    # reads
    def listGoals(self, ctx):
        items = [_clean_record(g) for g in self.repo.list_goals(ctx["params"].get("l"))]
        return 200, {"leader": ctx["params"]["l"], "items": items, "revision": self.repo.revision}, {}

    def listQuests(self, ctx):
        items = [_clean_record(q) for q in self.repo.list_quests(ctx["params"].get("l"))]
        return 200, {"leader": ctx["params"]["l"], "items": items, "revision": self.repo.revision}, {}

    def listObjectives(self, ctx):
        items = self.repo.list_objectives(ctx["params"].get("l"))
        status = ctx["query"].get("status", [None])[0]
        quest = ctx["query"].get("quest", [None])[0]
        if status:
            items = [o for o in items if o.get("status") == status]
        if quest:
            items = [o for o in items if o.get("quest") == quest]
        return 200, {"leader": ctx["params"]["l"], "items": [_clean_record(o) for o in items],
                     "revision": self.repo.revision}, {}

    def getObjective(self, ctx):
        return 200, _clean_record(_objective_or_404(self.repo, ctx["params"]["id"])), {}

    def getObjectiveContext(self, ctx):
        obj = _objective_or_404(self.repo, ctx["params"]["id"])
        goal = self.repo.get_goal(obj.get("goal_id") or "") or None
        quest = self.repo.get_quest(obj.get("quest") or "") or None
        deps = [self.repo.get_objective(d) for d in (obj.get("depends_on") or [])]
        body = {
            "objective": _clean_record(obj),
            "goal": _clean_record(goal) if goal else None,
            "quest": _clean_record(quest) if quest else None,
            "evidence": [_clean_record(e) for e in self.repo.list_objective_events(obj["id"], "evidence")],
            "answers": [_clean_record(e) for e in self.repo.list_objective_events(obj["id"], "answer")],
            "attempts": [_clean_record(a) for a in self.repo.list_attempts(obj["id"])],
            "claims": [_clean_record(c) for c in self.repo.list_claims() if c.get("objective_id") == obj["id"]],
            "depends_on": [_clean_record(d) for d in deps if d],
        }
        return 200, body, {}

    def getWork(self, ctx):
        leader = ctx["params"]["l"]
        override = self.repo.get_setting("work", leader)
        if override:
            body = _clean_record(override)
            body.setdefault("quest_close", quest_close_rows(self.repo, leader, self.clock.today_iso()))
            return 200, body, {}
        objs = [o for o in self.repo.list_objectives(leader) if o.get("status") not in ("done", "canceled")]
        body = {
            "leader": leader, "revision": self.repo.revision,
            "objectives": [_clean_record(o) for o in objs],
            "claims": [_clean_record(c) for c in self.repo.list_claims(leader)],
            "attempts": [_clean_record(a) for a in self.repo.list_attempts() if a.get("leader") == leader],
            "quest_close": quest_close_rows(self.repo, leader, self.clock.today_iso()),
        }
        return 200, body, {}

    def getAsks(self, ctx):
        leader = ctx["params"]["l"]
        asks = []
        for o in self.repo.list_objectives(leader):
            if o.get("ask") and o.get("status") not in ("done", "canceled"):
                asks.append({"objective_id": o["id"], "ask": o["ask"],
                             "asked_at": o.get("asked_at"), "check_by": o.get("check_by"),
                             "objective": _clean_record(o)})
        return 200, {"leader": leader, "revision": self.repo.revision, "asks": asks}, {}

    def getBoard(self, ctx):
        leader = ctx["params"]["l"]
        etag = f'"{self.repo.revision}"'
        if ctx["headers"].get("if-none-match") == etag:
            return 304, {}, {"ETag": etag}
        override = self.repo.get_setting("board", leader)
        if override:
            body = _clean_record(override)
            body.setdefault("revision", self.repo.revision)
            return 200, body, {"ETag": etag}
        goals = []
        for g in self.repo.list_goals(leader):
            entry = _clean_record(g)
            entry["quests"] = [_clean_record(q) for q in self.repo.list_quests(leader)
                               if q.get("goal_id") == g["id"]]
            entry["objectives"] = [_clean_record(o) for o in self.repo.list_objectives(leader)
                                   if o.get("goal_id") == g["id"]]
            goals.append(entry)
        body = {
            "schema": "quest-board-snapshot/1",
            "generated_at": self.clock.now_iso(),
            "leader": leader, "revision": self.repo.revision,
            "goals": goals,
        }
        return 200, body, {"ETag": etag}

    def listClaims(self, ctx):
        leader = None if "admin" in (ctx["token"].get("scopes") or []) else ctx["token"].get("leader")
        key = ctx["query"].get("key", [None])[0]
        items = [_clean_record(c) for c in self.repo.list_claims(leader, key)]
        return 200, {"items": items, "revision": self.repo.revision}, {}

    def getRunResult(self, ctx):
        rec = self.repo.get_result(ctx["params"]["run"])
        if rec is None:
            raise ApiError(404, "result_missing", f"no stored result for run {ctx['params']['run']}", "run")
        return 200, _clean_record(rec), {}

    def listEvents(self, ctx):
        try:
            after = int(ctx["query"].get("after", ["0"])[0])
        except ValueError:
            raise ApiError(422, "validation_failed", "after must be an integer", "after")
        leader = None if "admin" in (ctx["token"].get("scopes") or []) else ctx["token"].get("leader")
        events = self.repo.list_events(after)
        if leader:
            events = [e for e in events if e.get("leader") in (leader, None)]
        return 200, {"items": [_clean_record(e) for e in events], "revision": self.repo.revision}, {}

    # objective writes
    def createObjective(self, ctx):
        leader, body, token = ctx["params"]["l"], ctx["body"] or {}, ctx["token"]
        # NOT-1928: retired in fake mode exactly as in serve mode.
        if body.get("form") == "request":
            raise ApiError(422, "unsupported_form",
                           "form=request is unsupported and retired: nothing was stored; "
                           "deliver cross-leader messages through the host wake/inbox instead", "form")
        existing = [o["id"] for o in self.repo.list_objectives(leader)]
        oid = f"{leader}/O{_next_numbered(existing, leader + '/O')}"
        record = {
            "id": oid, "leader": leader, "title": body.get("title", ""),
            "label": None, "owner": f"leader:{leader}",
            "session": token.get("session"), "raised_in": token.get("session"),
            "status": "active", "waiting_on": "none", "check_by": None,
            "goal_id": None, "quest": "misc", "no_goal_reason": None, "parent": None,
            "depends_on": [], "keys": [], "skip": False, "action_class": None,
            "done_tier": None, "done_check": None, "client": None, "wake": False,
            "handed_over": False, "reported": False, "ask": None, "asked_at": None,
            "proposal_ids": [], "recommendations": None, "dealer_issue": None,
            "routine_id": None, "routine_firing_id": None,
            "form": body.get("form"), "version": 1, "extra": {},
        }
        record = merge_objective_fields(record, body)
        # service stamps identity fields from the token, never the body
        record["session"] = token.get("session")
        record["raised_in"] = token.get("session")
        saved = self.repo.upsert_objective(record)
        _event(self.repo, self.clock, "objective.created", leader, oid, {"form": body.get("form")})
        return 201, _clean_record(saved), {}

    def _update_objective(self, ctx, mutate=None, validate_merged=False):
        obj = _objective_or_404(self.repo, ctx["params"]["id"])
        patch = dict(ctx["body"] or {})
        if mutate:
            mutate(obj, patch)
        merged = merge_objective_fields(obj, patch)
        merged["session"] = obj.get("session")
        merged["raised_in"] = obj.get("raised_in")
        if validate_merged:
            # NOT-1927: the merged-tier named-link problem warns
            # (named `merged_check_unresolvable`) instead of refusing.
            merged_warning = validate_merged_check(merged)
        else:
            merged_warning = None
        saved = self.repo.upsert_objective(merged)
        if merged_warning:
            out = _clean_record(saved)
            out["warnings"] = [f"{merged_warning['code']}: "
                               f"{merged_warning['message']}"]
            return out
        return saved

    def updateObjective(self, ctx):
        saved = self._update_objective(ctx, validate_merged=True)
        _event(self.repo, self.clock, "objective.updated", ctx["params"]["l"], saved["id"])
        return 200, _clean_record(saved), {}

    def _append_objective_event(self, ctx, kind):
        obj = _objective_or_404(self.repo, ctx["params"]["id"])
        body = ctx["body"] or {}
        existing = self.repo.list_objective_events(obj["id"])
        ev = {
            "id": f"{obj['id']}/E{len(existing) + 1}", "objective_id": obj["id"],
            "leader": obj.get("leader"), "kind": kind,
            "body": body.get("body", ""), "at": body.get("at") or self.clock.now_iso(),
        }
        _event(self.repo, self.clock, f"objective.{kind}", obj.get("leader"), obj["id"], {"body": ev["body"]})
        ev["seq"] = self.repo.revision
        ev["revision"] = self.repo.revision
        self.repo.put_objective_event(ev)
        return 200, _clean_record(ev), {}

    def addEvidence(self, ctx):
        kind = (ctx["body"] or {}).get("kind", "evidence")
        return self._append_objective_event(ctx, kind)

    def answerObjective(self, ctx):
        status, body, headers = self._append_objective_event(ctx, "answer")
        obj = self.repo.get_objective(ctx["params"]["id"])
        if obj and obj.get("ask") is not None:
            merged = merge_objective_fields(obj, {"ask": None})
            self.repo.upsert_objective(merged)
        return status, body, headers

    def askObjective(self, ctx):
        def mut(obj, patch):
            patch["ask"] = patch.get("ask")
            patch["asked_at"] = self.clock.now_iso()
        saved = self._update_objective(ctx, mut)
        _event(self.repo, self.clock, "objective.asked", ctx["params"]["l"], saved["id"])
        return 200, _clean_record(saved), {}

    def reportObjective(self, ctx):
        def mut(obj, patch):
            patch["reported"] = patch.get("reported", True)
        saved = self._update_objective(ctx, mut)
        return 200, _clean_record(saved), {}

    def holdObjective(self, ctx):
        saved = self._update_objective(ctx, lambda o, p: p.update({"status": "hold"}))
        return 200, _clean_record(saved), {}

    def resumeObjective(self, ctx):
        saved = self._update_objective(ctx, lambda o, p: p.update({"status": "active"}))
        return 200, _clean_record(saved), {}

    def handoverObjective(self, ctx):
        def mut(obj, patch):
            to = patch.pop("to", None)
            patch["handed_over"] = True
            if to and re.match(r"^leader:.+$", to):
                patch["owner"] = to
            elif to:
                patch["handed_to"] = to
        saved = self._update_objective(ctx, mut)
        return 200, _clean_record(saved), {}

    def acceptObjective(self, ctx):
        saved = self._update_objective(ctx, lambda o, p: p.update({"accepted_at": self.clock.now_iso()}))
        return 200, _clean_record(saved), {}

    def claimObjective(self, ctx):
        obj = _objective_or_404(self.repo, ctx["params"]["id"])
        body = ctx["body"] or {}
        key = body.get("key") or (obj.get("keys") or [None])[0] or f"{obj['id']}-claim"
        existing = self.repo.get_claim(key)
        if existing and existing.get("objective_id") != obj["id"]:
            raise ApiError(409, "key_conflict", f"key {key} is claimed by another objective", "key")
        attempt = self._create_attempt_record(obj, "manual", body.get("run"))
        claim = self.repo.upsert_claim({
            "key": key, "leader": obj.get("leader"), "objective_id": obj["id"],
            "attempt_id": attempt["id"], "run": body.get("run"),
            "created_at": self.clock.now_iso(), "version": 1,
        })
        body_out = {"attempt_id": attempt["id"], "objective_id": obj["id"],
                    "key": key, "attempt": _clean_record(attempt)}
        return 200, body_out, {}

    def _create_attempt_record(self, obj, kind, run):
        existing = [a["id"] for a in self.repo.list_attempts(obj["id"])]
        aid = f"{obj['id']}/A{_next_numbered(existing, obj['id'] + '/A')}"
        return self.repo.upsert_attempt({
            "id": aid, "objective_id": obj["id"], "leader": obj.get("leader"),
            "kind": kind or "manual", "state": "pending", "run": run,
            "version": 1, "created_at": self.clock.now_iso(), "updated_at": self.clock.now_iso(),
            "extra": {},
        })

    def createAttempt(self, ctx):
        obj = _objective_or_404(self.repo, ctx["params"]["id"])
        body = ctx["body"] or {}
        attempt = self._create_attempt_record(obj, body.get("kind", "manual"), body.get("run"))
        return 201, _clean_record(attempt), {}

    def _attempt_transition(self, ctx, state):
        attempt = self.repo.get_attempt(ctx["params"]["aid"])
        if attempt is None:
            raise ApiError(404, "not_found", f"attempt {ctx['params']['aid']} not found", "aid")
        body = ctx["body"] or {}
        rec = copy.deepcopy(attempt)
        rec["state"] = body.get("state") or state or rec["state"]
        if body.get("run"):
            rec["run"] = body["run"]
        rec["updated_at"] = self.clock.now_iso()
        saved = self.repo.upsert_attempt(rec)
        return 200, _clean_record(saved), {}

    def acceptAttempt(self, ctx): return self._attempt_transition(ctx, "accepted")
    def uncertainAttempt(self, ctx): return self._attempt_transition(ctx, "uncertain")
    def failAttempt(self, ctx): return self._attempt_transition(ctx, "failed")
    def completeAttempt(self, ctx): return self._attempt_transition(ctx, "complete")
    def reconcileAttempt(self, ctx): return self._attempt_transition(ctx, None)

    def runEnd(self, ctx):
        return self.settle.runEnd(ctx)

    def recordObjective(self, ctx):
        return self.settle.recordObjective(ctx)

    def gradeInterruptedAttempt(self, ctx):
        return self.settle.gradeInterruptedAttempt(ctx)

    # results
    def submitResult(self, ctx):
        return self.settle.submitResult(ctx)

    # goals / quests / focus
    def createQuest(self, ctx):
        leader, body = ctx["params"]["l"], ctx["body"] or {}
        goal = self.repo.get_goal(body.get("goal_id") or "")
        if goal is None:
            raise ApiError(422, "invalid_quest", "goal_id does not name an existing goal", "goal_id")
        existing = [q["id"] for q in self.repo.list_quests(leader) if q.get("goal_id") == goal["id"]]
        qid = f"{goal['id']}/Q{_next_numbered(existing, goal['id'] + '/Q')}"
        rec = {"id": qid, "leader": leader, "goal_id": goal["id"], "title": body.get("title", ""),
               "summary": body.get("summary"), "state": "active",
               "done_when": body.get("done_when"), "by": body.get("by"), "done": None,
               "version": 1, "extra": {}}
        # NOT-1932: clarification fields stamped only when supplied
        # (mirrors handlers.mjs, both modes).
        if "why" in body:
            rec["why"] = validate_quest_why(body["why"])
        if "owner_yes" in body:
            rec["owner_yes"] = normalize_owner_yes(body["owner_yes"], body, self.clock)
        if "stances" in body:
            rec["stances"] = validate_quest_stances(body["stances"])
        saved = self.repo.upsert_quest(rec)
        return 201, _clean_record(saved), {}

    def updateQuest(self, ctx):
        quest = self.repo.get_quest(ctx["params"]["id"])
        if quest is None:
            raise ApiError(404, "not_found", "quest not found", "id")
        # NOT-1932 (fake mode, mirrors handlers.mjs): the
        # clarification fields normalize the same way as serve;
        # pause needs its reason and resume clears it. The
        # owner-word reopen gate is a serve rule.
        body = dict(ctx["body"] or {})
        if "why" in body:
            body["why"] = validate_quest_why(body["why"])
        if "owner_yes" in body:
            body["owner_yes"] = normalize_owner_yes(body["owner_yes"], body, self.clock)
        if "stances" in body:
            body["stances"] = validate_quest_stances(body["stances"])
        body.pop("owner_quote", None)  # reopening words, not quest fields
        body.pop("source", None)
        if body.get("state") == "paused":
            reason = body.get("pause_reason", quest.get("pause_reason"))
            if not quest_readable(reason):
                raise ApiError(422, "validation_failed",
                               "a paused quest needs a reason", "pause_reason")
            body["pause_reason"] = reason
        if body.get("state") == "active" and (quest.get("state") or "active") == "paused":
            body["pause_reason"] = None
        rec = copy.deepcopy(quest)
        extra = dict(rec.get("extra") or {})
        for k, v in body.items():
            if k in QUEST_FIELDS and k not in ("id", "leader", "version", "revision"):
                rec[k] = v
            elif k not in ("id", "leader", "version", "revision"):
                extra[k] = v
        rec["extra"] = extra
        return 200, _clean_record(self.repo.upsert_quest(rec)), {}

    def closeQuest(self, ctx):
        return self.settle.closeQuest(ctx)

    def createGoal(self, ctx):
        leader, body = ctx["params"]["l"], ctx["body"] or {}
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
        return 201, _clean_record(self.repo.upsert_goal(rec)), {}

    def changeGoal(self, ctx):
        goal = self.repo.get_goal(ctx["params"]["id"])
        if goal is None:
            raise ApiError(404, "not_found", "goal not found", "id")
        rec = copy.deepcopy(goal)
        extra = dict(rec.get("extra") or {})
        for k, v in (ctx["body"] or {}).items():
            if k in GOAL_FIELDS and k not in ("id", "leader", "version", "revision"):
                rec[k] = v
            elif k not in ("id", "leader", "version", "revision"):
                extra[k] = v
        rec["extra"] = extra
        return 200, _clean_record(self.repo.upsert_goal(rec)), {}

    def setFocus(self, ctx):
        saved = self.repo.set_focus(ctx["params"]["l"], (ctx["body"] or {}).get("focus") or [])
        return 200, _clean_record(saved), {}

    # box facts
    def putSignal(self, ctx):
        body = ctx["body"] or {}
        rec = {
            "kind": ctx["params"]["kind"], "key": ctx["params"]["key"],
            "leader": body.get("leader", ctx["token"].get("leader")),
            "body": body.get("body") or {},
            "observed_at": body.get("observed_at") or self.clock.now_iso(),
            "version": 1, "extra": {},
        }
        return 200, _clean_record(self.repo.put_signal(rec)), {}

    def putAutoStart(self, ctx):
        body = ctx["body"] or {}
        rec = {"leader": body.get("leader"), "enabled": bool(body.get("enabled")), "version": 1}
        return 200, _clean_record(self.repo.put_setting("auto_start", body.get("leader"), rec)), {}

    # admin
    def createToken(self, ctx):
        body = ctx["body"] or {}
        existing = [t["id"] for t in self.repo.list_tokens()]
        tid = f"tok-{_next_numbered(existing, 'tok-')}"
        secret = "qs_" + secrets.token_hex(16)
        rec = {
            "id": tid, "leader": body.get("leader"), "label": body.get("label", ""),
            "scopes": body.get("scopes") or [], "session": body.get("session"),
            "run": body.get("run"), "revoked": False, "_secret": secret,
            "created_at": self.clock.now_iso(), "version": 1,
        }
        saved = self.repo.put_token(rec)
        return 201, {"token": public_token(saved), "secret": secret}, {}

    def deleteToken(self, ctx):
        tok = self.repo.get_token(ctx["params"]["id"])
        if tok is None:
            raise ApiError(404, "not_found", "token not found", "id")
        rec = copy.deepcopy(tok)
        rec["revoked"] = True
        self.repo.put_token(rec)
        return 200, {"id": tok["id"], "revoked": True}, {}

    def createImport(self, ctx):
        body = ctx["body"] or {}
        existing = [i["id"] for i in self.repo.list_imports()]
        iid = f"imp-{_next_numbered(existing, 'imp-')}"
        rec = {"id": iid, "leader": body.get("leader"), "state": "draft",
               "payload": body.get("payload") or {}, "counts": {}, "version": 1, "extra": {}}
        return 201, _clean_record(self.repo.upsert_import(rec)), {}

    def updateImport(self, ctx):
        imp = self.repo.get_import(ctx["params"]["id"])
        if imp is None:
            raise ApiError(404, "not_found", "import not found", "id")
        rec = copy.deepcopy(imp)
        for k in ("payload", "counts", "state"):
            if k in (ctx["body"] or {}):
                rec[k] = ctx["body"][k]
        return 200, _clean_record(self.repo.upsert_import(rec)), {}

    def getImport(self, ctx):
        imp = self.repo.get_import(ctx["params"]["id"])
        if imp is None:
            raise ApiError(404, "not_found", "import not found", "id")
        return 200, _clean_record(imp), {}

    def _import_transition(self, ctx, state):
        imp = self.repo.get_import(ctx["params"]["id"])
        if imp is None:
            raise ApiError(404, "not_found", "import not found", "id")
        rec = copy.deepcopy(imp)
        rec["state"] = state
        return 200, _clean_record(self.repo.upsert_import(rec)), {}

    def activateImport(self, ctx): return self._import_transition(ctx, "active")
    def abortImport(self, ctx): return self._import_transition(ctx, "aborted")

    # scheduled routines (NOT-1629): shared with serve mode
    def createRoutine(self, ctx): return self.routine_handlers.createRoutine(ctx)
    def listRoutines(self, ctx): return self.routine_handlers.listRoutines(ctx)
    def pauseRoutine(self, ctx): return self.routine_handlers.pauseRoutine(ctx)
    def resumeRoutine(self, ctx): return self.routine_handlers.resumeRoutine(ctx)
    def fireRoutine(self, ctx): return self.routine_handlers.fireRoutine(ctx)
    def tickRoutines(self, ctx): return self.routine_handlers.tickRoutines(ctx)


# ---------- state loading ----------

def load_state(repo, state, clock=None):
    """Validate (against FakeStateRequest) and load a fake state document."""
    schema = OPENAPI["components"]["schemas"]["FakeStateRequest"]
    errors = VALIDATOR.validate(state, schema)
    if errors:
        e = errors[0]
        raise ApiError(400, "validation_failed", f"invalid state at {e.path}: {e.message}", e.path)
    repo.clear()
    for tok in state.get("tokens") or []:
        if "id" not in tok or "secret" not in tok:
            raise ApiError(400, "validation_failed", "invalid state at /tokens: token needs id and secret", "/tokens")
        rec = copy.deepcopy(tok)
        rec["_secret"] = rec.pop("secret")
        repo.put_token(rec)
    for g in state.get("goals") or []:
        repo.upsert_goal(copy.deepcopy(g))
    for q in state.get("quests") or []:
        repo.upsert_quest(copy.deepcopy(q))
    for (leader, focus) in (state.get("focus") or {}).items():
        repo.set_focus(leader, focus)
    for o in state.get("objectives") or []:
        repo.upsert_objective(copy.deepcopy(o))
    for a in state.get("attempts") or []:
        repo.upsert_attempt(copy.deepcopy(a))
    for c in state.get("claims") or []:
        repo.upsert_claim(copy.deepcopy(c))
    for ev in state.get("evidence") or []:
        repo.put_objective_event(copy.deepcopy(ev))
    for s in state.get("signals") or []:
        repo.put_signal(copy.deepcopy(s))
    for r in state.get("results") or []:
        repo.put_result(copy.deepcopy(r))
    for imp in state.get("imports") or []:
        repo.upsert_import(copy.deepcopy(imp))
    for r in state.get("routines") or []:
        repo.upsert_routine(copy.deepcopy(r))
    for f in state.get("routine_firings") or []:
        repo.put_routine_firing(copy.deepcopy(f))
    for e in state.get("events") or []:
        repo.append_event(copy.deepcopy(e))
    for leader, rec in (state.get("auto_start") or {}).items():
        rec = copy.deepcopy(rec)
        rec.setdefault("leader", leader)
        repo.put_setting("auto_start", leader, rec)
    board = state.get("board")
    if board:
        repo.put_setting("board", board.get("leader") or "", copy.deepcopy(board))
    for leader, b in (state.get("boards") or {}).items():
        b = copy.deepcopy(b)
        b.setdefault("leader", leader)
        repo.put_setting("board", leader, b)
    work = state.get("work")
    if work:
        repo.put_setting("work", work.get("leader") or "", copy.deepcopy(work))
    return repo


def load_fixtures_dir(repo, path):
    p = Path(path)
    if p.is_file():
        return load_state(repo, json.loads(p.read_text()))
    state_file = p / "state.json"
    if state_file.exists():
        return load_state(repo, json.loads(state_file.read_text()))
    for jf in sorted(p.glob("*.json")):
        load_state(repo, json.loads(jf.read_text()))
    return repo


# ---------- server ----------

def _resolve_entity_version(repo, route, params):
    opid = route.opid
    # attempt transitions act on the attempt entity, not the objective
    if opid in ATTEMPT_STATE_BY_OP or opid == "reconcileAttempt":
        att = repo.get_attempt(params.get("aid", ""))
        return att.get("version") if att else None
    if opid in OBJECTIVE_OPS and "{id}" in route.template:
        obj = repo.get_objective(params.get("id", ""))
        return obj.get("version") if obj else None
    if opid in ("updateQuest", "closeQuest"):
        q = repo.get_quest(params.get("id", ""))
        return q.get("version") if q else None
    if opid in ("changeGoal",):
        g = repo.get_goal(params.get("id", ""))
        return g.get("version") if g else None
    if opid in ("updateImport", "activateImport", "abortImport"):
        imp = repo.get_import(params.get("id", ""))
        return imp.get("version") if imp else None
    if opid in ("pauseRoutine", "resumeRoutine"):
        leader = params.get("l", "")
        rid = params.get("id", "")
        if leader and rid.startswith(leader + "/"):
            rid = rid[len(leader) + 1:]
        rec = repo.get_routine(leader, rid)
        return rec.get("version") if rec else None
    return None


IF_MATCH_REQUIRED_OPS = OBJECTIVE_OPS | {
    "acceptAttempt", "uncertainAttempt", "failAttempt", "completeAttempt",
    "reconcileAttempt", "updateQuest", "closeQuest", "changeGoal",
    "updateImport", "activateImport", "abortImport",
    "pauseRoutine", "resumeRoutine",
}


class QuestServer(ThreadingHTTPServer):
    daemon_threads = True
    # socketserver's default listen backlog (5) resets burst clients
    # (e.g. 20 concurrent attempt creates) before the accept loop drains
    # the queue; those clients never receive a response.
    request_queue_size = 128

    def server_bind(self):
        # Skip http.server.HTTPServer.server_bind's socket.getfqdn()
        # call: a reverse-DNS lookup that can stall startup for tens
        # of seconds on hosts with slow resolvers. server_name is
        # informational only; the bound host address is honest.
        socketserver.TCPServer.server_bind(self)
        host, port = self.server_address[:2]
        self.server_name = host
        self.server_port = port

    def __init__(self, address, repo, mode, clock):
        self.repo = repo
        self.mode = mode
        self.clock = clock
        self.handlers = FakeHandlers(repo, clock)
        self.serve_handlers = ServeHandlers(repo, clock)
        from .service import ServiceHandlers
        self.service_handlers = ServiceHandlers(repo, clock)
        self.fake_requests = []
        self.fake_scripts = []
        super().__init__(address, QuestHandler)

    def serve_handler(self, opid):
        # Settle owns run-end, including the signal consumed by the work view.
        if opid in {"runEnd", "recordObjective", "submitResult", "getRunResult", "closeQuest",
                    "gradeInterruptedAttempt"}:
            return getattr(self.handlers.settle, opid)
        # NOT-1629: scheduled routines share one handler in both modes.
        if opid in {"createRoutine", "listRoutines", "pauseRoutine",
                    "resumeRoutine", "fireRoutine", "tickRoutines"}:
            return getattr(self.handlers.routine_handlers, opid)
        if opid in ServeHandlers.__dict__:
            return getattr(self.serve_handlers, opid)
        # Lifecycle updates enforce field and merged-tier checks. Only these
        # inherited reads may fall through to the shared fake implementation.
        if opid in type(self.service_handlers).__dict__ or opid in {
            "listGoals", "listQuests", "listObjectives", "getObjective", "listEvents"
        }:
            return getattr(self.service_handlers, opid)
        return None


class QuestHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        pass

    # -- plumbing
    def _send(self, status, body, headers=None):
        raw = b"" if body is None else json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if raw:
            self.wfile.write(raw)

    def _read_body(self):
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b""
        if not raw:
            return {}
        try:
            parsed = json.loads(raw.decode())
        except (ValueError, UnicodeDecodeError):
            raise ApiError(422, "validation_failed", "request body is not valid JSON", "/")
        return parsed if isinstance(parsed, dict) else {"_value": parsed}

    do_GET = lambda self: self._dispatch()  # noqa: E731
    do_POST = lambda self: self._dispatch()  # noqa: E731
    do_PUT = lambda self: self._dispatch()  # noqa: E731
    do_DELETE = lambda self: self._dispatch()  # noqa: E731
    do_PATCH = lambda self: self._dispatch()  # noqa: E731

    def _record(self, method, path, query, headers, body, status, opid):
        if self.server.mode != "fake":
            return
        token_hdr = headers.get("authorization", "")
        self.server.fake_requests.append({
            "method": method, "path": path,
            "query": {k: v[0] for k, v in query.items()},
            "headers": {
                "authorization": "Bearer <redacted>" if token_hdr else None,
                "idempotency-key": headers.get("idempotency-key"),
                "if-match": headers.get("if-match"),
            },
            "body": body, "status": status, "operation_id": opid,
        })

    def _dispatch(self):
        parsed = urlparse(self.path)
        path, query = parsed.path, parse_qs(parsed.query)
        headers = {k.lower(): v for k, v in self.headers.items()}
        body = {}
        status = 500
        opid = None
        try:
            if path.startswith("/__fake/"):
                status, body = self._fake_control(path, headers)
                self._send(status, body)
                return
            if self.command not in ("GET", "DELETE") or self.headers.get("Content-Length"):
                body = self._read_body()
            route, params = None, {}
            for candidate in ROUTES:
                matched = candidate.match(self.command, path)
                if matched is not None:
                    route, params = candidate, matched
                    break
            if route is None:
                raise ApiError(404, "not_found", f"no route {self.command} {path}", "path")
            opid = route.opid
            status, body, out_headers = self._serve_route(route, params, query, headers, body)
            self._record(self.command, path, query, headers, body if self.command == "GET" else self._last_body, status, opid)
            self._send(status, body if status != 304 else None, out_headers)
        except ApiError as exc:
            self._record(self.command, path, query, headers, body, exc.status, opid)
            self._send(exc.status, exc.body())
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as exc:  # keep the server alive; surface as 503
            try:
                self._send(503, {"code": "store_unavailable", "message": str(exc), "field": None})
            except Exception:
                pass

    _last_body = {}

    def _serve_route(self, route, params, query, headers, body):
        self._last_body = body
        repo, clock = self.server.repo, self.server.clock
        self._send_headers = headers
        # auth
        auth = headers.get("authorization", "")
        secret = auth[7:].strip() if auth.lower().startswith("bearer ") else None
        token = repo.get_token_by_secret(secret) if secret else None
        if token is None:
            raise ApiError(401, "unauthorized", "missing or revoked token", "Authorization")
        # scopes
        needed = route.op.get("x-scopes", [])
        if not _scope_satisfied(needed, token, params):
            raise ApiError(403, "forbidden", f"token lacks required scope {needed}", "Authorization")
        leader = params.get("l")
        if leader and token.get("leader") and token["leader"] != leader and "admin" not in (token.get("scopes") or []):
            raise ApiError(403, "forbidden", "token is bound to a different leader", "leader")
        run = params.get("run")
        if route.opid == "submitResult" and token.get("run") and "signals" not in (token.get("scopes") or []) \
                and "admin" not in (token.get("scopes") or []) and token["run"] != run:
            raise ApiError(403, "forbidden", "token is bound to a different run", "run")
        # NOT-1928: form=request is retired as a creation path. Refuse
        # explicitly before idempotency replay (a replayed submission
        # never returns a stored success) and store nothing. Existing
        # form=request rows stay readable; nothing is migrated.
        if route.opid == "createObjective":
            scopes = token.get("scopes") or []
            form = (body or {}).get("form")
            if form == "request":
                raise ApiError(422, "unsupported_form",
                               "form=request is unsupported and retired: nothing was stored; "
                               "deliver cross-leader messages through the host wake/inbox instead", "form")
            if "admin" not in scopes and f"write:{leader}" not in scopes:
                if f"request:{leader}" in scopes:
                    raise ApiError(403, "forbidden", "request tokens may not create objectives", "form")
                if f"routine:{leader}" in scopes and form != "routine":
                    raise ApiError(403, "forbidden", "routine tokens may only create form=routine", "form")
        # session required for write tokens on objective transitions
        if route.opid in OBJECTIVE_OPS:
            scopes = token.get("scopes") or []
            via_write = f"write:{leader}" in scopes
            via_other_scope = route.opid == "runEnd" and (
                "signals" in scopes or f"result:{run}" in scopes)
            if via_write and not token.get("session") and not via_other_scope \
                    and "admin" not in scopes:
                raise ApiError(422, "session_required",
                               "a write token bound to no session cannot drive objective transitions", "session")
            for bad in ("session", "raised_in"):
                if isinstance(body, dict) and bad in body and route.opid != "createToken":
                    if route.opid in OBJECTIVE_OPS:
                        raise ApiError(422, "immutable_field",
                                       f"{bad} is stamped by the service from the caller's token", bad)
        ctx = {"params": params, "query": query, "body": body, "token": token, "headers": headers}
        handler = (self.server.serve_handler(route.opid) if self.server.mode == "serve"
                   else getattr(self.server.handlers, route.opid, None))
        if handler is None:
            raise ApiError(501, "not_implemented",
                           f"{route.opid} is not implemented yet", None)
        # Idempotency
        is_write = self.command not in ("GET",)
        idem_key = headers.get("idempotency-key")
        canonical = json.dumps(body or {}, sort_keys=True)
        body_hash = hashlib.sha256(canonical.encode()).hexdigest()
        idem_scope = None
        if is_write:
            if not idem_key:
                raise ApiError(422, "idempotency_required", "every write needs an Idempotency-Key", "Idempotency-Key")
            idem_scope = f"{token.get('id')}|{self.command}|{self.path.split('?')[0]}|{idem_key}"
            existing = repo.get_idempotency(idem_scope)
            if existing:
                if existing.get("hash") == body_hash:
                    if route.opid == "gradeInterruptedAttempt":
                        # Freshness before any cached replay
                        # (NOT-1678): the handler refuses a
                        # superseded attempt 409
                        # not_latest_attempt even when a grade is
                        # stored, so a same-key repeat of the
                        # original request must not be rescued by
                        # the HTTP cache. A still-latest replay is
                        # the durable grade marked replayed, never
                        # the first response verbatim
                        # (replayed=False).
                        obj = repo.get_objective(params.get("id") or "")
                        att = repo.get_attempt(params.get("aid") or "")
                        # NOT-1930: mirror the handler's ordering
                        # before any cached replay. On a closed
                        # objective the closed guard precedes the
                        # latest-attempt check, so a superseded
                        # attempt is the closed 422 (field status)
                        # — the cache must not rescue it with the
                        # stored 200 grade (a new key reaches the
                        # same handler refusal). A still-latest
                        # attempt on a closed objective falls
                        # through to the cached replay: the handler
                        # replays its durable grade there, including
                        # a grade that itself closed it.
                        if obj and att and att.get("objective_id") == obj.get("id"):
                            attempts = repo.list_attempts(obj["id"])
                            is_latest = bool(attempts) and attempts[-1].get("id") == params.get("aid")
                            if obj.get("status") in ("done", "canceled"):
                                if not is_latest:
                                    raise ApiError(422, "validation_failed",
                                                   f"objective is {obj.get('status')}",
                                                   "status")
                            elif not is_latest:
                                raise ApiError(409, "not_latest_attempt",
                                               f"attempt {params.get('aid')} is not the latest attempt of {obj['id']}",
                                               "aid")
                        replay_body = copy.deepcopy(existing["body"])
                        if isinstance(replay_body, dict):
                            replay_body["replayed"] = True
                        self._last_body = body
                        return existing["status"], replay_body, {}
                    self._last_body = body
                    return existing["status"], existing["body"], {}
                raise ApiError(409, "payload_conflict",
                               "Idempotency-Key was already used with a different body", "Idempotency-Key")
        # If-Match on existing entities
        if is_write and route.opid in IF_MATCH_REQUIRED_OPS:
            current = _resolve_entity_version(repo, route, params)
            if current is not None:
                given = _parse_if_match(headers.get("if-match"))
                if given is None or given != current:
                    raise ApiError(412, "version_conflict",
                                   f"expected If-Match {current}", "If-Match")
        # serve-mode request aliases resolved before schema validation:
        # a readable label may stand in for title on create, and answer
        # text may be sent as {text} instead of {body}.
        if self.server.mode == "serve" and isinstance(body, dict):
            if route.opid == "createObjective":
                def _readable(v):
                    return isinstance(v, str) and bool(v.strip())
                if not _readable(body.get("title")) and not _readable(body.get("label")):
                    raise ApiError(422, "title_required",
                                   "a readable label or title is required", "title")
                if not _readable(body.get("title")):
                    body = dict(body)
                    body["title"] = body["label"]
            if route.opid == "answerObjective" and "body" not in body and "text" in body:
                body = dict(body)
                body["body"] = body["text"]
            ctx["body"] = body
        # request validation against the document
        req_schema = ((route.op.get("requestBody") or {}).get("content", {})
                      .get("application/json", {}).get("schema"))
        if req_schema is not None and is_write:
            errors = VALIDATOR.validate(body or {}, req_schema)
            if errors:
                e = errors[0]
                raise ApiError(422, "validation_failed",
                               f"invalid request at {e.path}: {e.message}", e.path)
        scripted = self._take_script(route, params) if self.server.mode == "fake" else None
        if scripted is not None:
            status, resp_body = scripted
            if status < 400 and idem_scope:
                repo.put_idempotency(idem_scope, {"hash": body_hash, "status": status, "body": resp_body})
            return status, resp_body, {}
        status, resp_body, out_headers = handler(ctx)
        if self.server.mode == "serve" and route.opid == "getWork" and status == 200:
            resp_body = dict(resp_body)
            resp_body["quest_close"] = quest_close_rows(repo, params["l"], clock.today_iso())
        # response validation (fake validates every response against the document)
        op_responses = route.op.get("responses", {})
        resp_schema = (op_responses.get(str(status), {}).get("content", {})
                       .get("application/json", {}).get("schema"))
        if resp_schema is not None and status != 304:
            errors = VALIDATOR.validate(resp_body, resp_schema)
            if errors:
                e = errors[0]
                raise ApiError(503, "store_unavailable",
                               f"{self.server.mode} produced invalid response at {e.path}: {e.message}", e.path)
        if status < 400 and idem_scope:
            repo.put_idempotency(idem_scope, {"hash": body_hash, "status": status, "body": copy.deepcopy(resp_body)})
        return status, resp_body, out_headers

    def _take_script(self, route, params):
        scripts = self.server.fake_scripts
        for i, entry in enumerate(scripts):
            if entry["method"] != self.command.upper():
                continue
            match_path = entry["path"]
            if match_path == route.template or match_path == self.path.split("?")[0]:
                return scripts.pop(i)["respond"]
            if route.regex.match(match_path):
                return scripts.pop(i)["respond"]
        return None

    # -- fake control API
    def _fake_control(self, path, headers):
        if self.server.mode != "fake":
            raise ApiError(404, "not_found", "fake control API is disabled", "path")
        body = {}
        if self.command in ("PUT", "POST", "DELETE"):
            body = self._read_body()
        if path == "/__fake/state" and self.command == "PUT":
            load_state(self.server.repo, body, self.server.clock)
            return 200, {"ok": True}
        if path == "/__fake/state" and self.command == "DELETE":
            self.server.repo.clear()
            self.server.fake_requests.clear()
            self.server.fake_scripts.clear()
            return 200, {"ok": True}
        if path == "/__fake/script" and self.command == "POST":
            return self._queue_script(body)
        if path == "/__fake/requests" and self.command == "GET":
            return 200, {"requests": list(self.server.fake_requests)}
        raise ApiError(404, "not_found", f"no fake control route {path}", "path")

    def _queue_script(self, body):
        match = body.get("match") or {}
        method = body.get("method") or match.get("method")
        path = body.get("path") or match.get("path") or match.get("route")
        route_str = body.get("route") or match.get("route")
        if route_str and " " in route_str:
            method, path = route_str.split(" ", 1)
        if not method or not path:
            raise ApiError(400, "validation_failed", "invalid script at /match: need method and path", "/match")
        # resolve operation by template or concrete path
        route = None
        for candidate in ROUTES:
            if candidate.method != method.upper():
                continue
            if candidate.template == path or candidate.regex.match(path):
                route = candidate
                break
        if route is None:
            raise ApiError(400, "validation_failed", f"invalid script at /match/path: no such route {method} {path}", "/match/path")
        respond = body.get("respond") or {}
        status = respond.get("status")
        resp_body = respond.get("body") or {}
        op_responses = route.op.get("responses", {})
        if status is None or str(status) not in op_responses:
            raise ApiError(400, "validation_failed",
                           f"invalid script at /respond/status: undocumented status {status} for {route.opid}", "/respond/status")
        resp_schema = (op_responses[str(status)].get("content", {})
                       .get("application/json", {}).get("schema"))
        if resp_schema is not None:
            errors = VALIDATOR.validate(resp_body, resp_schema)
            if errors:
                e = errors[0]
                raise ApiError(400, "validation_failed",
                               f"invalid scripted response at {e.path}: {e.message}", e.path)
        self.server.fake_scripts.append({"method": method.upper(), "path": path,
                                         "respond": (status, resp_body)})
        return 200, {"ok": True, "queued": len(self.server.fake_scripts)}


def make_server(host, port, repo=None, mode="fake", clock=None):
    repo = repo if repo is not None else InMemoryRepository()
    clock = clock if clock is not None else PTClock()
    return QuestServer((host, port), repo, mode, clock)

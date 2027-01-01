"""NOT-1602 rule tests: run-end settle, record, grading, quest close,
result submission and claim release on the in-memory repository."""
import copy
import http.client
import json
import os
import subprocess
import sys
import threading
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "src"))

from quest_service.clock import FixedClock  # noqa: E402
from quest_service.http_api import make_server  # noqa: E402
from quest_service.repository import InMemoryRepository  # noqa: E402

# NOTE (repair round 2): this file deliberately imports only modules
# that exist at the issue base (clock, http_api, repository) and
# exercises settle/record/grading/quest-close/result rules over HTTP.
# Reverting the implementation to base therefore fails each test with
# a criterion-specific assertion (e.g. 501 not_implemented for
# recordObjective where 200/409/422 is expected), not with a uniform
# ModuleNotFoundError for the new quest_service.settle module.

WRITE = "qs-settle-write"
JINWRITE = "qs-settle-jin-write"
READ = "qs-settle-read"
SIGNALS = "qs-settle-signals"
RUNTok1 = "qs-settle-run-1"
TODAY = "2026-01-15"


def req(port, method, path, body=None, token=None, headers=None):
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
    h = {"Content-Type": "application/json"}
    if token:
        h["Authorization"] = f"Bearer {token}"
    if headers:
        h.update(headers)
    conn.request(method, path, json.dumps(body) if body is not None else None, h)
    resp = conn.getresponse()
    raw = resp.read().decode()
    conn.close()
    try:
        parsed = json.loads(raw) if raw else {}
    except json.JSONDecodeError:
        parsed = {"raw": raw}
    return resp.status, parsed


def objective(oid="mara/O1", **over):
    leader = oid.split("/")[0]
    rec = {
        "id": oid, "leader": leader, "title": f"Title for {oid}", "label": None,
        "owner": f"leader:{leader}",
        "session": "claude:session-mara-1" if leader == "mara" else "codex:session-jin-1",
        "raised_in": "claude:session-mara-1" if leader == "mara" else "codex:session-jin-1",
        "status": "active", "waiting_on": "run", "check_by": "2026-03-01",
        "goal_id": f"{leader}/G1", "quest": f"{leader}/G1/Q1",
        "no_goal_reason": None, "parent": None, "depends_on": [], "keys": [],
        "skip": False, "action_class": "internal", "done_tier": None,
        "done_check": None, "client": None, "wake": False, "handed_over": False,
        "reported": False, "ask": None, "asked_at": None, "proposal_ids": [],
        "recommendations": None, "dealer_issue": None, "routine_id": None,
        "routine_firing_id": None, "version": 1, "extra": {},
    }
    rec.update(over)
    return rec


def quest(qid="mara/G1/Q1", **over):
    rec = {"id": qid, "leader": qid.split("/")[0], "goal_id": "/".join(qid.split("/")[:2]),
           "title": "Quest title", "summary": None, "state": "active",
           "done_when": "finish line is met", "by": "2026-02-10", "done": None,
           "version": 1, "extra": {}}
    rec.update(over)
    return rec


def attempt(aid="mara/O1/A1", run="run-1", **over):
    rec = {"id": aid, "objective_id": aid.rsplit("/A", 1)[0],
           "leader": aid.split("/")[0], "kind": "automatic", "state": "pending",
           "run": run, "version": 1, "created_at": "2026-01-15T12:00:00-08:00",
           "updated_at": "2026-01-15T12:00:00-08:00", "extra": {}}
    rec.update(over)
    return rec


def agent_result(run="run-1", ledger="mara/O1", outcome="done", status="complete",
                 summary="Did the work", **over):
    rec = {"schema": "agent-result/1", "run": run, "status": status, "summary": summary,
           "ledger": ledger, "outcome": outcome}
    rec.update(over)
    return rec


def seed_tokens(repo):
    repo.put_token({"id": "tok-write", "leader": "mara", "label": "w", "scopes": ["write:mara", "read:mara"],
                    "session": "claude:session-mara-1", "run": None, "revoked": False,
                    "_secret": WRITE, "created_at": None, "version": 1})
    repo.put_token({"id": "tok-jin", "leader": "jin", "label": "jw", "scopes": ["write:jin", "read:jin"],
                    "session": "codex:session-jin-1", "run": None, "revoked": False,
                    "_secret": JINWRITE, "created_at": None, "version": 1})
    repo.put_token({"id": "tok-read", "leader": "mara", "label": "r", "scopes": ["read:mara"],
                    "session": None, "run": None, "revoked": False,
                    "_secret": READ, "created_at": None, "version": 1})
    repo.put_token({"id": "tok-signals", "leader": None, "label": "s", "scopes": ["signals", "read:mara"],
                    "session": None, "run": None, "revoked": False,
                    "_secret": SIGNALS, "created_at": None, "version": 1})
    repo.put_token({"id": "tok-run1", "leader": None, "label": "run", "scopes": ["result:run-1"],
                    "session": None, "run": "run-1", "revoked": False,
                    "_secret": RUNTok1, "created_at": None, "version": 1})


class FailOnceMixin:
    """Raises once on the parent-objective write when armed."""
    armed = False
    target_id = None

    def upsert_objective(self, record):
        if self.armed and record.get("id") == self.target_id:
            self.armed = False
            raise RuntimeError("injected failure after child creation")
        return super().upsert_objective(record)


class FailOnceRepo(FailOnceMixin, InMemoryRepository):
    pass


class ServeCase(unittest.TestCase):
    mode = "serve"
    repo_factory = InMemoryRepository

    @classmethod
    def setUpClass(cls):
        cls.repo = cls.repo_factory()
        cls.clock = FixedClock("2026-01-15T13:00:00-08:00")
        cls.server = make_server("127.0.0.1", 0, cls.repo, mode=cls.mode, clock=cls.clock)
        cls.port = cls.server.server_address[1]
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()

    def setUp(self):
        self.repo.clear()
        self.repo.armed = False
        seed_tokens(self.repo)
        self.repo.upsert_goal({"id": "mara/G1", "leader": "mara", "title": "Goal",
                               "state": "active", "version": 1, "extra": {}})
        self.repo.upsert_goal({"id": "jin/G1", "leader": "jin", "title": "Goal",
                               "state": "active", "version": 1, "extra": {}})
        self.repo.upsert_quest(quest())
        self.repo.upsert_objective(objective())
        self.repo.upsert_attempt(attempt())
        self._n = 0

    def key(self, stem="k"):
        self._n += 1
        return f"{stem}-{self._n}"

    def headers(self, oid="mara/O1", stem="k"):
        ver = self.repo.get_objective(oid)["version"]
        return {"Idempotency-Key": self.key(stem), "If-Match": str(ver)}

    def post_obj(self, suffix, body, oid="mara/O1", token=WRITE, stem="k", headers=None):
        leader = oid.split("/")[0]
        return req(self.port, "POST", f"/v1/leaders/{leader}/objectives/{oid}/{suffix}",
                   body, token=token, headers=headers or self.headers(oid, stem))

    def store_result(self, result, run=None):
        run = run or result.get("run")
        self.repo.put_result({"run": run, "leader": "mara", "result": copy.deepcopy(result),
                              "received_at": "2026-01-15T12:30:00-08:00"})

    def evidence(self, oid="mara/O1", kind=None):
        return [e["body"] for e in self.repo.list_objective_events(oid, kind)
                if isinstance(e.get("body"), str)]

    def children(self, parent="mara/O1"):
        return [o for o in self.repo.list_objectives() if o.get("parent") == parent]


class TestRunEnd(ServeCase):
    def test_settles_terminal_run_and_releases_claim(self):
        self.repo.upsert_claim({"key": "key-1", "leader": "mara", "objective_id": "mara/O1",
                                "attempt_id": "mara/O1/A1", "run": "run-1", "version": 1})
        st, body = self.post_obj("run-end", {"run": "run-1", "state": "complete"})
        self.assertEqual(200, st, body)
        self.assertEqual("review", body["status"])
        self.assertEqual("none", body["waiting_on"])
        att = self.repo.get_attempt("mara/O1/A1")
        self.assertEqual("complete", att["state"])
        lines = [l for l in self.evidence() if "run-end run-1:" in l]
        self.assertEqual(1, len(lines), lines)
        self.assertEqual("2026-01-15 13:00 PT run-end run-1: complete", lines[0])
        self.assertNotIn("PT PT", lines[0])
        self.assertIsNone(self.repo.get_claim("key-1"))
        types = [e["type"] for e in self.repo.list_events()]
        self.assertIn("objective.run_end", types)

    def test_refused_unlinked_and_nonterminal(self):
        st, body = self.post_obj("run-end", {"run": "run-zzz", "state": "complete"})
        self.assertEqual(404, st, body)
        st, body = self.post_obj("run-end", {"run": "run-1", "state": "pending"})
        self.assertEqual(422, st, body)
        obj = self.repo.get_objective("mara/O1")
        self.assertEqual("active", obj["status"])
        self.assertEqual([], self.evidence())

    def test_lost_names_node(self):
        st, body = self.post_obj("run-end", {"run": "run-1", "state": "lost", "node": "node-a"})
        self.assertEqual(200, st, body)
        self.assertEqual("review", body["status"])
        lines = [l for l in self.evidence() if "run-end run-1:" in l]
        self.assertEqual(1, len(lines))
        self.assertIn("lost", lines[0])
        self.assertIn("node-a", lines[0])


class TestRecordBasics(ServeCase):
    def test_latest_run_required(self):
        self.repo.upsert_attempt(attempt("mara/O1/A2", run="run-2"))
        self.store_result(agent_result(run="run-1"))
        st, body = self.post_obj("record", {"source": "run-1"})
        self.assertEqual(409, st, body)
        self.assertEqual("not_latest_run", body["code"])
        self.assertEqual([], self.evidence())
        self.store_result(agent_result(run="run-2"))
        st, body = self.post_obj("record", {"source": "run-2"})
        self.assertEqual(200, st, body)
        self.assertEqual("done", body["status"])

    def test_closed_objective_older_replay_and_late_record_are_noops(self):
        # NOT-1930: close done from run-1, add a newer attempt, then a
        # new-key record of run-1 must return the closed objective
        # unchanged (200), not not_latest_run; a late failed record on
        # run-2 likewise echoes the closing record and writes nothing.
        self.store_result(agent_result())
        st, body = self.post_obj("record", {"source": "run-1"})
        self.assertEqual(200, st, body)
        self.assertEqual("done", body["status"])
        snap = copy.deepcopy(self.repo.get_objective("mara/O1"))
        ev_before = self.evidence()
        events_before = len(self.repo.list_events())
        self.repo.upsert_attempt(attempt("mara/O1/A2", run="run-2"))
        st, body = self.post_obj("record", {"source": "run-1"})
        self.assertEqual(200, st, body)
        self.assertEqual("done", body["status"])
        self.assertEqual("run-1", body["recorded_source"])
        self.assertEqual(snap, self.repo.get_objective("mara/O1"))
        self.assertEqual(ev_before, self.evidence())
        self.assertEqual(events_before, len(self.repo.list_events()))
        self.store_result(agent_result(run="run-2", outcome="failed",
                                       status="failed", summary="late failure"))
        st, body = self.post_obj("record", {"source": "run-2"})
        self.assertEqual(200, st, body)
        self.assertEqual("done", body["status"])
        self.assertEqual("run-1", body["recorded_source"])
        self.assertEqual(body["leftovers"],
                         snap["extra"]["last_record"].get("leftovers") or [])
        self.assertEqual(snap, self.repo.get_objective("mara/O1"))
        self.assertEqual(ev_before, self.evidence())
        self.assertEqual(events_before, len(self.repo.list_events()))

    def test_canceled_objective_stays_canceled_and_closed_grade_precedes_latest(self):
        # NOT-1930 (Python mirror of Node test 26's canceled leg):
        # close canceled from run-1, add attempt run-2, then deliver
        # run-end success/failure/lost, success and
        # failure records, an older-run replay, repeated ends, and
        # interrupted grading of the older attempt. Status, evidence,
        # events and close metadata stay unchanged throughout; the
        # grading refusal is the closed 422 (field status) before any
        # not_latest_attempt refusal.
        self.store_result(agent_result(leftovers=[{"title": "Cancel close leftover"}]))
        st, body = self.post_obj("record", {"source": "run-1", "status": "canceled"})
        self.assertEqual(200, st, body)
        self.assertEqual("canceled", body["status"])
        snap = copy.deepcopy(self.repo.get_objective("mara/O1"))
        ev_before = self.evidence()
        events_before = len(self.repo.list_events())

        def unchanged(label):
            self.assertEqual(snap, self.repo.get_objective("mara/O1"), label)
            self.assertEqual(ev_before, self.evidence(), label)
            self.assertEqual(events_before, len(self.repo.list_events()), label)

        self.repo.upsert_attempt(attempt("mara/O1/A2", run="run-2"))
        st, body = self.post_obj("run-end", {"run": "run-2", "state": "complete"})
        self.assertEqual(200, st, body)
        unchanged("run-end success on canceled")
        st, body = self.post_obj("run-end", {"run": "run-2", "state": "failed"})
        self.assertEqual(200, st, body)
        unchanged("run-end failure on canceled")
        st, body = self.post_obj("run-end", {"run": "run-2", "state": "lost", "node": "node-a"})
        self.assertEqual(200, st, body)
        unchanged("lost run-end on canceled")
        st, body = self.post_obj("record", {"source": "run-1"})
        self.assertEqual(200, st, body)
        self.assertEqual("canceled", body["status"])
        self.assertEqual("run-1", body["recorded_source"])
        unchanged("older replay on canceled")
        self.store_result(agent_result(run="run-2", outcome="done", status="complete",
                                       summary="late success"))
        st, body = self.post_obj("record", {"source": "run-2"})
        self.assertEqual(200, st, body)
        self.assertEqual("canceled", body["status"])
        self.assertEqual("run-1", body["recorded_source"])
        self.assertEqual(body["leftovers"],
                         snap["extra"]["last_record"].get("leftovers") or [])
        unchanged("late success record on canceled")
        self.store_result(agent_result(run="run-2", outcome="failed", status="failed",
                                       summary="late failure"))
        st, body = self.post_obj("record", {"source": "run-2"})
        self.assertEqual(200, st, body)
        self.assertEqual("canceled", body["status"])
        unchanged("late failed record on canceled")
        st, body = self.post_obj("run-end", {"run": "run-2", "state": "lost", "node": "node-b"})
        self.assertEqual(200, st, body)
        unchanged("repeated lost run-end on canceled")
        st, body = req(
            self.port, "POST",
            "/v1/leaders/mara/objectives/mara/O1/attempts/mara/O1/A1/grade-interrupted",
            {}, token=WRITE, headers=self.headers("mara/O1", "grade"))
        self.assertEqual(422, st, body)
        self.assertEqual("validation_failed", body["code"])
        self.assertEqual("status", body.get("field"))
        unchanged("interrupted grading of older attempt on canceled")

    def test_closed_same_key_cached_grade_replay_refuses_closed(self):
        # NOT-1930 regression (closed-grade-same-key-cache-bypass,
        # Python mirror of Node settle test 27): grade A1 while open
        # (unmet -> review), replay same-key while still latest, add
        # A2 and close done from it. Repeating the original grading
        # request with the same Idempotency-Key must be the closed
        # 422 (field status), never the cached 200 grade; a new key
        # reaches the same handler refusal. A still-latest passing
        # grade that itself closed its objective still replays 200.
        self.repo.upsert_objective(objective(
            "mara/O1", waiting_on="none", done_tier="file",
            done_check="fixture output file exists"))
        self.repo.upsert_attempt(attempt("mara/O1/A1", run="run-1", state="failed"))
        url = "/v1/leaders/mara/objectives/mara/O1/attempts/mara/O1/A1/grade-interrupted"
        body = {"probes": [{"file_exists": False}]}
        orig = {"Idempotency-Key": "grade-closed-samekey",
                "If-Match": str(self.repo.get_objective("mara/O1")["version"])}
        st, resp = req(self.port, "POST", url, body, token=WRITE, headers=orig)
        self.assertEqual(200, st, resp)
        self.assertEqual("review", resp["outcome"])
        self.assertFalse(resp["replayed"])
        st, resp = req(self.port, "POST", url, body, token=WRITE, headers=orig)
        self.assertEqual(200, st, resp)
        self.assertTrue(resp["replayed"])
        self.repo.upsert_attempt(attempt("mara/O1/A2", run="run-2", state="failed"))
        self.store_result(agent_result(run="run-2"))
        st, resp = self.post_obj("record", {"source": "run-2", "status": "done"})
        self.assertEqual(200, st, resp)
        self.assertEqual("done", resp["status"])
        snap = copy.deepcopy(self.repo.get_objective("mara/O1"))
        ev_before = self.evidence()
        st, resp = req(self.port, "POST", url, body, token=WRITE, headers=orig)
        self.assertEqual(422, st, resp)
        self.assertEqual("validation_failed", resp["code"])
        self.assertEqual("status", resp.get("field"))
        self.assertEqual(snap, self.repo.get_objective("mara/O1"))
        self.assertEqual(ev_before, self.evidence())
        st, resp = req(self.port, "POST", url, body, token=WRITE,
                       headers=self.headers("mara/O1", "grade"))
        self.assertEqual(422, st, resp)
        self.assertEqual("status", resp.get("field"))
        self.assertEqual(snap, self.repo.get_objective("mara/O1"))
        # Still-latest: a passing grade that closed its objective
        # replays the stored grade on a same-key repeat.
        self.repo.upsert_objective(objective(
            "mara/O2", waiting_on="none", done_tier="file",
            done_check="fixture output file exists"))
        self.repo.upsert_attempt(attempt("mara/O2/A1", run="run-9", state="failed"))
        url2 = "/v1/leaders/mara/objectives/mara/O2/attempts/mara/O2/A1/grade-interrupted"
        pass_headers = {"Idempotency-Key": "grade-closed-latest",
                        "If-Match": str(self.repo.get_objective("mara/O2")["version"])}
        pass_body = {"probes": [{"file_exists": True}]}
        st, resp = req(self.port, "POST", url2, pass_body, token=WRITE, headers=pass_headers)
        self.assertEqual(200, st, resp)
        self.assertEqual("done", resp["outcome"])
        st, resp = req(self.port, "POST", url2, pass_body, token=WRITE, headers=pass_headers)
        self.assertEqual(200, st, resp)
        self.assertTrue(resp["replayed"])
        # Once a newer attempt exists, that same-key repeat is the
        # closed 422, not the cached closing grade.
        self.repo.upsert_attempt(attempt("mara/O2/A2", run="run-10", state="failed"))
        snap2 = copy.deepcopy(self.repo.get_objective("mara/O2"))
        st, resp = req(self.port, "POST", url2, pass_body, token=WRITE, headers=pass_headers)
        self.assertEqual(422, st, resp)
        self.assertEqual("status", resp.get("field"))
        self.assertEqual(snap2, self.repo.get_objective("mara/O2"))
        # Canceled close from the newer attempt: same-key repeat of
        # the original open grading is likewise the closed 422.
        self.repo.upsert_objective(objective(
            "mara/O3", waiting_on="none", done_tier="file",
            done_check="fixture output file exists"))
        self.repo.upsert_attempt(attempt("mara/O3/A1", run="run-11", state="failed"))
        url3 = "/v1/leaders/mara/objectives/mara/O3/attempts/mara/O3/A1/grade-interrupted"
        orig3 = {"Idempotency-Key": "grade-closed-canceled",
                 "If-Match": str(self.repo.get_objective("mara/O3")["version"])}
        st, resp = req(self.port, "POST", url3, body, token=WRITE, headers=orig3)
        self.assertEqual(200, st, resp)
        self.assertEqual("review", resp["outcome"])
        self.repo.upsert_attempt(attempt("mara/O3/A2", run="run-12", state="failed"))
        self.store_result(agent_result(run="run-12", ledger="mara/O3"))
        st, resp = self.post_obj("record", {"source": "run-12", "status": "canceled"},
                                 oid="mara/O3")
        self.assertEqual(200, st, resp)
        self.assertEqual("canceled", resp["status"])
        snap3 = copy.deepcopy(self.repo.get_objective("mara/O3"))
        st, resp = req(self.port, "POST", url3, body, token=WRITE, headers=orig3)
        self.assertEqual(422, st, resp)
        self.assertEqual("status", resp.get("field"))
        self.assertEqual(snap3, self.repo.get_objective("mara/O3"))

    def test_outcome_to_status_mapping(self):
        cases = [("done", "done"), ("partial", "review"), ("blocked", "review"),
                 ("failed", "review")]
        for i, (outcome, want) in enumerate(cases):
            oid = f"mara/O{10 + i}"
            self.repo.upsert_objective(objective(oid))
            self.repo.upsert_attempt(attempt(f"{oid}/A1", run=f"run-o{i}"))
            self.store_result(agent_result(run=f"run-o{i}", ledger=oid, outcome=outcome,
                                           status="complete" if outcome == "done" else "failed"))
            st, body = self.post_obj("record", {"source": f"run-o{i}"}, oid=oid)
            self.assertEqual(200, st, (outcome, body))
            self.assertEqual(want, body["status"], outcome)

    def test_explicit_status_wins_over_outcome(self):
        self.store_result(agent_result(outcome="partial", status="failed"))
        st, body = self.post_obj("record", {"source": "run-1", "status": "waiting",
                                            "waiting_on": "other"})
        self.assertEqual(200, st, body)
        self.assertEqual("waiting", body["status"])
        self.assertEqual("other", body["waiting_on"])

    def test_dealer_source_without_run(self):
        st, body = self.post_obj("record", {"source": "NOT-9999", "status": "review"})
        self.assertEqual(200, st, body)
        lines = [l for l in self.evidence() if "automated NOT-9999:" in l]
        self.assertEqual(1, len(lines))
        self.assertEqual(
            "2026-01-15 13:00 PT automated NOT-9999: recorded review", lines[0])
        self.assertNotIn("PT PT", lines[0])

    def test_done_without_stored_result_refused_but_review_ok(self):
        st, body = self.post_obj("record", {"source": "run-1", "status": "done"})
        self.assertEqual(422, st, body)
        self.assertEqual("result_missing", body["code"])
        self.assertEqual("active", self.repo.get_objective("mara/O1")["status"])
        self.assertEqual([], self.evidence())
        st, body = self.post_obj("record", {"source": "run-1", "status": "review"})
        self.assertEqual(200, st, body)
        self.assertEqual("review", body["status"])

    def test_owner_ask_sets_waiting_and_reported(self):
        self.store_result(agent_result(outcome="blocked", status="failed"))
        st, body = self.post_obj("record", {"source": "run-1", "ask": "Which colour wins?"})
        self.assertEqual(200, st, body)
        self.assertEqual("owner", body["waiting_on"])
        self.assertEqual("Which colour wins?", body["ask"])
        self.assertTrue(body["reported"])

    def test_owner_waiting_without_ask_warns_and_records(self):
        # NOT-1927: waiting_on owner with no concrete ask records
        # as-is with a named ask_required warning, never a refusal.
        self.repo.upsert_objective(objective("mara/O1", ask=None))
        st, body = self.post_obj("record", {"source": "run-1", "status": "waiting",
                                            "waiting_on": "owner"})
        self.assertEqual(200, st, body)
        self.assertEqual("owner", body["waiting_on"])
        self.assertTrue(any(w.startswith("ask_required: ")
                            for w in body.get("warnings") or []), body)
        self.assertIn("ask_required:", body.get("warning") or "")
        obj = self.repo.get_objective("mara/O1")
        self.assertEqual("owner", obj["waiting_on"])
        self.assertEqual([], self.children())

    def test_answer_event_read_failure_surfaces_as_warning(self):
        # NOT-1927 repair: when answer events cannot be read while
        # deriving stale_ask, the write stands but carries a named
        # stale_ask_unverifiable warning giving the cause — never a
        # silent "no newer answer" verdict.
        self.repo.upsert_objective(objective(
            "mara/O1", waiting_on="owner", ask="Approve the plan?",
            asked_at="2026-01-10T00:00:00-08:00", check_by="2026-02-01"))
        original = self.repo.list_objective_events

        def flaky(objective_id, kind=None):
            if kind == "answer":
                raise RuntimeError("answer store unavailable")
            return original(objective_id, kind)

        self.repo.list_objective_events = flaky
        try:
            st, body = self.post_obj("update", {"title": "Renamed while asks unreadable"})
        finally:
            del self.repo.list_objective_events
        self.assertEqual(200, st, body)
        warns = body.get("warnings") or []
        self.assertTrue(any(w.startswith("stale_ask_unverifiable: ")
                            and "answer store unavailable" in w for w in warns), body)
        self.assertEqual("Renamed while asks unreadable",
                         self.repo.get_objective("mara/O1")["title"])


class TestRecordChildren(ServeCase):
    def test_leftovers_become_children_and_replay_no_dup(self):
        self.store_result(agent_result(leftovers=[
            {"title": "Fix the paint"},
            {"title": "Second leftover", "id": "mara/O1-second"},
            {"title": "Linked one", "link": "mara/O9"},
        ]))
        st, body = self.post_obj("record", {"source": "run-1"})
        self.assertEqual(200, st, body)
        kids = {c["id"]: c for c in self.children()}
        self.assertEqual({"mara/O1-fix-the-paint", "mara/O1-second"}, set(kids))
        kid = kids["mara/O1-fix-the-paint"]
        self.assertEqual("mara/O1", kid["parent"])
        self.assertEqual("mara/G1", kid["goal_id"])
        self.assertEqual("mara/G1/Q1", kid["quest"])
        self.assertEqual("claude:session-mara-1", kid["session"])
        st, body = self.post_obj("record", {"source": "run-1"})
        self.assertEqual(200, st, body)
        self.assertEqual(2, len(self.children()))

    def test_leftover_without_title_refused_creates_nothing(self):
        self.store_result(agent_result(leftovers=[{"title": "Fine leftover"}, {"nope": 1}]))
        st, body = self.post_obj("record", {"source": "run-1"})
        self.assertEqual(422, st, body)
        self.assertIn("title", body.get("field") or "")
        self.assertEqual([], self.children())
        self.assertEqual([], self.evidence())
        self.assertEqual("active", self.repo.get_objective("mara/O1")["status"])

    def test_scratch_flagged_cleanup_children_after_run_end(self):
        st, body = self.post_obj("run-end", {"run": "run-1", "state": "complete",
                                             "scratch_flagged": ["tmp/a.txt", "tmp/keep.txt"]})
        self.assertEqual(200, st, body)
        self.assertEqual([], [c for c in self.children() if "cleanup" in c["id"]])
        self.store_result(agent_result(outcome="partial", status="failed",
                                       kept=["tmp/keep.txt"]))
        st, body = self.post_obj("record", {"source": "run-1"})
        self.assertEqual(200, st, body)
        kids = self.children()
        self.assertEqual(1, len(kids), kids)
        self.assertIn("tmp/a.txt", kids[0]["title"])
        self.assertIn("cleanup", kids[0]["id"])

    def test_scratch_all_kept_creates_no_child(self):
        self.store_result(agent_result(outcome="partial", status="failed",
                                       kept=["tmp/a.txt"]),
                          )
        st, body = self.post_obj("run-end", {"run": "run-1", "state": "complete",
                                             "scratch_flagged": ["tmp/a.txt"]})
        self.assertEqual(200, st, body)
        st, body = self.post_obj("record", {"source": "run-1"})
        self.assertEqual(200, st, body)
        self.assertEqual([], self.children())


class TestRecordEntries(ServeCase):
    def _record_with(self, **over):
        self.store_result(agent_result(**over))
        return self.post_obj("record", {"source": "run-1"})

    def test_valid_entries_and_unverified_returned_at_done(self):
        st, body = self._record_with(
            verified=[{"claim": "tests pass", "failed_first": "red build first",
                       "passes_now": "green build now"}],
            unverified=[{"claim": "visual check", "because": "no browser here"}],
            excluded=[{"scope": "old fixtures", "because": "superseded"}])
        self.assertEqual(200, st, body)
        self.assertEqual("done", body["status"])
        self.assertEqual(1, len(body["unverified"]))
        self.assertEqual("visual check", body["unverified"][0]["claim"])

    def test_malformed_verified_refused(self):
        st, body = self._record_with(
            verified=[{"claim": "tests pass", "failed_first": "re", "passes_now": "green"}])
        self.assertEqual(422, st, body)
        self.assertIn("failed_first", body.get("field") or body.get("message") or "")
        self.assertEqual("active", self.repo.get_objective("mara/O1")["status"])
        self.assertEqual([], self.evidence())

    def test_malformed_unverified_refused(self):
        st, body = self._record_with(
            unverified=[{"claim": "visual check", "because": "no"}])
        self.assertEqual(422, st, body)
        self.assertIn("because", body.get("field") or body.get("message") or "")
        self.assertEqual("active", self.repo.get_objective("mara/O1")["status"])

    def test_malformed_excluded_refused(self):
        st, body = self._record_with(excluded=[{"scope": "x", "because": "superseded"}])
        self.assertEqual(422, st, body)
        self.assertIn("scope", body.get("field") or body.get("message") or "")
        self.assertEqual("active", self.repo.get_objective("mara/O1")["status"])

    def test_ledger_mismatch_refused(self):
        st, body = self._record_with(ledger="mara/O2")
        self.assertEqual(422, st, body)
        self.assertEqual("/ledger", body.get("field"))
        self.assertEqual([], self.evidence())


class TestGrading(ServeCase):
    def _done_record(self, oid="mara/O1", tier=None, check=None, result_over=None,
                     probes=None, extra_seed=None):
        over = {}
        if tier is not None:
            over["done_tier"] = tier
        if check is not None:
            over["done_check"] = check
        self.repo.upsert_objective(objective(oid, **over))
        run = f"run-{oid.split('/')[-1].lower()}"
        self.repo.upsert_attempt(attempt(f"{oid}/A1", run=run))
        self.store_result(agent_result(run=run, ledger=oid, **(result_over or {})))
        if extra_seed:
            extra_seed(oid)
        body_in = {"source": run}
        if probes is not None:
            body_in["probes"] = probes
        return self.post_obj("record", body_in, oid=oid), run

    def test_file_tier_pass_unmet_ungraded(self):
        (st, body), _ = self._done_record("mara/O21", tier="file",
                                          probes=[{"file_exists": True}])
        self.assertEqual(200, st, body)
        self.assertEqual("pass", body["done_check_grade"]["state"])
        self.assertEqual("done", body["status"])
        (st, body), _ = self._done_record("mara/O22", tier="file",
                                          probes=[{"file_exists": False}])
        self.assertEqual(200, st, body)
        self.assertEqual("unmet", body["done_check_grade"]["state"])
        self.assertEqual("done", body["status"])  # non-pass never refuses
        (st, body), _ = self._done_record("mara/O23", tier="file")
        self.assertEqual(200, st, body)
        self.assertEqual("ungraded", body["done_check_grade"]["state"])
        lines = [l for l in self.evidence("mara/O23") if l.startswith("done check ")]
        self.assertEqual(1, len(lines))
        self.assertIn("ungraded (file):", lines[0])

    def test_done_record_warning_carries_failed_check(self):
        # NOT-1927 repair: a done record whose check graded unmet
        # carries the plain grade warning ("checked and false") in
        # the record response, like the Node service.
        self.repo.upsert_objective(objective("mara/O36", done_tier="file",
                                             done_check="the report file exists"))
        self.repo.upsert_attempt(attempt("mara/O36/A1", run="run-o36"))
        self.store_result(agent_result(run="run-o36", ledger="mara/O36"))
        st, body = self.post_obj("record", {"source": "run-o36",
                                            "probes": [{"file_exists": False}]},
                                 oid="mara/O36")
        self.assertEqual(200, st, body)
        self.assertEqual("done", body["status"])
        self.assertEqual("unmet", body["done_check_grade"]["state"])
        self.assertIn("checked and false", body.get("warning") or "", body)
        self.assertIn(body["done_check_grade"]["detail"], body["warning"])

        # An unavailable check warns "not checked: <why>" instead.
        self.repo.upsert_objective(objective("mara/O37", done_tier="file",
                                             done_check="the report file exists"))
        self.repo.upsert_attempt(attempt("mara/O37/A1", run="run-o37"))
        self.store_result(agent_result(run="run-o37", ledger="mara/O37"))
        st, body = self.post_obj("record", {"source": "run-o37"}, oid="mara/O37")
        self.assertEqual(200, st, body)
        self.assertEqual("ungraded", body["done_check_grade"]["state"])
        self.assertIn("not checked: ", body.get("warning") or "", body)

    def test_done_record_warning_joins_wait_warnings_after_grade(self):
        # NOT-1927 repair: wait warnings on the recorded row fold
        # into the plain `warning` after the grade warning. A stale
        # ask (asked before a recorded answer) warns stale_ask even
        # on the done row, joined after "checked and false".
        self.repo.upsert_objective(objective(
            "mara/O38", done_tier="file", done_check="the report file exists",
            waiting_on="owner", ask="Approve the report?",
            asked_at="2026-01-10T00:00:00-08:00", check_by="2026-03-01",
            extra={"answers": [{"date": "2026-01-12", "text": "Ship it anyway."}]}))
        self.repo.upsert_attempt(attempt("mara/O38/A1", run="run-o38"))
        self.store_result(agent_result(run="run-o38", ledger="mara/O38"))
        st, body = self.post_obj("record", {"source": "run-o38",
                                            "probes": [{"file_exists": False}]},
                                 oid="mara/O38")
        self.assertEqual(200, st, body)
        self.assertEqual("done", body["status"])
        warning = body.get("warning") or ""
        self.assertIn("checked and false", warning, body)
        self.assertIn("stale_ask: ", warning, body)
        self.assertLess(warning.index("checked and false"),
                        warning.index("stale_ask: "), warning)
        self.assertTrue(any(w.startswith("stale_ask: ")
                            for w in body.get("warnings") or []), body)

    def test_url_tier(self):
        # status asserted before indexing the grade so that at the issue
        # base this fails by assertion (501 != 200), not by KeyError
        (st, body), _ = self._done_record("mara/O24", tier="url",
                                          probes=[{"url_status": 200}])
        self.assertEqual(200, st, body)
        self.assertEqual("pass", body["done_check_grade"]["state"], body)
        (st, body), _ = self._done_record("mara/O25", tier="url",
                                          probes=[{"url_status": 404}])
        self.assertEqual(200, st, body)
        self.assertEqual("unmet", body["done_check_grade"]["state"], body)
        (st, body), _ = self._done_record("mara/O26", tier="url")
        self.assertEqual(200, st, body)
        self.assertEqual("ungraded", body["done_check_grade"]["state"], body)
        (st, body), _ = self._done_record("mara/O27", tier="url",
                                          probes=[{"url_status": "banana"}])
        self.assertEqual(200, st, body)
        self.assertEqual("invalid", body["done_check_grade"]["state"], body)

    def test_verified_tier(self):
        good = {"verified": [{"claim": "tests pass", "failed_first": "red build",
                              "passes_now": "green build"}]}
        (st, body), _ = self._done_record("mara/O28", tier="verified", result_over=good)
        self.assertEqual(200, st, body)
        self.assertEqual("pass", body["done_check_grade"]["state"], body)
        (st, body), _ = self._done_record("mara/O29", tier="verified")
        self.assertEqual(200, st, body)
        self.assertEqual("unmet", body["done_check_grade"]["state"], body)

    def test_owner_tier_reads_newest_answer(self):
        def seed_answer(oid):
            self.repo.put_objective_event(
                {"id": f"{oid}/E1", "objective_id": oid, "leader": "mara",
                 "kind": "answer", "body": "Owner said ship it",
                 "at": "2026-01-15T12:00:00-08:00"})
        (st, body), _ = self._done_record("mara/O30", tier="owner", extra_seed=seed_answer)
        self.assertEqual(200, st, body)
        self.assertEqual("pass", body["done_check_grade"]["state"], body)
        (st, body), _ = self._done_record("mara/O31", tier="owner")
        self.assertEqual(200, st, body)
        self.assertEqual("unmet", body["done_check_grade"]["state"], body)

    def test_merged_tier_reads_merge_evidence(self):
        def seed_merge(oid):
            self.repo.put_objective_event(
                {"id": f"{oid}/E1", "objective_id": oid, "leader": "mara",
                 "kind": "evidence", "body": "NOT-1600 merged into main",
                 "at": "2026-01-15T12:00:00-08:00"})
        (st, body), _ = self._done_record("mara/O32", tier="merged",
                                          check="NOT-1600 merged", extra_seed=seed_merge)
        self.assertEqual(200, st, body)
        self.assertEqual("pass", body["done_check_grade"]["state"], body)
        (st, body), _ = self._done_record("mara/O33", tier="merged",
                                          check="NOT-1601 merged")
        self.assertEqual(200, st, body)
        self.assertEqual("unmet", body["done_check_grade"]["state"], body)

    def test_missing_tier_grades_missing(self):
        (st, body), _ = self._done_record("mara/O34")
        self.assertEqual(200, st, body)
        self.assertEqual("missing", body["done_check_grade"]["state"])

    def test_merged_update_validation(self):
        self.repo.upsert_objective(objective("mara/O35", done_tier="merged",
                                             done_check="work is merged now"))
        # NOT-1927: a vague merged check warns by name; the write stands.
        st, body = self.post_obj("update", {"title": "Still vague"}, oid="mara/O35")
        self.assertEqual(200, st, body)
        self.assertTrue(any(w.startswith("merged_check_unresolvable: ")
                            for w in body.get("warnings") or []), body)
        st, body = self.post_obj("update", {"done_check": "NOT-1600 merged"}, oid="mara/O35")
        self.assertEqual(200, st, body)
        self.assertFalse(any(w.startswith("merged_check_unresolvable: ")
                             for w in body.get("warnings") or []), body)

    def test_canceled_closes_without_grading(self):
        self.store_result(agent_result())
        st, body = self.post_obj("record", {"source": "run-1", "status": "canceled"})
        self.assertEqual(200, st, body)
        self.assertNotIn("done_check_grade", body)
        self.assertEqual([], [l for l in self.evidence() if l.startswith("done check")])


    def test_record_to_review_clears_waiting_on(self):
        # parity R46: a partial-outcome record settles waiting_on to none
        self.repo.upsert_attempt(attempt())
        self.store_result(agent_result(outcome="partial", status="failed"))
        st, body = self.post_obj("record", {"source": "run-1"})
        self.assertEqual(200, st, body)
        self.assertEqual("review", body["status"])
        self.assertEqual("none", body["waiting_on"])

    def test_scratch_cleanup_child_title_says_leftover(self):
        # parity R48: cleanup children are titled "Clean up scratch leftover <path>"
        self.repo.upsert_attempt(attempt())
        self.store_result(agent_result())
        st, body = self.post_obj("record", {"source": "run-1",
                                            "scratch_flagged": ["scratch/notes.txt"]})
        self.assertEqual(200, st, body)
        kids = self.children()
        self.assertEqual(1, len(kids), kids)
        self.assertEqual("Clean up scratch leftover scratch/notes.txt",
                         kids[0]["title"])


class TestDealerLinked(ServeCase):
    def _dealer_obj(self, oid="mara/O40"):
        self.repo.upsert_objective(objective(
            oid, done_tier="verified", dealer_issue="NOT-1600"))
        self.repo.upsert_attempt(attempt(f"{oid}/A1", run="run-dealer"))
        # malformed result entries must be ignored for dealer-linked items
        self.store_result(agent_result(
            run="run-dealer", ledger=oid,
            verified=[{"claim": "x"}]))

    def test_no_merge_refuses_done_and_ignores_result(self):
        self._dealer_obj()
        st, body = self.post_obj("record", {"source": "run-dealer", "status": "done"},
                                 oid="mara/O40")
        self.assertEqual(422, st, body)
        self.assertEqual("merged_check_unresolvable", body["code"])
        self.assertEqual([], self.evidence("mara/O40"))

    def test_merge_evidence_allows_done_despite_bad_result(self):
        self._dealer_obj()
        self.repo.put_objective_event(
            {"id": "mara/O40/E1", "objective_id": "mara/O40", "leader": "mara",
             "kind": "evidence", "body": "NOT-1600 merged into main",
             "at": "2026-01-15T12:00:00-08:00"})
        st, body = self.post_obj("record", {"source": "run-dealer", "status": "done"},
                                 oid="mara/O40")
        self.assertEqual(200, st, body)
        self.assertEqual("done", body["status"])
        self.assertEqual("pass", body["done_check_grade"]["state"])

    def test_dealer_done_takes_no_grade_evidence_line(self):
        # parity R51: dealer-linked records are never graded from a
        # result, so no done-check evidence line is appended either
        self._dealer_obj()
        self.repo.put_objective_event(
            {"id": "mara/O40/E1", "objective_id": "mara/O40", "leader": "mara",
             "kind": "evidence", "body": "NOT-1600 merged into main",
             "at": "2026-01-15T12:00:00-08:00"})
        st, body = self.post_obj("record", {"source": "run-dealer", "status": "done"},
                                 oid="mara/O40")
        self.assertEqual(200, st, body)
        self.assertFalse([l for l in self.evidence("mara/O40")
                          if l.startswith("done check ")], self.evidence("mara/O40"))

    def test_dealer_signal_merge_counts(self):
        self._dealer_obj()
        self.repo.put_signal({"kind": "dealer-issue", "key": "NOT-1600", "leader": "mara",
                              "body": {"state": "merged"},
                              "observed_at": "2026-01-15T12:00:00-08:00", "version": 1})
        st, body = self.post_obj("record", {"source": "run-dealer", "status": "done"},
                                 oid="mara/O40")
        self.assertEqual(200, st, body)
        self.assertEqual("pass", body["done_check_grade"]["state"], body)


class TestQuestClose(ServeCase):
    def _close(self, qid, body, leader="mara"):
        q = self.repo.get_quest(qid)
        return req(self.port, "POST", f"/v1/leaders/{leader}/quests/{qid}/close", body,
                   token=WRITE if leader == "mara" else JINWRITE,
                   headers={"Idempotency-Key": self.key("qc"),
                            "If-Match": str(q["version"])})

    def test_done_close_with_open_objective_succeeds_and_leaves_it_open(self):
        # NOT-1932: closing a quest never refuses for open objectives
        # and never touches them; they surface for leader action.
        st, body = self._close("mara/G1/Q1", {"evidence": "all shipped",
                                              "outcome": "done"})
        self.assertEqual(200, st, body)
        self.assertEqual("done", body["state"])
        self.assertEqual("done", body["outcome"])
        self.assertEqual("active", self.repo.get_objective("mara/O1")["status"])

    def test_refused_with_no_done_when(self):
        self.repo.upsert_quest(quest("mara/G1/Q2", done_when=None))
        st, body = self._close("mara/G1/Q2", {"evidence": "all shipped"})
        self.assertEqual(422, st, body)
        self.assertEqual("done_when_missing", body["code"])

    def test_accepted_stores_evidence_keeps_by(self):
        self.repo.upsert_objective(objective("mara/O1", status="done"))
        self.repo.upsert_objective(objective("mara/O50", status="done"))
        st, body = self._close("mara/G1/Q1", {"evidence": "finish line met by jig run"})
        self.assertEqual(200, st, body)
        self.assertEqual("done", body["state"])
        self.assertEqual(TODAY, body["done"])
        self.assertEqual("2026-02-10", body["by"])
        self.assertEqual("finish line met by jig run", body["evidence"])

    def test_quest_close_rows(self):
        # Q1: only a done objective -> no_open row with done_when
        self.repo.upsert_objective(objective("mara/O1", status="done"))
        self.repo.upsert_objective(objective("mara/O51", status="done"))
        # stale-only quest
        self.repo.upsert_quest(quest("mara/G1/Q3"))
        self.repo.upsert_objective(objective("mara/O52", quest="mara/G1/Q3",
                                             check_by="2026-01-01"))
        # verification-only quest
        self.repo.upsert_quest(quest("mara/G1/Q4"))
        self.repo.upsert_objective(objective("mara/O53", quest="mara/G1/Q4",
                                             status="review", check_by="2026-03-01"))
        # active quest with fresh work -> no row
        self.repo.upsert_quest(quest("mara/G1/Q5"))
        self.repo.upsert_objective(objective("mara/O54", quest="mara/G1/Q5",
                                             check_by="2026-03-01"))
        # done quest -> never a row
        self.repo.upsert_quest(quest("mara/G1/Q6", state="done"))
        # quest_close rows over HTTP GET /work (function-level rows are
        # the same rows the handler returns; HTTP is the base-existing
        # surface, so this fails by assertion at base, not by import)
        st, body = req(self.port, "GET", "/v1/leaders/mara/work", token=READ)
        self.assertEqual(200, st, body)
        rows = {r["quest_id"]: r for r in body["quest_close"]}
        self.assertEqual("no_open", rows["mara/G1/Q1"]["reason"], rows)
        self.assertEqual("finish line is met", rows["mara/G1/Q1"]["done_when"], rows)
        self.assertEqual("stale", rows["mara/G1/Q3"]["reason"], rows)
        self.assertEqual("verification", rows["mara/G1/Q4"]["reason"], rows)
        self.assertNotIn("mara/G1/Q5", rows)
        self.assertNotIn("mara/G1/Q6", rows)
        ids = {r["quest_id"] for r in body["quest_close"]}
        self.assertEqual({"mara/G1/Q1", "mara/G1/Q3", "mara/G1/Q4"}, ids)


class TestResultSubmission(ServeCase):
    def _submit(self, run, payload, token, key=None):
        return req(self.port, "POST", f"/v1/runs/{run}/result", payload, token=token,
                   headers={"Idempotency-Key": key or self.key("res")})

    def test_run_token_submits_and_replaces_own(self):
        st, body = self._submit("run-1", agent_result(summary="first"), RUNTok1)
        self.assertEqual(201, st, body)
        st, body = self._submit("run-1", agent_result(summary="second"), RUNTok1)
        self.assertEqual(201, st, body)
        st, body = req(self.port, "GET", "/v1/runs/run-1/result", token=READ)
        self.assertEqual(200, st, body)
        self.assertEqual("second", body["result"]["summary"])

    def test_run_token_refused_for_another_run_signals_allowed(self):
        st, body = self._submit("run-2", agent_result(run="run-2", ledger="mara/O1"), RUNTok1)
        self.assertEqual(403, st, body)
        st, body = self._submit("run-2", agent_result(run="run-2", ledger="mara/O1"), SIGNALS)
        self.assertEqual(201, st, body)

    def test_malformed_entry_422_names_field_stores_nothing(self):
        payload = agent_result(verified=[{"claim": "x", "failed_first": "red build",
                                          "passes_now": "green build"}])
        st, body = self._submit("run-1", payload, RUNTok1)
        self.assertEqual(422, st, body)
        blob = json.dumps(body)
        self.assertIn("/verified/0/claim", blob)
        self.assertIsNone(self.repo.get_result("run-1"))

    def test_ledger_mismatch_422(self):
        st, body = self._submit("run-1", agent_result(ledger="mara/O2"), RUNTok1)
        self.assertEqual(422, st, body)
        self.assertEqual("/ledger", body.get("field"))
        self.assertIsNone(self.repo.get_result("run-1"))

    def test_locked_after_verdict(self):
        st, body = self._submit("run-1", agent_result(), RUNTok1)
        self.assertEqual(201, st, body)
        st, body = self.post_obj("record", {"source": "run-1", "status": "review"})
        self.assertEqual(200, st, body)
        st, body = self._submit("run-1", agent_result(summary="too late"), SIGNALS)
        self.assertEqual(409, st, body)
        self.assertEqual("result_locked", body["code"])
        self.assertEqual("Did the work", self.repo.get_result("run-1")["result"]["summary"])


class TestExactlyOnce(ServeCase):
    def _setup_done_record(self):
        self.repo.upsert_objective(objective("mara/O1", done_tier="file"))
        self.repo.upsert_attempt(attempt())
        self.store_result(agent_result(
            leftovers=[{"title": "Leftover one"}]))
        self.repo.upsert_claim({"key": "key-1", "leader": "mara", "objective_id": "mara/O1",
                                "attempt_id": "mara/O1/A1", "run": "run-1", "version": 1})

    def test_record_replayed_five_times(self):
        self._setup_done_record()
        for _i in range(5):
            st, body = self.post_obj("record", {"source": "run-1",
                                                "probes": [{"file_exists": True}]})
            self.assertEqual(200, st, body)
        auto = [l for l in self.evidence() if "automated run-1:" in l]
        grade = [l for l in self.evidence() if l.startswith("done check ")]
        self.assertEqual(1, len(auto), auto)
        self.assertEqual(1, len(grade), grade)
        self.assertEqual(1, len(self.children()))
        # same idempotency key replay adds nothing either
        st1, b1 = self.post_obj("record", {"source": "run-1",
                                           "probes": [{"file_exists": True}]},
                                headers={"Idempotency-Key": "same-key-1",
                                         "If-Match": "1"})
        self.assertEqual(1, len([l for l in self.evidence() if "automated run-1:" in l]))

    def test_run_end_replayed_five_times(self):
        for _i in range(5):
            st, body = self.post_obj("run-end", {"run": "run-1", "state": "complete"})
            self.assertEqual(200, st, body)
        lines = [l for l in self.evidence() if "run-end run-1:" in l]
        self.assertEqual(1, len(lines))
        types = [e["type"] for e in self.repo.list_events()]
        self.assertEqual(1, types.count("objective.run_end"))

    def test_twenty_concurrent_records_commit_once(self):
        self._setup_done_record()
        # HTTP level: optimistic If-Match lets one win and the rest
        # answer 412; the committed state must still be exactly once.
        version = self.repo.get_objective("mara/O1")["version"]
        results = []

        def worker(i):
            for _try in range(3):
                try:
                    st, body = req(self.port, "POST", "/v1/leaders/mara/objectives/mara/O1/record",
                                   {"source": "run-1", "probes": [{"file_exists": True}]},
                                   token=WRITE,
                                   headers={"Idempotency-Key": f"conc-{i}", "If-Match": str(version)})
                    results.append(st)
                    return
                except Exception:
                    continue
            results.append(599)

        threads = [threading.Thread(target=worker, args=(i,)) for i in range(20)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        self.assertTrue(all(s in (200, 412) for s in results), results)
        self.assertIn(200, results)
        auto = [l for l in self.evidence() if "automated run-1:" in l]
        grade = [l for l in self.evidence() if l.startswith("done check ")]
        self.assertEqual(1, len(auto), auto)
        self.assertEqual(1, len(grade), grade)
        self.assertEqual(1, len(self.children()))

    def test_twenty_concurrent_records_retry_commit_once(self):
        # Twenty concurrent records over HTTP, each retrying on a
        # version conflict with the fresh If-Match: every thread
        # eventually succeeds (replay repairs state) and the commit
        # still happens exactly once. (Previously this called the
        # settle handler directly; the HTTP surface is used so the
        # test fails by assertion, not import, at base.)
        self._setup_done_record()
        outcomes = []

        def worker(i):
            for attempt_no in range(50):
                try:
                    ver = self.repo.get_objective("mara/O1")["version"]
                    st, _body = req(self.port, "POST", "/v1/leaders/mara/objectives/mara/O1/record",
                                    {"source": "run-1", "probes": [{"file_exists": True}]},
                                    token=WRITE,
                                    headers={"Idempotency-Key": f"conc-retry-{i}-{attempt_no}",
                                             "If-Match": str(ver)})
                except Exception:
                    continue
                if st == 412:
                    continue
                outcomes.append(st)
                return
            outcomes.append(412)

        threads = [threading.Thread(target=worker, args=(i,)) for i in range(20)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        self.assertEqual([200] * 20, sorted(outcomes), outcomes)
        auto = [l for l in self.evidence() if "automated run-1:" in l]
        grade = [l for l in self.evidence() if l.startswith("done check ")]
        self.assertEqual(1, len(auto), auto)
        self.assertEqual(1, len(grade), grade)
        self.assertEqual(1, len(self.children()))


class TestAtomicity(ServeCase):
    repo_factory = FailOnceRepo

    def test_failure_after_child_creation_rolls_back_then_retry(self):
        self.repo.upsert_objective(objective("mara/O1", done_tier="file"))
        self.repo.upsert_attempt(attempt())
        self.store_result(agent_result(leftovers=[{"title": "Leftover one"}]))
        before_version = self.repo.get_objective("mara/O1")["version"]
        before_events = self.repo.list_events()
        before_revision = self.repo.revision
        self.repo.armed = True
        self.repo.target_id = "mara/O1"
        st, body = self.post_obj("record", {"source": "run-1",
                                            "probes": [{"file_exists": True}]})
        self.assertEqual(503, st, body)
        self.assertEqual([], self.children())
        self.assertEqual([], self.evidence())
        obj = self.repo.get_objective("mara/O1")
        self.assertEqual("active", obj["status"])
        self.assertEqual(before_version, obj["version"])
        self.assertEqual(before_events, self.repo.list_events())
        self.assertEqual(before_revision, self.repo.revision)
        # retry commits everything once
        st, body = self.post_obj("record", {"source": "run-1",
                                            "probes": [{"file_exists": True}]})
        self.assertEqual(200, st, body)
        self.assertEqual(1, len(self.children()))
        self.assertEqual(1, len([l for l in self.evidence() if "automated run-1:" in l]))
        events = self.repo.list_events()[len(before_events):]
        self.assertGreaterEqual(len(events), 2)
        self.assertEqual(events[1:], self.repo.list_events(after=events[0]["seq"]))


class TestSQLiteAtomicity(TestAtomicity):
    @classmethod
    def repo_factory(cls):
        from quest_service.sqlite_repository import SQLiteRepository

        class FailOnceSQLite(FailOnceMixin, SQLiteRepository):
            pass

        repo = FailOnceSQLite(":memory:")
        cls.addClassCleanup(repo.close)
        return repo


class TestClaimsEndWithRunFake(ServeCase):
    """Claim release proven through the fake claim endpoint."""
    mode = "fake"

    def test_claim_after_run_end_and_after_closing_record(self):
        self.repo.upsert_objective(objective("jin/O1"))
        self.repo.upsert_claim({"key": "shared-key", "leader": "mara",
                                "objective_id": "mara/O1", "attempt_id": "mara/O1/A1",
                                "run": "run-1", "version": 1})
        # another leader cannot claim while held
        st, body = self.post_obj("claim", {"key": "shared-key"}, oid="jin/O1",
                                 token=JINWRITE)
        self.assertIn(st, (403, 409), body)
        # run-end releases
        st, body = self.post_obj("run-end", {"run": "run-1", "state": "complete"})
        self.assertEqual(200, st, body)
        st, body = self.post_obj("claim", {"key": "shared-key"}, oid="jin/O1",
                                 token=JINWRITE)
        self.assertEqual(200, st, body)
        # closing record releases the run's claims too
        self.repo.upsert_claim({"key": "shared-key-2", "leader": "mara",
                                "objective_id": "mara/O1", "attempt_id": "mara/O1/A1",
                                "run": "run-1", "version": 1})
        self.store_result(agent_result())
        st, body = self.post_obj("record", {"source": "run-1"})
        self.assertEqual(200, st, body)
        self.assertIsNone(self.repo.get_claim("shared-key-2"))


class TestOfflineCheck(unittest.TestCase):
    def run_check(self, payload):
        env = dict(os.environ)
        env["PYTHONPATH"] = str(ROOT / "src")
        env.pop("QUEST_SERVICE_URL", None)
        return subprocess.run(
            [sys.executable, "-m", "quest_service.cli", "quest", "result", "submit", "--check"],
            input=json.dumps(payload), capture_output=True, text=True, env=env, cwd=str(ROOT))

    def test_entry_errors_offline_without_service(self):
        payload = agent_result(
            verified=[{"claim": "tests pass", "failed_first": "red build",
                       "passes_now": "green build"}],
            unverified=[{"claim": "visual check", "because": "no"}])
        p = self.run_check(payload)
        self.assertNotEqual(0, p.returncode, p.stdout + p.stderr)
        self.assertIn("/unverified/0/because", p.stdout + p.stderr)

    def test_valid_with_entries_offline(self):
        payload = agent_result(
            verified=[{"claim": "tests pass", "failed_first": "red build",
                       "passes_now": "green build"}])
        p = self.run_check(payload)
        self.assertEqual(0, p.returncode, p.stdout + p.stderr)


if __name__ == "__main__":
    unittest.main()

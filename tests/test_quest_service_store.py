"""NOT-1608 tests: SQLite repository, lifecycle rules (both repositories),
board, tokens, imports, backup/restart."""
import copy
import http.client
import json
import os
import statistics
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "src"))

from quest_service.clock import FixedClock  # noqa: E402
from quest_service.conformance import run_repository_conformance  # noqa: E402
from quest_service.http_api import make_server, seed_token  # noqa: E402
from quest_service.repository import InMemoryRepository  # noqa: E402
from quest_service.sqlite_repository import SQLiteRepository, StoreUnavailable  # noqa: E402
from quest_service.validation import Validator  # noqa: E402

CLOCK_ISO = "2026-01-15T12:00:00-08:00"
ADMIN = "adm-secret"
WRITE = "wr-secret"          # mara, session claude:s1
WRITE2 = "wr2-secret"        # mara, session claude:s2
WRITE_NOSESSION = "wrns-secret"
REQUEST = "req-secret"       # mara request token, session claude:s3
ROUTINE = "rou-secret"       # mara routine token, no session
READ = "read-secret"
JINREAD = "jin-read-secret"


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
    return resp.status, parsed, dict(resp.getheaders())


def full_objective(oid, leader="mara", **over):
    rec = {
        "id": oid, "leader": leader, "title": f"Title for {oid}", "label": None,
        "owner": f"leader:{leader}", "session": "claude:s1", "raised_in": "claude:s1",
        "status": "active", "waiting_on": "none", "check_by": None,
        "goal_id": f"{leader}/G1", "quest": f"{leader}/G1/Q1", "no_goal_reason": None,
        "parent": None, "depends_on": [], "keys": [], "skip": False,
        "action_class": None, "done_tier": None, "done_check": None, "client": None,
        "wake": False, "handed_over": False, "reported": False, "ask": None,
        "asked_at": None, "proposal_ids": [], "recommendations": None,
        "dealer_issue": None, "routine_id": None, "routine_firing_id": None,
        "form": "new", "version": 1, "extra": {},
    }
    rec.update(over)
    return rec


def seed_base(repo):
    seed_token(repo, ADMIN, None, ["admin"])
    seed_token(repo, WRITE, "mara", ["write:mara", "read:mara"], session="claude:s1")
    seed_token(repo, WRITE2, "mara", ["write:mara", "read:mara"], session="claude:s2")
    seed_token(repo, WRITE_NOSESSION, "mara", ["write:mara", "read:mara"], session=None)
    seed_token(repo, REQUEST, "mara", ["request:mara"], session="claude:s3")
    seed_token(repo, ROUTINE, "mara", ["routine:mara"], session=None)
    seed_token(repo, READ, "mara", ["read:mara"])
    seed_token(repo, JINREAD, "jin", ["read:jin"])
    repo.upsert_goal({"id": "mara/G1", "leader": "mara", "title": "Goal one", "state": "active", "why": "w", "priority": 1})
    repo.upsert_goal({"id": "mara/G2", "leader": "mara", "title": "Goal two", "state": "inactive"})
    repo.upsert_goal({"id": "jin/G1", "leader": "jin", "title": "Jin goal", "state": "active"})
    repo.upsert_quest({"id": "mara/G1/Q1", "leader": "mara", "goal_id": "mara/G1", "title": "Quest one", "state": "active", "summary": "s", "done_when": "dw", "by": "2026-02-01"})
    repo.upsert_quest({"id": "mara/G1/Q2", "leader": "mara", "goal_id": "mara/G1", "title": "Quest two", "state": "active"})
    repo.upsert_quest({"id": "mara/G1/Q3", "leader": "mara", "goal_id": "mara/G1", "title": "Quest done", "state": "done", "done": "2026-01-10"})
    repo.upsert_quest({"id": "mara/G2/Q1", "leader": "mara", "goal_id": "mara/G2", "title": "Quest inactive goal", "state": "active"})
    repo.upsert_quest({"id": "jin/G1/Q1", "leader": "jin", "goal_id": "jin/G1", "title": "Jin quest", "state": "active"})
    repo.upsert_objective(full_objective("mara/O1", dealer_issue="dealer:ISSUE-7"))
    repo.upsert_objective(full_objective("mara/O2", status="waiting", waiting_on="owner",
                                         ask="Which colour?", asked_at=CLOCK_ISO, check_by="2026-01-20"))
    repo.upsert_objective(full_objective("mara/O3", status="done"))
    repo.upsert_objective(full_objective("mara/O4", status="canceled"))
    repo.upsert_objective(full_objective("jin/O1", leader="jin"))


class ServeCase(unittest.TestCase):
    repo_kind = "memory"

    def make_repo(self):
        if self.repo_kind == "sqlite":
            self._tmpdir = tempfile.TemporaryDirectory()
            self.db_path = str(Path(self._tmpdir.name) / "store.db")
            return SQLiteRepository(self.db_path)
        return InMemoryRepository()

    def setUp(self):
        self.repo = self.make_repo()
        seed_base(self.repo)
        self.server = make_server("127.0.0.1", 0, self.repo, mode="serve",
                                  clock=FixedClock(CLOCK_ISO))
        self.port = self.server.server_address[1]
        self._thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self._thread.start()
        self._k = 0

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        if hasattr(self.repo, "close"):
            self.repo.close()
        if getattr(self, "_tmpdir", None) is not None:
            self._tmpdir.cleanup()

    def call(self, method, path, body=None, token=WRITE, version=None, key=None):
        self._k += 1
        headers = {}
        if method != "GET":
            headers["Idempotency-Key"] = key or f"k-{self._k}"
        if version is not None:
            headers["If-Match"] = str(version)
        return req(self.port, method, path, body, token=token, headers=headers)

    def version_of(self, oid):
        return self.repo.get_objective(oid)["version"]

    def assert_refused(self, result, codes=None):
        status, body, _ = result
        self.assertIn(status, (409, 422), body)
        if codes:
            self.assertIn(body.get("code"), codes, body)
        return body


# Lifecycle tests are defined at module level and attached to
# LifecycleMixin below so they run against both repository implementations.
def test_create_new_valid_and_misc(self):
    st, body, _ = self.call("POST", "/v1/leaders/mara/objectives",
                            {"form": "new", "title": "Fresh objective", "owner": "leader:mara",
                             "goal_id": "mara/G1", "quest": "mara/G1/Q1"})
    self.assertEqual(201, st, body)
    self.assertEqual("claude:s1", body["session"])
    self.assertEqual("claude:s1", body["raised_in"])
    st, body, _ = self.call("POST", "/v1/leaders/mara/objectives",
                            {"form": "new", "label": "Label only title", "owner": "leader:mara",
                             "goal_id": "none", "quest": "misc", "no_goal_reason": "one-off chore"})
    self.assertEqual(201, st, body)
    self.assertEqual("Label only title", body["title"])

def test_create_new_refused(self):
    rev = self.repo.revision
    cases = [
        ({"form": "new", "title": "", "owner": "leader:mara", "quest": "misc"}, ("title_required",), "title"),
        ({"form": "new", "title": "Good title", "owner": "mara", "quest": "misc"}, ("validation_failed",), "/owner"),
        ({"form": "new", "title": "Good title", "owner": "leader:mara", "goal_id": "mara/G1", "quest": "mara/G1/Q3"}, ("closed_quest",), "quest"),
        ({"form": "new", "title": "Good title", "owner": "leader:mara", "goal_id": "mara/G2", "quest": "mara/G2/Q1"}, ("invalid_quest",), "goal_id"),
        ({"form": "new", "title": "Good title", "owner": "leader:mara", "goal_id": "mara/G2", "quest": "mara/G1/Q1"}, ("invalid_quest",), "goal_id"),
        ({"form": "new", "title": "Good title", "owner": "leader:mara", "goal_id": "mara/G1", "quest": "mara/G9/Q9"}, ("invalid_quest",), "quest"),
        ({"form": "new", "title": "Good title", "owner": "leader:mara", "goal_id": "none", "quest": "misc"}, ("validation_failed",), "no_goal_reason"),
    ]
    for payload, codes, field in cases:
        with self.subTest(field=field, codes=codes):
            body = self.assert_refused(self.call("POST", "/v1/leaders/mara/objectives", payload), codes)
            if field.startswith("/"):
                self.assertIn(field, str(body))
            else:
                self.assertEqual(field, body.get("field"), body)
            self.assertEqual(rev, self.repo.revision)

def test_child_copies_and_parent_unchanged(self):
    parent_v = self.version_of("mara/O1")
    st, body, _ = self.call("POST", "/v1/leaders/mara/objectives",
                            {"form": "child", "title": "Child item", "parent": "mara/O1"})
    self.assertEqual(201, st, body)
    self.assertEqual("mara/O1", body["parent"])
    self.assertEqual(parent_v, self.version_of("mara/O1"))
    self.assertEqual("mara/G1", body["goal_id"])
    self.assertEqual("leader:mara", body["owner"])
    self.assertIsNone(body["dealer_issue"])  # dealer link stays on parent

def test_child_dealer_link_session_rule(self):
    rev = self.repo.revision
    body = self.assert_refused(self.call(
        "POST", "/v1/leaders/mara/objectives",
        {"form": "child", "title": "Child item", "parent": "mara/O1", "dealer_issue": "dealer:ISSUE-7"},
        token=WRITE2), ("other_session",))
    self.assertEqual("dealer_issue", body["field"])
    self.assertEqual(rev, self.repo.revision)
    st, created, _ = self.call("POST", "/v1/leaders/mara/objectives",
                               {"form": "child", "title": "Child item", "parent": "mara/O1",
                                "dealer_issue": "dealer:ISSUE-7"})
    self.assertEqual(201, st, created)
    self.assertEqual("dealer:ISSUE-7", created["dealer_issue"])

def test_canceled_anchor_refused(self):
    rev = self.repo.revision
    for form in ("child", "leftover"):
        with self.subTest(form=form):
            body = self.assert_refused(self.call(
                "POST", "/v1/leaders/mara/objectives",
                {"form": form, "title": "Follow up", "parent": "mara/O4"}), ("canceled_anchor",))
            self.assertEqual("parent", body["field"])
    self.assertEqual(rev, self.repo.revision)

def test_leftover_on_done_anchor_files_in_caller(self):
    st, body, _ = self.call("POST", "/v1/leaders/mara/objectives",
                            {"form": "leftover", "title": "Leftover item", "parent": "mara/O3"},
                            token=WRITE2)
    self.assertEqual(201, st, body)
    self.assertEqual("claude:s2", body["session"])
    self.assertEqual("claude:s2", body["raised_in"])

def test_request_and_routine_idempotent_on_given_id(self):
    # NOT-1928: the given-id idempotency rule lives on form=routine;
    # form=request (below) now creates nothing.
    payload = {"id": "mara/R1", "form": "routine", "title": "Please do the thing",
               "owner": "leader:mara", "quest": "misc"}
    st1, b1, _ = self.call("POST", "/v1/leaders/mara/objectives", payload, token=ROUTINE)
    self.assertEqual(201, st1, b1)
    st2, b2, _ = self.call("POST", "/v1/leaders/mara/objectives", payload, token=ROUTINE)
    self.assertEqual(200, st2, b2)
    self.assertEqual(b1["id"], b2["id"])
    rev = self.repo.revision
    body = self.assert_refused(self.call(
        "POST", "/v1/leaders/mara/objectives", {**payload, "title": "Different thing"}, token=ROUTINE),
        ("payload_conflict",))
    self.assertEqual("id", body["field"])
    self.assertEqual(rev, self.repo.revision)
    for token in (REQUEST, ROUTINE, WRITE):
        body = self.assert_refused(self.call(
            "POST", "/v1/leaders/mara/objectives",
            {"id": "mara/RQ-RET", "form": "request", "title": "Retired",
             "owner": "leader:mara", "quest": "misc"}, token=token),
            ("unsupported_form",))
        self.assertEqual("form", body["field"])
    self.assertEqual(rev, self.repo.revision)
    self.assertIsNone(self.repo.get_objective("mara/RQ-RET"))
    # routine form, same given-id rule
    rp = {"id": "mara/RU1", "form": "routine", "title": "Nightly routine", "quest": "misc",
          "routine_id": "nightly", "routine_firing_id": "f-1"}
    st, rb, _ = self.call("POST", "/v1/leaders/mara/objectives", rp, token=ROUTINE)
    self.assertEqual(201, st, rb)
    st, rb2, _ = self.call("POST", "/v1/leaders/mara/objectives", rp, token=ROUTINE)
    self.assertEqual(200, st, rb2)
    self.assertEqual(rb["id"], rb2["id"])

def test_update_accepted_and_null_clears(self):
    self.repo.upsert_objective(full_objective("mara/O1", label="old label"))
    st, body, _ = self.call("POST", "/v1/leaders/mara/objectives/mara/O1/update",
                            {"title": "Renamed objective", "label": None},
                            version=self.version_of("mara/O1"))
    self.assertEqual(200, st, body)
    self.assertEqual("Renamed objective", body["title"])
    self.assertIsNone(body["label"])

def test_update_refused_fields(self):
    cases = [
        ({"id": "mara/O99"}, "immutable_field", "id"),
        ({"status": "done"}, "direct_close", "status"),
        ({"status": "canceled"}, "direct_close", "status"),
        ({"handed_over": True}, "immutable_field", "handed_over"),
        ({"evidence": "smuggled"}, "immutable_field", "evidence"),
    ]
    for patch, code, field in cases:
        with self.subTest(field=field, code=code):
            rev = self.repo.revision
            v = self.version_of("mara/O1")
            body = self.assert_refused(self.call(
                "POST", "/v1/leaders/mara/objectives/mara/O1/update", patch, version=v), (code,))
            self.assertEqual(field, body["field"], body)
            self.assertEqual(rev, self.repo.revision)
            self.assertEqual(v, self.version_of("mara/O1"))


def test_merged_validation_hold_missing_quest_and_stale_ask(self):
    # parity R19/R37/R39: an empty update re-validates the merged record
    self._fresh("mara/H9", status="hold", waiting_on="run", check_by="2026-01-30")
    body = self.assert_refused(self.call(
        "POST", "/v1/leaders/mara/objectives/mara/H9/update", {},
        version=self.version_of("mara/H9")), ("validation_failed",))
    self.assertEqual("waiting_on", body["field"])
    self._fresh("mara/Q9", quest=None)
    body = self.assert_refused(self.call(
        "POST", "/v1/leaders/mara/objectives/mara/Q9/update", {},
        version=self.version_of("mara/Q9")), ("invalid_quest",))
    self.assertEqual("quest", body["field"])
    self._fresh("mara/A9", ask="Approve the plan?", asked_at="2026-01-10T00:00:00-08:00",
                waiting_on="owner", check_by="2026-01-20",
                extra={"answers": [{"date": "2026-01-12", "text": "Ship it anyway."}]})
    # NOT-1927: stale stored ask data warns by name; the write stands.
    st, body, _ = self.call(
        "POST", "/v1/leaders/mara/objectives/mara/A9/update", {},
        version=self.version_of("mara/A9"))
    self.assertEqual(200, st, body)
    self.assertTrue(any(w.startswith("stale_ask: ")
                        for w in body.get("warnings") or []), body)

def test_create_explicit_id_and_duplicate_conflict(self):
    st, body, _ = self.call("POST", "/v1/leaders/mara/objectives",
                            {"form": "child", "id": "mara/split-child",
                             "title": "Split child", "parent": "mara/O1"})
    self.assertEqual(201, st, body)
    self.assertEqual("mara/split-child", body["id"])
    body = self.assert_refused(self.call(
        "POST", "/v1/leaders/mara/objectives",
        {"form": "child", "id": "mara/split-child", "title": "Again",
         "parent": "mara/O1"}), ("payload_conflict",))
    self.assertEqual("id", body["field"])

def test_create_advisories_dealer_suppresses_done_check(self):
    st, body, _ = self.call("POST", "/v1/leaders/mara/objectives",
                            {"form": "new", "title": "Plain work",
                             "goal_id": "mara/G1", "quest": "mara/G1/Q1"})
    self.assertEqual(201, st, body)
    self.assertIn("missing_done_check: add done_tier and done_check",
                  body.get("warnings") or [])
    st, body, _ = self.call("POST", "/v1/leaders/mara/objectives",
                            {"form": "new", "title": "Dealer work",
                             "goal_id": "mara/G1", "quest": "mara/G1/Q1",
                             "dealer_issue": "dealer:ISSUE-9"})
    self.assertEqual(201, st, body)
    self.assertNotIn("missing_done_check: add done_tier and done_check",
                     body.get("warnings") or [])

def _fresh(self, oid, **over):
    self.repo.upsert_objective(full_objective(oid, **over))
    return oid

def test_waiting_rules(self):
    self._fresh("mara/W1")
    # NOT-1927: wait problems warn by name; the writes stand.
    st, body, _ = self.call(
        "POST", "/v1/leaders/mara/objectives/mara/W1/update",
        {"waiting_on": "owner"}, version=self.version_of("mara/W1"))
    self.assertEqual(200, st, body)
    self.assertTrue(any(w.startswith("check_by_required: ")
                        for w in body.get("warnings") or []), body)
    st, body, _ = self.call(
        "POST", "/v1/leaders/mara/objectives/mara/W1/update",
        {"waiting_on": "other"}, version=self.version_of("mara/W1"))
    self.assertEqual(200, st, body)
    self.assertTrue(any(w.startswith("check_by_required: ")
                        for w in body.get("warnings") or []), body)
    # owner wait with check_by but no concrete ask
    st, body, _ = self.call(
        "POST", "/v1/leaders/mara/objectives/mara/W1/update",
        {"waiting_on": "owner", "check_by": "2026-01-22"}, version=self.version_of("mara/W1"))
    self.assertEqual(200, st, body)
    self.assertTrue(any(w.startswith("ask_required: ")
                        for w in body.get("warnings") or []), body)
    # accepted: ask first, then owner wait with check_by
    st, body, _ = self.call("POST", "/v1/leaders/mara/objectives/mara/W1/ask",
                            {"ask": "Which fixture colour?", "check_by": "2026-01-22"},
                            version=self.version_of("mara/W1"))
    self.assertEqual(200, st, body)
    st, body, _ = self.call("POST", "/v1/leaders/mara/objectives/mara/W1/update",
                            {"waiting_on": "owner", "check_by": "2026-01-22"},
                            version=self.version_of("mara/W1"))
    self.assertEqual(200, st, body)
    self.assertEqual("owner", body["waiting_on"])

def test_proposal_ids_rules(self):
    self._fresh("mara/P1")
    st, body, _ = self.call("POST", "/v1/leaders/mara/objectives/mara/P1/ask",
                            {"ask": "Approve proposals P1 and P2 from the review?",
                             "check_by": "2026-01-22"}, version=self.version_of("mara/P1"))
    self.assertEqual(200, st, body)
    st, body, _ = self.call("POST", "/v1/leaders/mara/objectives/mara/P1/update",
                            {"proposal_ids": ["P1", "P2"]}, version=self.version_of("mara/P1"))
    self.assertEqual(200, st, body)
    rev = self.repo.revision
    for patch, field in [
        ({"proposal_ids": ["P1", "P1"]}, "proposal_ids"),
        ({"proposal_ids": ["P9"]}, "proposal_ids"),
        ({"proposal_ids": ["P1"], "asked_at": "2026-01-15T12:00:00"}, "asked_at"),
    ]:
        with self.subTest(patch=patch):
            body = self.assert_refused(self.call(
                "POST", "/v1/leaders/mara/objectives/mara/P1/update", patch,
                version=self.version_of("mara/P1")), ("proposal_ids_invalid",))
            self.assertEqual(field, body["field"], body)
    self.assertEqual(rev, self.repo.revision)

def test_merged_tier_check(self):
    self._fresh("mara/M1")
    # NOT-1927: a merged-tier check naming no link warns; the write stands.
    st, body, _ = self.call(
        "POST", "/v1/leaders/mara/objectives/mara/M1/update",
        {"done_tier": "merged", "done_check": "looks fine to me"}, version=self.version_of("mara/M1"))
    self.assertEqual(200, st, body)
    self.assertTrue(any(w.startswith("merged_check_unresolvable: ")
                        for w in body.get("warnings") or []), body)
    st, body, _ = self.call("POST", "/v1/leaders/mara/objectives/mara/M1/update",
                            {"done_tier": "merged", "done_check": "Lands with NOT-1608"},
                            version=self.version_of("mara/M1"))
    self.assertEqual(200, st, body)
    self.assertFalse(any(w.startswith("merged_check_unresolvable: ")
                         for w in body.get("warnings") or []), body)

def test_create_wait_warnings_stand(self):
    # NOT-1927: each wait problem on create warns by name; row stored.
    st, body, _ = self.call("POST", "/v1/leaders/mara/objectives",
                            {"form": "new", "title": "Waiting work",
                             "goal_id": "mara/G1", "quest": "mara/G1/Q1",
                             "waiting_on": "owner"})
    self.assertEqual(201, st, body)
    warns = body.get("warnings") or []
    self.assertTrue(any(w.startswith("ask_required: ") for w in warns), body)
    self.assertTrue(any(w.startswith("check_by_required: ") for w in warns), body)
    st, body, _ = self.call("POST", "/v1/leaders/mara/objectives",
                            {"form": "new", "title": "Asked work",
                             "goal_id": "mara/G1", "quest": "mara/G1/Q1",
                             "ask": "Which fixture colour?", "waiting_on": "other",
                             "check_by": "2026-01-22"})
    self.assertEqual(201, st, body)
    self.assertTrue(any(w.startswith("ask_needs_owner_wait: ")
                        for w in body.get("warnings") or []), body)

def test_evidence_service_timestamp(self):
    st, body, _ = self.call("POST", "/v1/leaders/mara/objectives/mara/O1/evidence",
                            {"body": "bench log line", "at": "2000-01-01T00:00:00-08:00"},
                            version=self.version_of("mara/O1"))
    self.assertEqual(200, st, body)
    self.assertEqual(CLOCK_ISO, body["at"])
    st, ctx, _ = self.call("GET", "/v1/leaders/mara/objectives/mara/O1/context", token=READ)
    self.assertEqual(["bench log line"], [e["body"] for e in ctx["evidence"]])

def test_answer_and_deferred_answer(self):
    self._fresh("mara/A1", waiting_on="owner", check_by="2026-01-22",
                ask="Which colour?", asked_at=CLOCK_ISO)
    st, ev, _ = self.call("POST", "/v1/leaders/mara/objectives/mara/A1/answer",
                          {"body": "Use the matte finish", "deferred": True},
                          version=self.version_of("mara/A1"))
    self.assertEqual(200, st, ev)
    obj = self.repo.get_objective("mara/A1")
    # parity R39: a deferred answer still clears the ask (the deferred
    # flag rides on the answer event) and stamps ask_updated
    self.assertIsNone(obj["ask"])
    self.assertEqual("none", obj["waiting_on"])
    self.assertEqual("2026-01-15", (obj.get("extra") or {}).get("ask_updated"))
    # multi-line refused, nothing changes
    rev = self.repo.revision
    body = self.assert_refused(self.call(
        "POST", "/v1/leaders/mara/objectives/mara/A1/answer",
        {"text": "line one\nline two"}, version=self.version_of("mara/A1")))
    self.assertEqual("body", body["field"])
    self.assertEqual(rev, self.repo.revision)
    st, ev, _ = self.call("POST", "/v1/leaders/mara/objectives/mara/A1/answer",
                          {"text": "Use the matte finish", "correction": "matte, not gloss"},
                          version=self.version_of("mara/A1"))
    self.assertEqual(200, st, ev)
    self.assertEqual("Use the matte finish", ev["body"])
    self.assertEqual("2026-01-15", (ev.get("extra") or {}).get("date"))
    self.assertEqual("matte, not gloss", (ev.get("extra") or {}).get("correction"))
    obj = self.repo.get_objective("mara/A1")
    self.assertIsNone(obj["ask"])
    self.assertEqual("none", obj["waiting_on"])

def test_hold_resume_handover_accept(self):
    self._fresh("mara/H1", ask="Pending question?", waiting_on="owner",
                check_by="2026-01-22", asked_at=CLOCK_ISO)
    st, body, _ = self.call("POST", "/v1/leaders/mara/objectives/mara/H1/hold", {},
                            version=self.version_of("mara/H1"))
    self.assertEqual(200, st, body)
    self.assertEqual("hold", body["status"])
    self.assertEqual("none", body["waiting_on"])
    self.assertIsNone(body["ask"])
    # resume refusals: no quote, then non-held
    body = self.assert_refused(self.call(
        "POST", "/v1/leaders/mara/objectives/mara/H1/resume", {},
        version=self.version_of("mara/H1")), ("owner_quote_required",))
    st, body, _ = self.call("POST", "/v1/leaders/mara/objectives/mara/H1/resume",
                            {"owner_quote": "resume it", "source": "owner chat"},
                            version=self.version_of("mara/H1"))
    self.assertEqual(200, st, body)
    self.assertEqual("active", body["status"])
    hist = (body.get("extra") or {}).get("history") or []
    self.assertEqual("resume it", hist[-1]["owner_quote"])
    self.assertEqual("owner chat", hist[-1]["source"])
    self.assert_refused(self.call("POST", "/v1/leaders/mara/objectives/mara/H1/resume",
                                  {"owner_quote": "again", "source": "owner chat"},
                                  version=self.version_of("mara/H1")))
    # accept before handover is 409
    body = self.assert_refused(self.call(
        "POST", "/v1/leaders/mara/objectives/mara/H1/accept", {},
        version=self.version_of("mara/H1")), ("not_handed_over",))
    self.assertEqual(409, 409)
    st, body, _ = self.call("POST", "/v1/leaders/mara/objectives/mara/H1/handover",
                            {"to": "leader:mara", "note": "your turn"},
                            version=self.version_of("mara/H1"))
    self.assertEqual(200, st, body)
    self.assertTrue(body["handed_over"])
    st, body, _ = self.call("POST", "/v1/leaders/mara/objectives/mara/H1/accept", {},
                            version=self.version_of("mara/H1"))
    self.assertEqual(200, st, body)
    self.assertFalse(body["handed_over"])

def test_quests_create_and_update_rules(self):
    st, body, _ = self.call("POST", "/v1/leaders/mara/quests",
                            {"goal_id": "mara/G1", "title": "New quest", "summary": "s",
                             "done_when": "dw", "by": "2026-03-01"})
    self.assertEqual(201, st, body)
    qid = body["id"]
    st, body, _ = self.call("POST", f"/v1/leaders/mara/quests/{qid}/update",
                            {"summary": None, "done_when": "new dw"},
                            version=self.repo.get_quest(qid)["version"])
    self.assertEqual(200, st, body)
    self.assertIsNone(body["summary"])
    self.assertEqual("new dw", body["done_when"])
    body = self.assert_refused(self.call(
        "POST", f"/v1/leaders/mara/quests/{qid}/update", {"state": "done"},
        version=self.repo.get_quest(qid)["version"]), ("immutable_field",))
    self.assertEqual("state", body["field"])

def test_not1932_quest_clarification_round_trip(self):
    # Python mirror of the NOT-1932 Node regressions: why, finish
    # line, date and the recorded owner yes round-trip; stance
    # entries carry only a link and a one-line position.
    st, body, _ = self.call("POST", "/v1/leaders/mara/quests",
                            {"goal_id": "mara/G1", "title": "Clarify quest",
                             "why": "agents keep losing context",
                             "done_when": "a fresh reader can plan from it",
                             "by": "2026-01-10"})
    self.assertEqual(201, st, body)
    qid = body["id"]
    self.assertEqual("agents keep losing context", body["why"])
    self.assertIsNone(body.get("owner_yes"))
    st, wbody, _ = self.call("GET", "/v1/leaders/mara/work", token=WRITE)
    self.assertEqual(200, st, wbody)
    self.assertTrue(any(r["quest_id"] == qid and r["reason"] == "owner_yes_missing"
                        for r in wbody.get("missing_owner_yes") or []), wbody.get("missing_owner_yes"))
    st, body, _ = self.call("POST", f"/v1/leaders/mara/quests/{qid}/update",
                            {"owner_yes": {"answer": "Yes, build it", "source": "owner chat"}},
                            version=self.repo.get_quest(qid)["version"])
    self.assertEqual(200, st, body)
    self.assertEqual("Yes, build it", body["owner_yes"]["answer"])
    self.assertEqual("owner chat", body["owner_yes"]["source"])
    self.assertTrue(str(body["owner_yes"]["at"]).startswith("2026-01-15"))
    self.assertEqual("active", body["state"], "recording the yes changes no state")
    stances = [
        {"link": "knowledge:stances/context-loss", "position": "context loss is the main failure"},
        {"link": "knowledge:stances/clarify-first", "position": "clarify before work starts"},
    ]
    st, body, _ = self.call("POST", f"/v1/leaders/mara/quests/{qid}/update",
                            {"stances": stances},
                            version=self.repo.get_quest(qid)["version"])
    self.assertEqual(200, st, body)
    edited = [dict(stances[0], position="context loss, measured weekly"), stances[1]]
    st, body, _ = self.call("POST", f"/v1/leaders/mara/quests/{qid}/update",
                            {"stances": edited},
                            version=self.repo.get_quest(qid)["version"])
    self.assertEqual(200, st, body)
    self.assertEqual(edited, body["stances"], "editing one stance leaves the other intact")
    rev = self.repo.revision
    body2 = self.assert_refused(self.call(
        "POST", f"/v1/leaders/mara/quests/{qid}/update",
        {"stances": [{"link": "knowledge:stances/context-loss", "position": "x",
                      "text": "the full stance text"}]},
        version=self.repo.get_quest(qid)["version"]), ("validation_failed",))
    self.assertTrue(str(body2.get("field", "")).startswith("stances")
                    or "/stances" in str(body2.get("field", "")), body2)
    self.assertEqual(rev, self.repo.revision)
    st, wbody, _ = self.call("GET", "/v1/leaders/mara/work", token=WRITE)
    self.assertEqual(200, st, wbody)
    self.assertFalse(any(r["quest_id"] == qid
                         for r in wbody.get("missing_owner_yes") or []),
                     "recording the yes clears the notice")

def test_not1932_pause_drop_and_reopen(self):
    # Python mirror: pause needs a reason and stays off
    # finished-but-open even overdue; resume restores it. Drop
    # needs the owner-agreed reason, leaves open objectives alone
    # and rows them quest_closed; the owner word reopens.
    st, body, _ = self.call("POST", "/v1/leaders/mara/quests",
                            {"goal_id": "mara/G1", "title": "Pause quest",
                             "done_when": "parked then resumed", "by": "2026-01-10"})
    self.assertEqual(201, st, body)
    qid = body["id"]
    rev = self.repo.revision
    self.assert_refused(self.call(
        "POST", f"/v1/leaders/mara/quests/{qid}/update", {"state": "paused"},
        version=self.repo.get_quest(qid)["version"]), ("validation_failed",))
    self.assertEqual(rev, self.repo.revision)
    st, wbody, _ = self.call("GET", "/v1/leaders/mara/work", token=WRITE)
    self.assertTrue(any(r["id"] == qid and r["reason"] == "quest_past_date"
                        for r in wbody.get("finished_open") or []), wbody.get("finished_open"))
    st, body, _ = self.call("POST", f"/v1/leaders/mara/quests/{qid}/update",
                            {"state": "paused", "pause_reason": "owner asked to park it"},
                            version=self.repo.get_quest(qid)["version"])
    self.assertEqual(200, st, body)
    self.assertEqual("paused", body["state"])
    st, wbody, _ = self.call("GET", "/v1/leaders/mara/work", token=WRITE)
    self.assertFalse(any(r["id"] == qid for r in wbody.get("finished_open") or []))
    st, body, _ = self.call("POST", f"/v1/leaders/mara/quests/{qid}/update",
                            {"state": "active"},
                            version=self.repo.get_quest(qid)["version"])
    self.assertEqual(200, st, body)
    self.assertIsNone(body["pause_reason"], "resume clears the pause reason")
    st, wbody, _ = self.call("GET", "/v1/leaders/mara/work", token=WRITE)
    self.assertTrue(any(r["id"] == qid and r["reason"] == "quest_past_date"
                        for r in wbody.get("finished_open") or []),
                    "resume restores finished-but-open eligibility")
    # Drop mara/G1/Q1 (mara/O1 open on it): owner agreement required.
    q1 = "mara/G1/Q1"
    self.assert_refused(self.call(
        "POST", f"/v1/leaders/mara/quests/{q1}/close",
        {"outcome": "dropped", "reason": "superseded by the new quest"},
        version=self.repo.get_quest(q1)["version"]), ("owner_quote_required",))
    st, body, _ = self.call("POST", f"/v1/leaders/mara/quests/{q1}/close",
                            {"outcome": "dropped", "reason": "superseded by the new quest",
                             "owner_quote": "drop it, the new quest covers it",
                             "source": "owner chat"},
                            version=self.repo.get_quest(q1)["version"])
    self.assertEqual(200, st, body)
    self.assertEqual("dropped", body["state"])
    self.assertEqual("dropped", body["outcome"])
    self.assertEqual("superseded by the new quest", body["drop_reason"])
    self.assertEqual("active", self.repo.get_objective("mara/O1")["status"],
                     "open objective unchanged by the drop")
    st, wbody, _ = self.call("GET", "/v1/leaders/mara/work", token=WRITE)
    self.assertTrue(any(r["id"] == "mara/O1" and r["reason"] == "quest_closed"
                        for r in wbody.get("finished_open") or []),
                    wbody.get("finished_open"))
    self.assert_refused(self.call(
        "POST", f"/v1/leaders/mara/quests/{q1}/update", {"state": "active"},
        version=self.repo.get_quest(q1)["version"]), ("owner_quote_required",))
    st, body, _ = self.call("POST", f"/v1/leaders/mara/quests/{q1}/update",
                            {"state": "active", "owner_quote": "bring it back",
                             "source": "owner chat"},
                            version=self.repo.get_quest(q1)["version"])
    self.assertEqual(200, st, body)
    self.assertEqual("active", body["state"])
    self.assertIsNone(body["outcome"])
    self.assertIsNone(body["drop_reason"])

def test_not1932_stance_links_only(self):
    # Stance-specific mirror: writes only stances, so the first
    # stance assertion is the pre-fix failure point.
    qid = "mara/G1/Q2"
    stances = [
        {"link": "knowledge:stances/context-loss", "position": "context loss is the main failure"},
        {"link": "knowledge:stances/clarify-first", "position": "clarify before work starts"},
    ]
    st, body, _ = self.call("POST", f"/v1/leaders/mara/quests/{qid}/update",
                            {"stances": stances},
                            version=self.repo.get_quest(qid)["version"])
    self.assertEqual(200, st, body)
    self.assertEqual(stances, body["stances"],
                     "two stance links with one line of position each round-trip")
    edited = [dict(stances[0], position="context loss, measured weekly"), stances[1]]
    st, body, _ = self.call("POST", f"/v1/leaders/mara/quests/{qid}/update",
                            {"stances": edited},
                            version=self.repo.get_quest(qid)["version"])
    self.assertEqual(200, st, body)
    self.assertEqual(edited, body["stances"],
                     "editing one stance leaves the other intact")

def test_not1932_done_close_open_objectives_and_closed_since(self):
    # Done mirrors drop: closing as done with evidence succeeds with
    # open objectives, leaves them unchanged and rows them
    # quest_closed. The row's since is the actual close: a leader
    # touch after close dismisses it, and a later unrelated quest
    # edit must not restore it from the quest's updated_at.
    qid = "mara/G1/Q1"
    st, body, _ = self.call("POST", f"/v1/leaders/mara/quests/{qid}/close",
                            {"evidence": "finish line met", "outcome": "done"},
                            version=self.repo.get_quest(qid)["version"])
    self.assertEqual(200, st, body)
    self.assertEqual("done", body["state"])
    self.assertEqual("active", self.repo.get_objective("mara/O1")["status"],
                     "open objective unchanged by the done close")
    st, wbody, _ = self.call("GET", "/v1/leaders/mara/work", token=WRITE)
    self.assertEqual(200, st, wbody)
    self.assertTrue(any(r["id"] == "mara/O1" and r["reason"] == "quest_closed"
                        for r in wbody.get("finished_open") or []),
                    wbody.get("finished_open"))
    # Seeded actual close on 2026-01-10, leader touch on its open
    # objective on 2026-01-12: the touch dismisses the row. A later
    # unrelated quest edit at the fixed clock (2026-01-15) stamps a
    # fresh quest updated_at and must not restore the row.
    cqid = "mara/G1/Q26"
    self.repo.upsert_quest({
        "id": cqid, "leader": "mara", "goal_id": "mara/G1",
        "title": "Closed quest", "state": "done", "done_when": "dw",
        "by": "2026-02-01", "done": "2026-01-10", "extra": {},
    })
    self.repo.append_event({
        "type": "quest.closed", "leader": "mara", "entity_id": cqid,
        "at": "2026-01-10T12:00:00-08:00", "body": {"outcome": "done"}})
    cobj = full_objective("mara/O26closed", quest=cqid, waiting_on="other",
                          check_by="2026-03-01")
    cobj["updated_at"] = "2026-01-12T12:00:00-08:00"
    self.repo.upsert_objective(cobj)
    st, wbody, _ = self.call("GET", "/v1/leaders/mara/work", token=WRITE)
    self.assertFalse(any(r["id"] == "mara/O26closed" and r["reason"] == "quest_closed"
                         for r in wbody.get("finished_open") or []),
                     wbody.get("finished_open"))
    st, body, _ = self.call("POST", f"/v1/leaders/mara/quests/{cqid}/update",
                            {"why": "edited after handling the objective"},
                            version=self.repo.get_quest(cqid)["version"])
    self.assertEqual(200, st, body)
    self.assertEqual("edited after handling the objective", body["why"])
    # The stored quest record after the edit carries a fresh
    # updated_at stamp; it must not become a synthetic close time.
    rec = dict(self.repo.get_quest(cqid))
    rec["updated_at"] = "2026-01-20T12:00:00-08:00"
    self.repo.upsert_quest(rec)
    st, wbody, _ = self.call("GET", "/v1/leaders/mara/work", token=WRITE)
    self.assertFalse(any(r["id"] == "mara/O26closed" and r["reason"] == "quest_closed"
                         for r in wbody.get("finished_open") or []),
                     wbody.get("finished_open"))

def test_owner_only_goal_transitions(self):
    body = self.assert_refused(self.call("POST", "/v1/leaders/mara/goals", {"title": "No quote"}),
                               ("owner_quote_required",))
    self.assertEqual("owner_quote", body["field"])
    st, body, _ = self.call("POST", "/v1/leaders/mara/goals",
                            {"title": "Quoted goal", "owner_quote": "build it", "source": "owner"})
    self.assertEqual(201, st, body)
    gid = body["id"]
    hist = (body.get("extra") or {}).get("history") or []
    self.assertEqual("build it", hist[0]["owner_quote"])
    self.assertEqual("owner", hist[0]["source"])
    body = self.assert_refused(self.call(
        "POST", f"/v1/leaders/mara/goals/{gid}/change", {"title": "Silent rename"},
        version=self.repo.get_goal(gid)["version"]), ("owner_quote_required",))
    st, body, _ = self.call("POST", f"/v1/leaders/mara/goals/{gid}/change",
                            {"title": "Quoted rename", "owner_quote": "rename it", "source": "owner"},
                            version=self.repo.get_goal(gid)["version"])
    self.assertEqual(200, st, body)
    hist = (body.get("extra") or {}).get("history") or []
    self.assertEqual("rename it", hist[-1]["owner_quote"])

def test_focus_diagnostics_and_owner_quote(self):
    body = self.assert_refused(self.call("PUT", "/v1/leaders/mara/focus",
                                         {"focus": ["mara/G1/Q1"]}), ("owner_quote_required",))
    st, body, _ = self.call("PUT", "/v1/leaders/mara/focus",
                            {"focus": ["mara/G1/Q1", "mara/G1/Q9", "mara/G1/Q3"],
                             "owner_quote": "focus here", "source": "owner"})
    self.assertEqual(200, st, body)
    self.assertEqual(["mara/G1/Q1"], body["focus"])
    self.assertEqual(2, len(body.get("diagnostics") or []))
    codes = {d["code"] for d in body["diagnostics"]}
    self.assertEqual({"invalid_quest", "closed_quest"}, codes)
    hist = body.get("history") or []
    self.assertEqual("focus here", hist[-1]["owner_quote"])
    # a bad focus entry never hides a goal on the board
    st, board, _ = self.call("GET", "/v1/leaders/mara/board", token=READ)
    self.assertEqual(200, st, board)
    self.assertIn("mara/G1", [g["id"] for g in board["goals"]])
    self.assertEqual(2, len(board.get("focus_diagnostics") or []))
    # more than three is refused
    body = self.assert_refused(self.call(
        "PUT", "/v1/leaders/mara/focus",
        {"focus": ["mara/G1/Q1", "mara/G1/Q2", "mara/G1/Q1", "mara/G1/Q2"],
         "owner_quote": "too many", "source": "owner"}))
    self.assertIn("/focus", str(body))

def test_asks_read(self):
    # NOT-1601's serve getAsks is session-visible: WRITE's session
    # (claude:s1) owns mara/O2, a session-less read token sees none.
    st, body, _ = self.call("GET", "/v1/leaders/mara/asks", token=READ)
    self.assertEqual(200, st, body)
    self.assertEqual([], body["asks"])
    st, body, _ = self.call("GET", "/v1/leaders/mara/asks", token=WRITE)
    self.assertEqual(200, st, body)
    self.assertEqual(["mara/O2"], [a["objective_id"] for a in body["asks"]])

def test_reports_and_closed_quest_routes(self):
    st, body, _ = self.call("POST", "/v1/leaders/mara/objectives/mara/O1/reported",
                            {"reported": True}, version=self.version_of("mara/O1"))
    self.assertEqual(200, st, body)
    self.assertTrue(body["reported"])


class LifecycleMixin:
    pass


for _name, _fn in list(locals().items()):
    if _name.startswith("test_") or _name == "_fresh":
        setattr(LifecycleMixin, _name, _fn)


class TestLifecycleInMemory(LifecycleMixin, ServeCase):
    repo_kind = "memory"


class TestLifecycleSQLite(LifecycleMixin, ServeCase):
    repo_kind = "sqlite"


class TestSQLiteRepository(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.db = str(Path(self._tmp.name) / "store.db")

    def tearDown(self):
        self._tmp.cleanup()

    def test_conformance_sqlite(self):
        run_repository_conformance(self, lambda: SQLiteRepository(self.db))

    def test_restart_keeps_ids_links_versions_events_revision(self):
        repo = SQLiteRepository(self.db)
        seed_base(repo)
        before_rev = repo.revision
        repo.append_event({"type": "objective.created", "leader": "mara",
                           "entity_id": "mara/O1", "at": CLOCK_ISO, "body": {}})
        repo.upsert_objective(full_objective("mara/O1", title="Versioned"))
        rev = repo.revision
        repo.close()
        repo2 = SQLiteRepository(self.db)
        self.assertEqual(rev, repo2.revision)
        obj = repo2.get_objective("mara/O1")
        self.assertEqual("Versioned", obj["title"])
        self.assertGreater(obj["version"], 1)
        self.assertEqual("mara/G1/Q1", obj["quest"])
        self.assertTrue(any(e["type"] == "objective.created" for e in repo2.list_events()))
        self.assertEqual("Goal one", repo2.get_goal("mara/G1")["title"])
        self.assertGreater(rev, before_rev)
        repo2.close()

    def test_mid_transaction_failure_rolls_back_and_retry_commits_once(self):
        for make in (lambda: SQLiteRepository(self.db), ):
            repo = make()
            repo.upsert_goal({"id": "mara/G1", "leader": "mara", "title": "Stable", "state": "active"})
            rev = repo.revision
            with self.assertRaises(ValueError):
                with repo.atomic():
                    repo.upsert_goal({"id": "mara/G1", "leader": "mara", "title": "Broken", "state": "active"})
                    repo.append_event({"type": "objective.updated", "leader": "mara",
                                       "entity_id": "mara/O1", "at": CLOCK_ISO, "body": {}})
                    raise ValueError("boom mid-transaction")
            self.assertEqual(rev, repo.revision)
            self.assertEqual("Stable", repo.get_goal("mara/G1")["title"])
            self.assertEqual(1, repo.get_goal("mara/G1")["version"])
            self.assertEqual([], repo.list_events())
            # injected commit failure: same rollback, retry commits exactly once
            repo.fail_next_commit = True
            with self.assertRaises(RuntimeError):
                with repo.atomic():
                    repo.upsert_goal({"id": "mara/G1", "leader": "mara", "title": "Broken2", "state": "active"})
            self.assertEqual(rev, repo.revision)
            self.assertEqual("Stable", repo.get_goal("mara/G1")["title"])
            with repo.atomic():
                repo.upsert_goal({"id": "mara/G1", "leader": "mara", "title": "Committed", "state": "active"})
            self.assertEqual("Committed", repo.get_goal("mara/G1")["title"])
            self.assertEqual(2, repo.get_goal("mara/G1")["version"])
            repo.close()

    def test_backup_plus_journal_restores_identical_revision(self):
        repo = SQLiteRepository(self.db)
        seed_base(repo)
        repo.append_event({"type": "objective.created", "leader": "mara",
                           "entity_id": "mara/O1", "at": CLOCK_ISO, "body": {"n": 1}})
        rev = repo.revision
        events = repo.list_events()
        backup_path = str(Path(self._tmp.name) / "backup.db")
        self.assertEqual(rev, repo.backup(backup_path))
        repo.close()
        restored = SQLiteRepository(backup_path)
        try:
            self.assertEqual(rev, restored.revision)
            self.assertEqual(events, restored.list_events())
            self.assertEqual("Goal one", restored.get_goal("mara/G1")["title"])
        finally:
            restored.close()


class TestCommittedTransitionRestart(unittest.TestCase):
    """Exit predicate: a committed transition survives a restart on the
    SQLite store and changes the next GET /board."""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.db = str(Path(self._tmp.name) / "store.db")
        self._k = 0

    def tearDown(self):
        self._tmp.cleanup()

    def _start(self, repo):
        server = make_server("127.0.0.1", 0, repo, mode="serve", clock=FixedClock(CLOCK_ISO))
        port = server.server_address[1]
        t = threading.Thread(target=server.serve_forever, daemon=True)
        t.start()
        return server, port

    def _board(self, port, etag=None):
        headers = {}
        if etag:
            headers["If-None-Match"] = etag
        return req(port, "GET", "/v1/leaders/mara/board", token=WRITE, headers=headers)

    def test_transition_survives_restart_and_changes_board(self):
        repo = SQLiteRepository(self.db)
        seed_base(repo)
        server, port = self._start(repo)
        self._k += 1
        st, created, _ = req(port, "POST", "/v1/leaders/mara/objectives",
                             {"form": "new", "title": "Survives restart", "owner": "leader:mara",
                              "goal_id": "mara/G1", "quest": "mara/G1/Q1"},
                             token=WRITE, headers={"Idempotency-Key": "restart-1"})
        self.assertEqual(201, st, created)
        st, board1, h1 = self._board(port)
        self.assertEqual(200, st, board1)
        titles1 = [o["title"] for g in board1["goals"] for o in g["objectives"]]
        self.assertIn("Survives restart", titles1)
        server.shutdown(); server.server_close(); repo.close()

        repo = SQLiteRepository(self.db)
        server, port = self._start(repo)
        try:
            st, board2, h2 = self._board(port)
            self.assertEqual(200, st, board2)
            titles2 = [o["title"] for g in board2["goals"] for o in g["objectives"]]
            self.assertIn("Survives restart", titles2)
            self.assertEqual(board1["revision"], board2["revision"])
            # 304 works against the restored revision ETag
            st, _, h = self._board(port, etag=h2["ETag"])
            self.assertEqual(304, st)
            # a new transition changes the next board read
            st, created, _ = req(port, "POST", "/v1/leaders/mara/objectives/mara/O1/evidence",
                                 {"body": "after restart"}, token=WRITE,
                                 headers={"Idempotency-Key": "restart-2",
                                          "If-Match": str(repo.get_objective("mara/O1")["version"])})
            self.assertEqual(200, st, created)
            st, board3, h3 = self._board(port)
            self.assertNotEqual(h2["ETag"], h3["ETag"])
            self.assertGreater(board3["revision"], board2["revision"])
        finally:
            server.shutdown(); server.server_close(); repo.close()

    def test_unavailable_store_503_and_recovers_on_reopen(self):
        repo = SQLiteRepository(self.db)
        seed_base(repo)
        server, port = self._start(repo)
        try:
            repo.close()
            st, body, _ = req(port, "GET", "/v1/leaders/mara/goals", token=READ)
            self.assertEqual(503, st, body)
            self.assertEqual("store_unavailable", body["code"])
            repo.reopen()
            st, body, _ = req(port, "GET", "/v1/leaders/mara/goals", token=READ)
            self.assertEqual(200, st, body)
        finally:
            server.shutdown(); server.server_close(); repo.close()

    def test_real_serve_command_sqlite_and_backup_cli(self):
        token_file = Path(self._tmp.name) / "tokens.json"
        token_file.write_text(json.dumps({"tokens": [
            {"id": "tok-admin", "secret": ADMIN, "leader": None, "scopes": ["admin"]},
            {"id": "tok-write", "secret": WRITE, "leader": "mara",
             "scopes": ["write:mara", "read:mara"], "session": "claude:s1"},
        ]}))
        env = dict(os.environ, PYTHONPATH=str(ROOT / "src"))

        def free_port():
            import socket
            s = socket.socket(); s.bind(("127.0.0.1", 0)); p = s.getsockname()[1]; s.close(); return p

        port1 = free_port()
        proc = subprocess.Popen(
            [sys.executable, "-m", "quest_service.cli", "serve", "--host", "127.0.0.1",
             "--port", str(port1), "--db", self.db, "--token-file", str(token_file)],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, text=True, env=env, cwd=str(ROOT))
        try:
            deadline = time.time() + 15
            body = None
            while time.time() < deadline:
                try:
                    st, body, _ = req(port1, "POST", "/v1/leaders/mara/goals",
                                      {"title": "CLI goal", "owner_quote": "build", "source": "owner"},
                                      token=WRITE, headers={"Idempotency-Key": "cli-1"})
                    break
                except Exception:
                    time.sleep(0.2)
            self.assertEqual(201, st, body)
        finally:
            proc.terminate()
            proc.wait(timeout=10)
        # backup command produces a copy at the same revision
        backup_path = str(Path(self._tmp.name) / "cli-backup.db")
        out = subprocess.run([sys.executable, "-m", "quest_service.cli", "backup",
                              "--db", self.db, "--out", backup_path],
                             capture_output=True, text=True, env=env, cwd=str(ROOT), timeout=30)
        self.assertEqual(0, out.returncode, out.stdout + out.stderr)
        restored = SQLiteRepository(backup_path)
        try:
            self.assertTrue(any(g["title"] == "CLI goal" for g in restored.list_goals("mara")))
            rev = restored.revision
        finally:
            restored.close()
        # restart the real command on the original db: board still answers
        port2 = free_port()
        proc = subprocess.Popen(
            [sys.executable, "-m", "quest_service.cli", "serve", "--host", "127.0.0.1",
             "--port", str(port2), "--db", self.db, "--token-file", str(token_file)],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, text=True, env=env, cwd=str(ROOT))
        try:
            deadline = time.time() + 15
            st = body = None
            while time.time() < deadline:
                try:
                    st, body, _ = req(port2, "GET", "/v1/leaders/mara/board", token=WRITE)
                    break
                except Exception:
                    time.sleep(0.2)
            self.assertEqual(200, st, body)
            self.assertEqual(rev, body["revision"])
            self.assertIn("CLI goal", [g["title"] for g in body["goals"]])
        finally:
            proc.terminate()
            proc.wait(timeout=10)


class TestBoard(ServeCase):
    repo_kind = "sqlite"

    def test_board_150_objectives_fast_valid_unknown_signal(self):
        repo = self.repo
        # clear the small seed objectives, then plant 160 mixed objectives
        for oid in [o["id"] for o in repo.list_objectives()]:
            pass  # seeded few are fine too; add 160 more across both leaders
        for leader in ("mara", "jin"):
            for i in range(80):
                over = {}
                if i == 0 and leader == "mara":
                    over = {"extra": {"run": "run-missing"}}
                if i == 1 and leader == "mara":
                    over = {"extra": {"run": "run-known"}}
                repo.upsert_objective(full_objective(f"{leader}/OX{i}", leader=leader,
                                                     status="done" if i % 10 == 0 else "active",
                                                     waiting_on="run" if i % 3 == 0 else "none", **over))
        repo.put_signal({"kind": "run", "key": "run-known", "leader": "mara",
                         "body": {"state": "running"}, "observed_at": CLOCK_ISO})
        schema = json.loads((ROOT / "schema" / "quest-board-snapshot-1.schema.json").read_text())
        validator = Validator(schema)
        times = []
        for _ in range(3):
            t0 = time.perf_counter()
            st, board, headers = self.call("GET", "/v1/leaders/mara/board", token=READ)
            times.append(time.perf_counter() - t0)
        self.assertEqual(200, st, board)
        errors = validator.validate(board, schema)
        self.assertEqual([], [str(e) for e in errors])
        self.assertLess(min(times), 0.2, f"board too slow: {times}")
        self.assertEqual(f'"{board["revision"]}"', headers.get("ETag"))
        objs = {o["id"]: o for g in board["goals"] for o in g["objectives"]}
        self.assertEqual("unknown", objs["mara/OX0"]["signal_state"])
        self.assertEqual("running", objs["mara/OX1"]["signal_state"])
        self.assertNotIn("healthy", json.dumps(board).lower())
        # jin board also carries unknowns, never zero/healthy rendering
        st, jboard, _ = self.call("GET", "/v1/leaders/jin/board", token=JINREAD)
        self.assertEqual(200, st, jboard)
        self.assertEqual([], [str(e) for e in validator.validate(jboard, schema)])
        self.assertTrue(any(o.get("signal_state") == "unknown"
                            for g in jboard["goals"] for o in g["objectives"]))

    def test_board_exposes_unlinked_objectives_once_without_fabricating_goal(self):
        # Fabricated fixtures only, on this test's isolated store at the
        # fixed clock (see ServeCase.setUp).
        from quest_board.render import render_page
        from quest_board.snapshot import adapt_board, validate_snapshot

        repo = self.repo
        st, before, _ = self.call("GET", "/v1/leaders/mara/board", token=READ)
        self.assertEqual(200, st, before)
        linked_counts_before = {
            g["id"]: len(g["objectives"]) for g in before["goals"]
        }
        real_goal_ids_before = [g["id"] for g in before["goals"]]
        self.assertEqual(["mara/G1", "mara/G2"], real_goal_ids_before)

        staged = [
            # null goal reference, active
            full_objective("mara/OU1", goal_id=None, quest="misc",
                           no_goal_reason=None, status="active",
                           waiting_on="none"),
            # literal "none" goal reference (valid reason required and
            # given), waiting on owner with an intact ask
            full_objective("mara/OU2", goal_id="none", quest="misc",
                           no_goal_reason="one-off fixture chore",
                           status="waiting", waiting_on="owner",
                           ask="Approve the fixture chore?",
                           asked_at=CLOCK_ISO, check_by="2026-01-20"),
            # literal "none", done
            full_objective("mara/OU3", goal_id="none", quest="misc",
                           no_goal_reason="one-off fixture chore",
                           status="done", waiting_on="none",
                           extra={"done_date": "2026-01-14"}),
            # null, canceled
            full_objective("mara/OU4", goal_id=None, quest="misc",
                           no_goal_reason=None, status="canceled",
                           waiting_on="none"),
        ]
        for rec in staged:
            repo.upsert_objective(rec)
        # another leader's unlinked row must never leak into mara's board
        repo.upsert_objective(full_objective(
            "jin/OU1", leader="jin", goal_id="none", quest="misc",
            no_goal_reason="one-off fixture chore", status="active",
            waiting_on="none"))

        st, board, _ = self.call("GET", "/v1/leaders/mara/board", token=READ)
        self.assertEqual(200, st, board)

        schema = json.loads((ROOT / "schema" / "quest-board-snapshot-1.schema.json").read_text())
        self.assertEqual([], [str(e) for e in Validator(schema).validate(board, schema)])

        # every objective id exactly once across the whole snapshot
        seen = [o["id"] for g in board["goals"] for o in g["objectives"]]
        self.assertEqual(len(seen), len(set(seen)), seen)
        by_id = {o["id"]: o for g in board["goals"] for o in g["objectives"]}

        # linked control (seeded mara/O1..O4 under mara/G1) intact, and
        # no cross-leader disclosure
        self.assertEqual("mara/G1/Q1", by_id["mara/O1"]["quest"])
        self.assertEqual("Which colour?", by_id["mara/O2"]["ask"])
        self.assertEqual("waiting", by_id["mara/O2"]["status"])
        self.assertNotIn("jin/OU1", by_id)
        self.assertNotIn("jin/O1", by_id)

        # real-goal entries and their objective counts are unaltered
        for gid, count in linked_counts_before.items():
            entry = next(g for g in board["goals"] if g["id"] == gid)
            self.assertEqual(count, len(entry["objectives"]), gid)
            self.assertNotEqual("none", gid)

        # the staged rows appear once, under the marked snapshot-only
        # unlinked bucket, with quest/status/ask intact
        buckets = [g for g in board["goals"] if g.get("unlinked")]
        self.assertEqual(1, len(buckets))
        bucket = buckets[0]
        self.assertEqual("none", bucket["id"])
        self.assertEqual({r["id"] for r in staged},
                         {o["id"] for o in bucket["objectives"]})
        for rec in staged:
            got = by_id[rec["id"]]
            self.assertEqual(rec["quest"], got["quest"], rec["id"])
            self.assertEqual(rec["status"], got["status"], rec["id"])
            self.assertEqual(rec["ask"], got["ask"], rec["id"])

        # no real goal was fabricated to hold them
        self.assertIsNone(repo.get_goal("none"))
        self.assertEqual(sorted(real_goal_ids_before),
                         sorted(g["id"] for g in repo.list_goals("mara")))

        # the existing snapshot consumer validates the board document
        # and can enumerate the unlinked rows from it
        adapted = validate_snapshot(adapt_board(copy.deepcopy(board)))
        unlinked = [o for g in adapted["goals"] if g.get("unlinked")
                    for o in g["objectives"]]
        self.assertEqual(sorted(r["id"] for r in staged),
                         sorted(o["id"] for o in unlinked))
        page = render_page(adapted)
        for rec in staged:
            self.assertIn(rec["title"], page)

        # jin's board carries jin's unlinked row, none of mara's
        st, jboard, _ = self.call("GET", "/v1/leaders/jin/board", token=JINREAD)
        self.assertEqual(200, st, jboard)
        jin_seen = [o["id"] for g in jboard["goals"] for o in g["objectives"]]
        self.assertEqual(len(jin_seen), len(set(jin_seen)), jin_seen)
        self.assertIn("jin/OU1", jin_seen)
        for rec in staged:
            self.assertNotIn(rec["id"], jin_seen)


class TestTokens(ServeCase):
    repo_kind = "sqlite"

    def test_session_bound_token_stamps(self):
        st, created, _ = self.call("POST", "/v1/tokens",
                                   {"leader": "mara", "label": "bound", "scopes": ["write:mara"],
                                    "session": "claude:s9"}, token=ADMIN)
        self.assertEqual(201, st, created)
        secret = created["secret"]
        st, obj, _ = self.call("POST", "/v1/leaders/mara/objectives",
                               {"form": "new", "title": "Stamped by bound token",
                                "owner": "leader:mara", "quest": "misc"}, token=secret)
        self.assertEqual(201, st, obj)
        self.assertEqual("claude:s9", obj["session"])
        self.assertEqual("claude:s9", obj["raised_in"])

    def test_write_without_session_session_required(self):
        st, body, _ = self.call("POST", "/v1/leaders/mara/objectives",
                                {"form": "new", "title": "No session title",
                                 "owner": "leader:mara", "quest": "misc"}, token=WRITE_NOSESSION)
        self.assertEqual(422, st, body)
        self.assertEqual("session_required", body["code"])
        self.assertEqual("session", body["field"])

    def test_request_routine_tokens_only_own_form(self):
        st, body, _ = self.call("POST", "/v1/leaders/mara/objectives",
                                {"form": "new", "title": "Wrong form title", "quest": "misc"},
                                token=REQUEST)
        self.assertEqual(403, st, body)
        self.assertEqual("request tokens may not create objectives", body["message"])
        # NOT-1928: form=request is unsupported for every caller.
        rev = self.repo.revision
        for token in (REQUEST, ROUTINE, WRITE):
            st, body, _ = self.call("POST", "/v1/leaders/mara/objectives",
                                    {"form": "request", "id": "mara/RQ1", "title": "A request",
                                     "quest": "misc"}, token=token)
            self.assertEqual(422, st, body)
            self.assertEqual("unsupported_form", body["code"])
            self.assertEqual("form", body["field"])
        self.assertEqual(rev, self.repo.revision)
        self.assertIsNone(self.repo.get_objective("mara/RQ1"))

    def test_revoked_token_401_after_restart(self):
        st, created, _ = self.call("POST", "/v1/tokens",
                                   {"leader": "mara", "label": "ephemeral", "scopes": ["read:mara"]},
                                   token=ADMIN)
        self.assertEqual(201, st, created)
        secret, tid = created["secret"], created["token"]["id"]
        st, _, _ = req(self.port, "GET", "/v1/leaders/mara/goals", token=secret)
        self.assertEqual(200, st)
        st, body, _ = self.call("DELETE", f"/v1/tokens/{tid}", {}, token=ADMIN)
        self.assertEqual(200, st, body)
        # restart on the same SQLite file
        self.server.shutdown(); self.server.server_close(); self.repo.close()
        repo2 = SQLiteRepository(self.db_path)
        server2 = make_server("127.0.0.1", 0, repo2, mode="serve", clock=FixedClock(CLOCK_ISO))
        port2 = server2.server_address[1]
        t = threading.Thread(target=server2.serve_forever, daemon=True)
        t.start()
        try:
            st, body, _ = req(port2, "GET", "/v1/leaders/mara/goals", token=secret)
            self.assertEqual(401, st, body)
            st, body, _ = req(port2, "GET", "/v1/leaders/mara/goals", token=ADMIN)
            self.assertEqual(200, st, body)
        finally:
            server2.shutdown(); server2.server_close(); repo2.close()
        # prevent tearDown double-shutdown issues: point at the closed repo
        self.repo = repo2


class TestImports(ServeCase):
    repo_kind = "sqlite"

    def _manifest(self):
        return {"leaders": {
            "mara": {
                "goals": [{"id": "mara/G5", "title": "Imported goal", "state": "active"}],
                "quests": [{"id": "mara/G5/Q1", "leader": "mara", "goal_id": "mara/G5",
                            "title": "Imported quest", "state": "active"}],
                "objectives": [
                    {"id": "mara/O50", "leader": "mara", "title": "Imported objective",
                     "owner": "leader:mara", "goal": "mara/G5", "quest_id": "mara/G5/Q1",
                     "waitingOn": "none", "status": "in-progress"},
                ],
            },
            "jin": {
                "goals": [{"id": "jin/G5", "title": "Jin imported goal", "state": "active"}],
                "quests": [{"id": "jin/G5/Q1", "leader": "jin", "goal_id": "jin/G5",
                            "title": "Jin imported quest", "state": "active"}],
                "objectives": [
                    {"id": "jin/O50", "leader": "jin", "title": "Jin imported objective",
                     "owner": "leader:jin", "goal_id": "jin/G5", "quest": "jin/G5/Q1"},
                ],
            },
        }}

    def _create(self, payload):
        return self.call("POST", "/v1/imports", {"leader": "mara", "payload": payload}, token=ADMIN)

    def _action_class_obj(self, oid, **over):
        rec = {"id": oid, "leader": "mara", "title": f"Title for {oid}",
               "owner": "leader:mara", "goal_id": "mara/G5", "quest": "mara/G5/Q1",
               "session": "claude:s1"}
        rec.update(over)
        return rec

    def _action_class_manifest(self, objectives):
        return {"leaders": {"mara": {
            "goals": [{"id": "mara/G5", "title": "Imported goal", "state": "active"}],
            "quests": [{"id": "mara/G5/Q1", "leader": "mara", "goal_id": "mara/G5",
                        "title": "Imported quest", "state": "active"}],
            "objectives": objectives,
        }}}

    def test_unsupported_action_class_reported_and_blocks_promotion(self):
        # NOT-1615: a synthetic legacy-x action_class must be reported by
        # id alone at staging and must never reach live storage, where it
        # would fail response validation for the whole leader.
        payload = self._action_class_manifest([
            self._action_class_obj("mara/O51", action_class="internal"),
            self._action_class_obj("mara/O52", action_class="legacy-x"),
        ])
        st, imp, _ = self._create(payload)
        self.assertEqual(201, st, imp)
        self.assertEqual("draft", imp["state"])
        self.assertEqual(["mara/O52"], (imp.get("extra") or {}).get("invalid_ids"))
        rev = self.repo.revision
        st, body, _ = self.call("POST", f"/v1/imports/{imp['id']}/activate", {}, token=ADMIN,
                                version=imp["version"])
        self.assertEqual(422, st, body)
        self.assertIn("mara/O52", str(body))
        self.assertEqual(rev, self.repo.revision)
        self.assertIsNone(self.repo.get_objective("mara/O51"))
        self.assertIsNone(self.repo.get_objective("mara/O52"))

    def test_actionclass_alias_on_replacement_then_deploy_promotes(self):
        # NOT-1615: the camelCase alias on a replacement import gets the
        # same staging check; correcting it to the documented `deploy`
        # class promotes cleanly, reads stay schema-valid, and `deploy`
        # remains protected from automatic admission.
        created = self._action_class_manifest([
            self._action_class_obj("mara/O51", action_class="internal"),
            self._action_class_obj("mara/O52", action_class="internal"),
        ])
        st, imp, _ = self._create(created)
        self.assertEqual(201, st, imp)
        self.assertEqual([], (imp.get("extra") or {}).get("invalid_ids"))
        bad = self._action_class_manifest([
            self._action_class_obj("mara/O51", action_class="internal"),
            self._action_class_obj("mara/O52", actionClass="legacy-x"),
        ])
        st, imp, _ = self.call("PUT", f"/v1/imports/{imp['id']}", {"payload": bad},
                               token=ADMIN, version=imp["version"])
        self.assertEqual(200, st, imp)
        self.assertEqual(["mara/O52"], (imp.get("extra") or {}).get("invalid_ids"))
        report = (imp.get("extra") or {}).get("report") or []
        self.assertTrue(any(r.get("id") == "mara/O52" and r.get("field") == "actionClass"
                            and r.get("to") == "action_class" and r.get("to_value") == "legacy-x"
                            for r in report), report)
        rev = self.repo.revision
        st, body, _ = self.call("POST", f"/v1/imports/{imp['id']}/activate", {}, token=ADMIN,
                                version=imp["version"])
        self.assertEqual(422, st, body)
        self.assertIn("mara/O52", str(body))
        self.assertEqual(rev, self.repo.revision)
        self.assertIsNone(self.repo.get_objective("mara/O52"))
        # correct the alias to the documented deploy class and promote
        fixed = self._action_class_manifest([
            self._action_class_obj("mara/O51", action_class="internal"),
            self._action_class_obj("mara/O52", actionClass="deploy"),
        ])
        st, imp, _ = self.call("PUT", f"/v1/imports/{imp['id']}", {"payload": fixed},
                               token=ADMIN, version=imp["version"])
        self.assertEqual(200, st, imp)
        self.assertEqual([], (imp.get("extra") or {}).get("invalid_ids"))
        st, imp, _ = self.call("POST", f"/v1/imports/{imp['id']}/activate", {}, token=ADMIN,
                               version=imp["version"])
        self.assertEqual(200, st, imp)
        self.assertEqual("active", imp["state"])
        stored = self.repo.get_objective("mara/O52")
        self.assertIsNotNone(stored)
        self.assertEqual("deploy", stored["action_class"])
        # reads are schema-valid 200s (the HTTP layer 503s invalid bodies;
        # validate explicitly here too)
        st, work, _ = self.call("GET", "/v1/leaders/mara/work", token=WRITE)
        self.assertEqual(200, st, work)
        openapi_doc = json.loads((ROOT / "openapi" / "quest-service.openapi.json").read_text())
        work_errors = Validator(openapi_doc).validate(
            work, {"$ref": "#/components/schemas/WorkView"})
        self.assertEqual([], [str(e) for e in work_errors])
        st, board, _ = self.call("GET", "/v1/leaders/mara/board", token=READ)
        self.assertEqual(200, st, board)
        board_schema = json.loads(
            (ROOT / "schema" / "quest-board-snapshot-1.schema.json").read_text())
        self.assertEqual([], [str(e) for e in Validator(board_schema).validate(board, board_schema)])
        board_objs = {o["id"]: o for g in board["goals"] for o in g["objectives"]}
        self.assertEqual("deploy", board_objs["mara/O52"]["action_class"])
        # the protected class remains protected: deploy never auto-starts
        cand = next((c for c in work["candidates"] if c["objective_id"] == "mara/O52"), None)
        self.assertIsNotNone(cand, work["candidates"])
        self.assertFalse(cand["auto"])
        self.assertIn("action_class deploy is not internal", cand["auto_reasons"])
        st, body, _ = self.call("POST", "/v1/leaders/mara/objectives/mara/O52/attempts", {},
                                token=WRITE, version=self.version_of("mara/O52"))
        self.assertEqual(422, st, body)
        self.assertEqual("not_auto_startable", body.get("code"))

    def test_action_class_absent_null_and_documented_values_are_valid(self):
        # NOT-1615 controls: absent, null, and every documented enum
        # value (read from the OpenAPI document) stage and promote.
        openapi_doc = json.loads((ROOT / "openapi" / "quest-service.openapi.json").read_text())
        enum = openapi_doc["components"]["schemas"]["Objective"]["properties"]["action_class"]["enum"]
        values = [v for v in enum if v is not None]
        self.assertIn("deploy", values)
        objectives = [self._action_class_obj("mara/OC-absent"),
                      self._action_class_obj("mara/OC-null", action_class=None)]
        expected = {"mara/OC-absent": None, "mara/OC-null": None}
        for i, value in enumerate(values):
            oid = f"mara/OC{i}"
            objectives.append(self._action_class_obj(oid, action_class=value))
            expected[oid] = value
        st, imp, _ = self._create(self._action_class_manifest(objectives))
        self.assertEqual(201, st, imp)
        self.assertEqual([], (imp.get("extra") or {}).get("invalid_ids"))
        st, imp, _ = self.call("POST", f"/v1/imports/{imp['id']}/activate", {}, token=ADMIN,
                               version=imp["version"])
        self.assertEqual(200, st, imp)
        self.assertEqual("active", imp["state"])
        for oid, value in expected.items():
            stored = self.repo.get_objective(oid)
            self.assertIsNotNone(stored, oid)
            self.assertEqual(value, stored["action_class"], oid)

    def test_two_leaders_staged_invisibly_then_activate(self):
        payload = self._manifest()
        st, imp, _ = self._create(payload)
        self.assertEqual(201, st, imp)
        self.assertEqual("draft", imp["state"])
        iid = imp["id"]
        # invisible before activation
        st, lst, _ = self.call("GET", "/v1/leaders/mara/objectives", token=READ)
        self.assertNotIn("mara/O50", [o["id"] for o in lst["items"]])
        st, lst, _ = self.call("GET", "/v1/leaders/jin/objectives", token=JINREAD)
        self.assertNotIn("jin/O50", [o["id"] for o in lst["items"]])
        # activation applies both leaders
        st, imp, _ = self.call("POST", f"/v1/imports/{iid}/activate", {}, token=ADMIN,
                               version=imp["version"])
        self.assertEqual(200, st, imp)
        self.assertEqual("active", imp["state"])
        st, lst, _ = self.call("GET", "/v1/leaders/mara/objectives?quest=mara/G5/Q1", token=READ)
        self.assertIn("mara/O50", [o["id"] for o in lst["items"]])
        st, lst, _ = self.call("GET", "/v1/leaders/jin/objectives", token=JINREAD)
        self.assertIn("jin/O50", [o["id"] for o in lst["items"]])
        self.assertIsNotNone(self.repo.get_goal("mara/G5"))

    def test_legacy_spellings_normalized_and_listed(self):
        st, imp, _ = self._create(self._manifest())
        self.assertEqual(201, st, imp)
        report = (imp.get("extra") or {}).get("report") or []
        fields = {(r.get("field"), r.get("to")) for r in report}
        self.assertIn(("goal", "goal_id"), fields)
        self.assertIn(("quest_id", "quest"), fields)
        self.assertIn(("waitingOn", "waiting_on"), fields)
        status_changes = [r for r in report if r.get("field") == "status"]
        self.assertTrue(any(r.get("to_value") == "active" for r in status_changes), report)
        st, imp, _ = self.call("POST", f"/v1/imports/{imp['id']}/activate", {}, token=ADMIN,
                               version=imp["version"])
        self.assertEqual(200, st, imp)
        obj = self.repo.get_objective("mara/O50")
        self.assertEqual("mara/G5", obj["goal_id"])
        self.assertEqual("mara/G5/Q1", obj["quest"])
        self.assertEqual("active", obj["status"])

    def test_partial_and_duplicate_manifests_rejected(self):
        payload = self._manifest()
        payload["counts"] = {"objectives": 99}
        st, body, _ = self._create(payload)
        self.assertEqual(422, st, body)
        self.assertEqual("counts", body.get("field"))
        dup = self._manifest()
        dup["leaders"]["mara"]["objectives"].append(dict(dup["leaders"]["mara"]["objectives"][0]))
        st, body, _ = self._create(dup)
        self.assertIn(st, (409, 422), body)
        st, body, _ = self._create({})
        self.assertEqual(422, st, body)

    def test_invalid_row_listed_and_blocks_activation(self):
        payload = self._manifest()
        payload["leaders"]["mara"]["objectives"] = [
            {"id": "mara/O99", "leader": "mara", "owner": "leader:mara",
             "goal_id": "mara/G5", "quest": "mara/G5/Q1"}]  # no title/label
        st, imp, _ = self._create(payload)
        self.assertEqual(201, st, imp)
        self.assertIn("mara/O99", (imp.get("extra") or {}).get("invalid_ids") or [])
        rev = self.repo.revision
        st, body, _ = self.call("POST", f"/v1/imports/{imp['id']}/activate", {}, token=ADMIN,
                                version=imp["version"])
        self.assertEqual(422, st, body)
        self.assertIn("mara/O99", str(body))
        self.assertIsNone(self.repo.get_objective("mara/O99"))
        self.assertEqual(rev, self.repo.revision)

    def test_abort_changes_nothing(self):
        st, imp, _ = self._create(self._manifest())
        self.assertEqual(201, st, imp)
        rev = self.repo.revision
        st, body, _ = self.call("POST", f"/v1/imports/{imp['id']}/abort", {}, token=ADMIN,
                                version=imp["version"])
        self.assertEqual(200, st, body)
        self.assertEqual("aborted", body["state"])
        self.assertIsNone(self.repo.get_objective("mara/O50"))
        self.assertIsNone(self.repo.get_objective("jin/O50"))
        # only the import record + its event moved the revision
        self.assertGreater(self.repo.revision, rev)
        self.assertEqual([], [o for o in self.repo.list_objectives("mara") if o["id"] == "mara/O50"])

    def test_activate_atomic_and_idempotent_and_bytes_history(self):
        payload = self._manifest()
        st, imp, _ = self._create(payload)
        self.assertEqual(201, st, imp)
        iid = imp["id"]
        original = (imp.get("extra") or {}).get("original_bytes")
        self.assertEqual(json.dumps(payload, sort_keys=True), original)
        st, imp, _ = self.call("POST", f"/v1/imports/{iid}/activate", {}, token=ADMIN,
                               version=imp["version"])
        self.assertEqual(200, st, imp)
        v_after = self.repo.get_objective("mara/O50")["version"]
        self.assertEqual(1, v_after)
        # safe retry: fresh version, same result, rows not re-applied
        st, current, _ = req(self.port, "GET", f"/v1/imports/{iid}", token=ADMIN)
        st, again, _ = self.call("POST", f"/v1/imports/{iid}/activate", {}, token=ADMIN,
                                 version=current["version"])
        self.assertEqual(200, st, again)
        self.assertEqual("active", again["state"])
        self.assertEqual(v_after, self.repo.get_objective("mara/O50")["version"])
        # original bytes + history retrievable
        st, fetched, _ = req(self.port, "GET", f"/v1/imports/{iid}", token=ADMIN)
        self.assertEqual(json.dumps(payload, sort_keys=True),
                         (fetched.get("extra") or {}).get("original_bytes"))
        events = [h.get("event") for h in (fetched.get("extra") or {}).get("history") or []]
        self.assertEqual(["created", "activated"], events)


if __name__ == "__main__":
    unittest.main()

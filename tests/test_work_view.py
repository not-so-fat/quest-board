"""NOT-1601 rule tests: work view, claims and admission on serve mode
over the in-memory repository.  One accepted and one refused/contrasting
case per rule; see the ticket acceptance criteria."""
import http.client
import json
import socket
import sys
import threading
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "src"))

from quest_service.clock import FixedClock  # noqa: E402
from quest_service.http_api import make_server, seed_token  # noqa: E402
from quest_service.repository import InMemoryRepository  # noqa: E402

MAIN = "claude:main-1"
SIDE = "claude:side-1"
JIN_SESS = "codex:jin-1"
NOW = "2026-01-20T12:00:00-08:00"
OLD = "2026-01-20T09:00:00-08:00"  # 3h before NOW: past the 3600s TTL

MAIN_WRITE = "t-main-write"
SIDE_WRITE = "t-side-write"
MAIN_READ = "t-main-read"
NOSESSION_READ = "t-nosession-read"
JIN_WRITE = "t-jin-write"
SIGNALS = "t-signals"
ADMIN = "t-admin"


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


def objective(oid, **over):
    leader = oid.split("/")[0]
    rec = {
        "id": oid, "leader": leader, "title": oid, "label": None,
        "owner": f"leader:{leader}", "session": MAIN, "raised_in": MAIN,
        "status": "active", "waiting_on": "none", "check_by": None,
        "goal_id": None, "quest": "misc", "no_goal_reason": "misc fixture",
        "parent": None, "depends_on": [], "keys": [], "skip": False,
        "action_class": "internal", "done_tier": None, "done_check": None,
        "client": None, "wake": False, "handed_over": False,
        "reported": False, "ask": None, "asked_at": None,
        "proposal_ids": [], "recommendations": None, "dealer_issue": None,
        "routine_id": None, "routine_firing_id": None, "form": "new",
        "version": 1, "extra": {},
    }
    rec.update(over)
    return rec


class ServeCase(unittest.TestCase):
    def setUp(self):
        self.repo = InMemoryRepository()
        seed_token(self.repo, secret=MAIN_WRITE, leader="mara",
                   scopes=["write:mara", "read:mara"], session=MAIN)
        seed_token(self.repo, secret=SIDE_WRITE, leader="mara",
                   scopes=["write:mara", "read:mara"], session=SIDE)
        seed_token(self.repo, secret=MAIN_READ, leader="mara",
                   scopes=["read:mara"], session=MAIN)
        seed_token(self.repo, secret=NOSESSION_READ, leader="mara",
                   scopes=["read:mara"], session=None)
        seed_token(self.repo, secret=JIN_WRITE, leader="jin",
                   scopes=["write:jin", "read:jin"], session=JIN_SESS)
        seed_token(self.repo, secret=SIGNALS, leader=None,
                   scopes=["signals"], session=None)
        seed_token(self.repo, secret=ADMIN, leader=None,
                   scopes=["admin", "signals"], session=None)
        self.server = make_server("127.0.0.1", 0, self.repo, mode="serve",
                                  clock=FixedClock(NOW))
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(
            target=lambda: self.server.serve_forever(poll_interval=0.01), daemon=True)
        self.thread.start()
        self._n = 0
        self._n_lock = threading.Lock()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()

    # -- seeding helpers
    def key(self, tag="k"):
        with self._n_lock:
            self._n += 1
            return f"{tag}-{self._n}"

    def add_obj(self, oid, **over):
        return self.repo.upsert_objective(objective(oid, **over))

    def add_goal(self, gid="mara/G1", **over):
        rec = {"id": gid, "leader": gid.split("/")[0], "title": gid,
               "why": None, "priority": 1, "review_date": None,
               "state": "active", "banner": None, "color": None,
               "version": 1, "extra": {}}
        rec.update(over)
        return self.repo.upsert_goal(rec)

    def add_quest(self, qid="mara/G1/Q1", **over):
        rec = {"id": qid, "leader": qid.split("/")[0],
               "goal_id": "/".join(qid.split("/")[:2]), "title": qid,
               "summary": None, "state": "active", "done_when": "done line",
               "by": "2026-02-01", "done": None, "version": 1, "extra": {}}
        rec.update(over)
        return self.repo.upsert_quest(rec)

    def signal(self, kind, key, body, leader="mara"):
        return self.repo.put_signal({
            "kind": kind, "key": key, "leader": leader, "body": body,
            "observed_at": NOW, "version": 1, "extra": {}})

    def evidence(self, oid):
        self.repo.put_objective_event({
            "id": f"{oid}/E1", "objective_id": oid, "leader": "mara",
            "kind": "evidence", "body": "proof", "at": NOW})

    def add_attempt(self, oid, aid, run, state="complete"):
        return self.repo.upsert_attempt({
            "id": aid, "objective_id": oid, "leader": "mara",
            "kind": "manual", "state": state, "run": run,
            "version": 1, "created_at": NOW, "updated_at": NOW, "extra": {}})

    def add_result(self, run, extra=None):
        return self.repo.put_result({
            "run": run, "leader": "mara",
            "result": {"schema": "agent-result/1", "run": run,
                       "status": "complete", "summary": "fixture result"},
            "received_at": NOW, "extra": extra or {}})

    def answer(self, oid, date, text="fixture answer"):
        self.repo.put_objective_event({
            "id": f"{oid}/A1", "objective_id": oid, "leader": "mara",
            "kind": "answer", "body": text, "at": f"{date}T09:00:00-08:00",
            "extra": {"date": date}})

    def asks(self, token=MAIN_READ):
        st, body = req(self.port, "GET", "/v1/leaders/mara/asks", token=token)
        self.assertEqual(200, st, body)
        return body["asks"]

    def context(self, oid, token=MAIN_READ):
        st, body = req(self.port, "GET",
                       f"/v1/leaders/mara/objectives/{oid}/context", token=token)
        self.assertEqual(200, st, body)
        return body

    # -- HTTP helpers
    def work(self, leader="mara", token=MAIN_WRITE):
        st, body = req(self.port, "GET", f"/v1/leaders/{leader}/work", token=token)
        self.assertEqual(200, st, body)
        return body

    def cand_ids(self, w):
        return [c["objective_id"] for c in w["candidates"]]

    def blocked_reasons(self, w, oid):
        for b in w["blocked"]:
            if b["objective_id"] == oid:
                return b["reasons"]
        return []

    def cand(self, w, oid):
        for c in w["candidates"]:
            if c["objective_id"] == oid:
                return c
        return None

    def claim(self, oid, leader="mara", token=MAIN_WRITE, body=None, version=None):
        if version is None:
            o = self.repo.get_objective(oid)
            version = o["version"] if o else 1
        return req(self.port, "POST", f"/v1/leaders/{leader}/objectives/{oid}/claim",
                   body or {}, token=token,
                   headers={"Idempotency-Key": self.key("claim"),
                            "If-Match": str(version)})

    def create_attempt(self, oid, leader="mara", token=MAIN_WRITE, body=None):
        o = self.repo.get_objective(oid)
        return req(self.port, "POST", f"/v1/leaders/{leader}/objectives/{oid}/attempts",
                   body or {}, token=token,
                   headers={"Idempotency-Key": self.key("att"),
                            "If-Match": str(o["version"] if o else 1)})

    def transition(self, action, oid, aid, token=MAIN_WRITE, body=None, leader="mara"):
        a = self.repo.get_attempt(aid)
        ver = a["version"] if a else 1
        return req(self.port, "POST",
                   f"/v1/leaders/{leader}/objectives/{oid}/attempts/{aid}/{action}",
                   body or {}, token=token,
                   headers={"Idempotency-Key": self.key(action),
                            "If-Match": str(ver)})

    def put_signal_api(self, kind, key, body):
        return req(self.port, "PUT", f"/v1/signals/{kind}/{key}",
                   {"body": body}, token=SIGNALS,
                   headers={"Idempotency-Key": self.key("sig")})

    def put_auto_start(self, leader, enabled):
        return req(self.port, "PUT", "/v1/auto-start",
                   {"leader": leader, "enabled": enabled}, token=SIGNALS,
                   headers={"Idempotency-Key": self.key("auto")})


class TestWorkView(ServeCase):
    def test_eligible_candidate_auto_and_client(self):
        self.add_obj("mara/O1", keys=["k1"], title="Plain eligible work")
        w = self.work()
        c = self.cand(w, "mara/O1")
        self.assertIsNotNone(c)
        self.assertTrue(c["auto"], c)
        self.assertEqual([], c["auto_reasons"])
        self.assertEqual(3, c["tier"])
        self.assertEqual("codex", c["assigned_client"])  # first fallback
        self.assertIn("mara/O1",
                      [e["objective_id"] for e in w["groups"]["left-to-do"]])

    def test_missing_action_class_candidate_not_auto(self):
        self.add_obj("mara/O1", action_class=None)
        w = self.work()
        c = self.cand(w, "mara/O1")
        self.assertIsNotNone(c, "failing the auto gate never removes a candidate")
        self.assertFalse(c["auto"])
        self.assertIn("missing action_class", c["auto_reasons"])
        self.assertIn("mara/O1", [m["objective_id"] for m in w["missing_action_class"]])

    def test_non_internal_action_class_not_auto(self):
        self.add_obj("mara/O1", action_class="money")
        w = self.work()
        c = self.cand(w, "mara/O1")
        self.assertIsNotNone(c)
        self.assertFalse(c["auto"])
        self.assertTrue(any("money" in r for r in c["auto_reasons"]))
        self.assertNotIn("mara/O1", [m["objective_id"] for m in w["missing_action_class"]])

    def test_dependencies_done_with_evidence_accepted(self):
        self.add_obj("mara/O0", status="done")
        self.evidence("mara/O0")
        self.add_obj("mara/O1", depends_on=["mara/O0"])
        w = self.work()
        self.assertIn("mara/O1", self.cand_ids(w))

    def test_dependency_unfinished_missing_canceled_noevidence_cycle_blocked(self):
        self.add_obj("mara/OA", status="done")  # done but no evidence
        self.add_obj("mara/OB", status="active")
        self.add_obj("mara/OX", status="canceled")
        self.add_obj("mara/O1", depends_on=["mara/OB"])
        self.add_obj("mara/O2", depends_on=["mara/GHOST"])
        self.add_obj("mara/O3", depends_on=["mara/OX"])
        self.add_obj("mara/O4", depends_on=["mara/OA"])
        self.add_obj("mara/O5", depends_on=["mara/O6"])
        self.add_obj("mara/O6", depends_on=["mara/O5"])
        w = self.work()
        self.assertIn("depends_on mara/OB not done", self.blocked_reasons(w, "mara/O1"))
        self.assertIn("depends_on mara/GHOST missing", self.blocked_reasons(w, "mara/O2"))
        self.assertTrue(any("mara/OX invalid" in r for r in self.blocked_reasons(w, "mara/O3")))
        self.assertIn("depends_on mara/OA done without evidence",
                      self.blocked_reasons(w, "mara/O4"))
        self.assertTrue(any("cycle" in r for r in self.blocked_reasons(w, "mara/O5")))
        for oid in ("mara/O1", "mara/O2", "mara/O3", "mara/O4", "mara/O5"):
            self.assertNotIn(oid, self.cand_ids(w))

    def test_hold_skip_waiting_and_inactive_goal_blocked(self):
        self.add_goal()
        self.add_goal("mara/G2", state="inactive")
        self.add_obj("mara/O1", status="hold")
        self.add_obj("mara/O2", skip=True)
        self.add_obj("mara/O3", waiting_on="owner")
        self.add_obj("mara/O4", goal_id="mara/G2", quest="misc")
        self.add_obj("mara/O5")
        w = self.work()
        self.assertTrue(any("on hold" in r for r in self.blocked_reasons(w, "mara/O1")))
        self.assertTrue(any("skipped for today" in r for r in self.blocked_reasons(w, "mara/O2")))
        self.assertTrue(any("waiting_on: owner" in r for r in self.blocked_reasons(w, "mara/O3")))
        self.assertTrue(any("not active" in r for r in self.blocked_reasons(w, "mara/O4")))
        self.assertIn("mara/O5", self.cand_ids(w))

    def test_misc_goal_none_not_candidate_main_and_scoped(self):
        # NOT-1622: a no-goal reason makes a misc row import-valid, but it
        # does not establish membership of an active goal, so the row is
        # never a fresh candidate (active, due, or waiting), for verified
        # main or an explicitly scoped session, assigned or unassigned.
        # The row stays readable and keeps its reason.
        reason = "No goal: one-off fixture chore"
        self.signal("session", MAIN, {"state": "live", "main": True})
        self.add_goal()  # mara/G1, active
        self.add_obj("mara/O1", goal_id="none", quest="misc",
                     no_goal_reason=reason, title="Misc active")
        self.add_obj("mara/O2", goal_id="none", quest="misc",
                     no_goal_reason=reason, check_by="2026-01-19",
                     title="Misc due")
        self.add_obj("mara/O6", goal_id="none", quest="misc",
                     no_goal_reason=reason, check_by="2026-01-19",
                     waiting_on="owner", title="Misc due waiting")
        self.add_obj("mara/O3", goal_id="none", quest="misc",
                     no_goal_reason=reason, session=None, raised_in=None,
                     title="Misc unassigned")
        self.add_obj("mara/O4", goal_id="none", quest="misc",
                     no_goal_reason=reason, session=SIDE, raised_in=SIDE,
                     title="Misc side scoped")
        # control: misc quest with a confirmed active goal stays actionable
        self.add_obj("mara/O5", goal_id="mara/G1", quest="misc",
                     no_goal_reason=None, title="Misc with goal")

        w = self.work(token=MAIN_WRITE)
        for oid in ("mara/O1", "mara/O2", "mara/O6", "mara/O3"):
            self.assertNotIn(oid, self.cand_ids(w), oid)
            self.assertIn("goal none is missing",
                          self.blocked_reasons(w, oid), oid)
        self.assertIn("mara/O5", self.cand_ids(w))
        blk = next(b for b in w["blocked"] if b["objective_id"] == "mara/O1")
        self.assertIn("invalid_quest", [b["code"] for b in blk["blockers"]])
        self.assertEqual(reason, blk["objective"]["no_goal_reason"])
        # misc rows stay readable for main, including the reason; the
        # side-scoped row is out of scope for main (unknown liveness)
        misc_main = {o["id"]: o for o in w["miscellaneous"]}
        for oid in ("mara/O1", "mara/O2", "mara/O6", "mara/O3"):
            self.assertEqual(reason, misc_main[oid]["no_goal_reason"], oid)
        self.assertNotIn("mara/O4", misc_main)
        self.assertNotIn("mara/O4", self.cand_ids(w))
        self.assertEqual([], self.blocked_reasons(w, "mara/O4"))
        self.assertIn("mara/O2", [o["id"] for o in w["due_checks"]])
        # automatic admission follows the same candidate gate
        st, body = self.create_attempt("mara/O1")
        self.assertEqual((422, "invalid_quest"), (st, body.get("code")), body)
        st, body = self.create_attempt("mara/O5")
        self.assertEqual(201, st, body)

        # explicitly scoped session: its own misc-none row is blocked, not
        # a candidate; main's and unassigned rows stay out of scope
        w_side = self.work(token=SIDE_WRITE)
        self.assertNotIn("mara/O4", self.cand_ids(w_side))
        self.assertIn("goal none is missing",
                      self.blocked_reasons(w_side, "mara/O4"))
        misc_side = {o["id"]: o for o in w_side["miscellaneous"]}
        self.assertEqual(reason, misc_side["mara/O4"]["no_goal_reason"])
        for oid in ("mara/O1", "mara/O3", "mara/O5"):
            self.assertNotIn(oid, self.cand_ids(w_side), oid)
            self.assertNotIn(oid, misc_side, oid)
            self.assertEqual([], self.blocked_reasons(w_side, oid), oid)

    def test_closed_quest_blocks(self):
        self.add_goal()
        self.add_quest(state="done", done="2026-01-10")
        self.add_obj("mara/O1", goal_id="mara/G1", quest="mara/G1/Q1")
        w = self.work()
        self.assertTrue(any("closed" in r for r in self.blocked_reasons(w, "mara/O1")))
        self.assertNotIn("mara/O1", self.cand_ids(w))

    def test_review_without_result_not_returned_and_due_checks_tier0(self):
        self.add_obj("mara/O1", status="review", waiting_on="owner", title="Handle me")
        self.add_obj("mara/O2", check_by="2026-01-19", title="Due check")
        self.add_obj("mara/O3", check_by="2026-02-01", title="Not due")
        w = self.work()
        # review status alone is not a return: no run result is stored yet,
        # but the review row stays visible as a tier-0 candidate
        self.assertNotIn("mara/O1", [o["id"] for o in w["returned"]])
        self.assertIn("mara/O1",
                      [e["objective_id"] for e in w["groups"]["needs-verification"]])
        self.assertIn("mara/O2", [o["id"] for o in w["due_checks"]])
        self.assertNotIn("mara/O3", [o["id"] for o in w["due_checks"]])
        self.assertEqual(0, self.cand(w, "mara/O1")["tier"])
        self.assertIsNone(self.cand(w, "mara/O1")["assigned_client"],
                          "a handle row takes no client")
        # NOT-1623: an overdue but otherwise ordinary active item keeps
        # its normal (unfocused) tier; it stays visible in due_checks.
        self.assertEqual(3, self.cand(w, "mara/O2")["tier"])

    def test_due_waiting_objectives_are_due_checks_not_fresh_candidates(self):
        # NOT-1621: a past check date makes a waiting objective a due
        # follow-up, not fresh work.  The tier-0 due exception must not
        # bypass the status gate (status "waiting", even with an explicit
        # waiting_on "none") or the waiting gate (waiting_on "other").
        self.add_goal(extra={"confirmed": "2026-01-01"},
                      review_date="2026-02-01")
        self.add_quest()  # mara/G1/Q1, active under the confirmed goal
        under_quest = {"goal_id": "mara/G1", "quest": "mara/G1/Q1",
                       "action_class": "internal"}
        self.add_obj("mara/Owait-none", status="waiting", waiting_on="none",
                     check_by="2026-01-19", title="Waiting on nobody",
                     **under_quest)
        self.add_obj("mara/Owait-other", status="waiting", waiting_on="other",
                     check_by="2026-01-18", title="Waiting on another party",
                     **under_quest)
        # An active other-wait whose check is due is a handle row, still
        # not fresh work (parity R18/R31): no auto start, no client, and
        # no planned/left-to-do mark.
        self.add_obj("mara/Odue-other", status="active", waiting_on="other",
                     check_by="2026-01-18", title="Due other wait",
                     **under_quest)
        # Controls: a future check is not due, eligible active work is a
        # fresh candidate, and review stays a returned handle row.
        self.add_obj("mara/Ofuture-wait", status="waiting",
                     waiting_on="other", check_by="2026-02-01",
                     title="Not yet due", **under_quest)
        self.add_obj("mara/Oeligible", status="active", waiting_on="none",
                     check_by=None, title="Fresh eligible work",
                     **under_quest)
        self.add_obj("mara/Oreview", status="review", waiting_on="owner",
                     ask="Please verify the fixture outcome",
                     check_by="2026-01-19", title="Returned for review",
                     **under_quest)
        self.add_attempt("mara/Oreview", "mara/Oreview/A1", "due-review-run")
        self.signal("run", "due-review-run", {"state": "complete"})
        self.add_result("due-review-run")

        w = self.work()
        due_ids = [o["id"] for o in w["due_checks"]]
        cand_ids = self.cand_ids(w)
        left_to_do = [e["objective_id"] for e in w["groups"]["left-to-do"]]
        # A candidate-based board reader infers planned/fresh work from
        # fresh candidates (left-to-do); due follow-ups must not be there.
        planned_ids = set(left_to_do) | {
            c["objective_id"] for c in w["candidates"]
            if c.get("action") == "start"}

        for oid in ("mara/Owait-none", "mara/Owait-other", "mara/Odue-other"):
            self.assertIn(oid, due_ids, f"{oid} due follow-up must stay visible")
            self.assertNotIn(oid, planned_ids,
                             f"{oid} must not be inferred planned/fresh")
            self.assertNotIn(oid, left_to_do)
        for oid in ("mara/Owait-none", "mara/Owait-other"):
            self.assertNotIn(oid, cand_ids,
                             f"{oid} status waiting must not be a candidate")
        self.assertTrue(any("status waiting is not a fresh start" in r
                            for r in self.blocked_reasons(w, "mara/Owait-none")),
                        self.blocked_reasons(w, "mara/Owait-none"))
        self.assertTrue(any("waiting_on: other" in r
                            for r in self.blocked_reasons(w, "mara/Owait-other")),
                        self.blocked_reasons(w, "mara/Owait-other"))
        due_other = self.cand(w, "mara/Odue-other")
        if due_other is not None:  # tier-0 handle row, never fresh work
            self.assertEqual(0, due_other["tier"])
            self.assertEqual("handle", due_other.get("action"))
            self.assertFalse(due_other["auto"], due_other)
            self.assertIsNone(due_other["assigned_client"], due_other)

        # Controls.
        self.assertNotIn("mara/Ofuture-wait", due_ids)
        self.assertNotIn("mara/Ofuture-wait", cand_ids)
        eligible = self.cand(w, "mara/Oeligible")
        self.assertIsNotNone(eligible)
        self.assertTrue(eligible["auto"], eligible)
        self.assertIn("mara/Oeligible", left_to_do)
        self.assertIn("mara/Oreview", [o["id"] for o in w["returned"]])
        review = self.cand(w, "mara/Oreview")
        self.assertIsNotNone(review)
        self.assertEqual(0, review["tier"])
        self.assertFalse(review["auto"], review)
        self.assertNotIn("mara/Oreview", left_to_do)

        # Fresh (automatic) dispatch cannot bypass a wait.
        for oid in ("mara/Owait-none", "mara/Owait-other", "mara/Odue-other",
                    "mara/Ofuture-wait"):
            st, body = self.create_attempt(oid)
            self.assertEqual(422, st, (oid, body))
            self.assertEqual("not_auto_startable", body.get("code"), (oid, body))
        st, body = self.create_attempt("mara/Oeligible")
        self.assertEqual(201, st, body)

        # No due follow-up disappears after the refused dispatches.
        w_after = self.work()
        for oid in ("mara/Owait-none", "mara/Owait-other", "mara/Odue-other"):
            self.assertIn(oid, [o["id"] for o in w_after["due_checks"]])

    def test_review_without_result_then_current_result_returned_once(self):
        self.add_obj("mara/O1", status="review", waiting_on="owner",
                     title="Returned run work")
        self.add_attempt("mara/O1", "mara/O1/A1", "fixture-run-1")
        self.signal("run", "fixture-run-1", {"state": "complete"})
        w = self.work()
        # review visibility is preserved without a stored result ...
        self.assertIn("mara/O1", self.cand_ids(w))
        self.assertEqual(0, self.cand(w, "mara/O1")["tier"])
        self.assertIn("mara/O1",
                      [e["objective_id"] for e in w["groups"]["needs-verification"]])
        # ... but it is not a return until the current run's result exists
        self.assertNotIn("mara/O1", [o["id"] for o in w["returned"]])
        self.add_result("fixture-run-1")
        w2 = self.work()
        self.assertEqual(["mara/O1"],
                         [o["id"] for o in w2["returned"]],
                         "a current result makes the review a return, exactly once")

    def test_obsolete_result_from_previous_attempt_not_returned(self):
        self.add_obj("mara/O1", status="review", waiting_on="owner",
                     title="Second attempt pending review")
        self.add_attempt("mara/O1", "mara/O1/A1", "fixture-run-old")
        self.signal("run", "fixture-run-old", {"state": "complete"})
        self.add_result("fixture-run-old")
        # a newer attempt supersedes the previous one
        self.add_attempt("mara/O1", "mara/O1/A2", "fixture-run-new")
        self.signal("run", "fixture-run-new", {"state": "complete"})
        w = self.work()
        self.assertNotIn("mara/O1", [o["id"] for o in w["returned"]],
                         "the previous attempt's result is obsolete")
        self.assertIn("mara/O1",
                      [e["objective_id"] for e in w["groups"]["needs-verification"]])
        self.add_result("fixture-run-new")
        w2 = self.work()
        self.assertEqual(["mara/O1"], [o["id"] for o in w2["returned"]])

    def test_returned_respects_session_visibility_and_closed_exclusion(self):
        self.add_obj("mara/O1", status="review", waiting_on="owner",
                     session=SIDE, title="Side session return")
        self.add_attempt("mara/O1", "mara/O1/A1", "fixture-run-side")
        self.signal("run", "fixture-run-side", {"state": "complete"})
        self.add_result("fixture-run-side")
        self.add_obj("mara/O2", status="done", title="Closed return")
        self.add_attempt("mara/O2", "mara/O2/A1", "fixture-run-done")
        self.signal("run", "fixture-run-done", {"state": "complete"})
        self.add_result("fixture-run-done")
        w_main = self.work(token=MAIN_WRITE)
        self.assertNotIn("mara/O1", [o["id"] for o in w_main["returned"]],
                         "another session's return is not visible to main")
        self.assertNotIn("mara/O2", [o["id"] for o in w_main["returned"]],
                         "a closed item is never a return")
        w_side = self.work(token=SIDE_WRITE)
        self.assertEqual(["mara/O1"], [o["id"] for o in w_side["returned"]])

    def test_returned_via_idempotency_link_to_latest_attempt(self):
        # has_current_result mirrors reconcileAttempt: a result submitted
        # against an attempt id (before accept stamped its run) counts
        # for that attempt only, not for a later one.
        self.add_obj("mara/O1", status="review", waiting_on="owner",
                     title="Idempotency-linked return")
        self.add_attempt("mara/O1", "mara/O1/A1", None)
        w = self.work()
        self.assertNotIn("mara/O1", [o["id"] for o in w["returned"]])
        self.assertIn("mara/O1",
                      [e["objective_id"] for e in w["groups"]["needs-verification"]])
        self.repo.put_result({
            "run": "fixture-runner-idem-1", "leader": "mara",
            "result": {"schema": "agent-result/1", "run": "fixture-runner-idem-1",
                       "status": "complete", "summary": "fixture result"},
            "received_at": NOW, "extra": {"idempotency_key": "mara/O1/A1"}})
        w2 = self.work()
        self.assertEqual(["mara/O1"], [o["id"] for o in w2["returned"]],
                         "result linked by idempotency_key to the latest attempt")
        # a newer attempt makes that idempotency link obsolete
        self.add_attempt("mara/O1", "mara/O1/A2", None)
        w3 = self.work()
        self.assertNotIn("mara/O1", [o["id"] for o in w3["returned"]],
                         "previous attempt's idempotency-linked result is obsolete")
        self.repo.put_result({
            "run": "fixture-runner-idem-2", "leader": "mara",
            "result": {"schema": "agent-result/1", "run": "fixture-runner-idem-2",
                       "status": "complete", "summary": "fixture result"},
            "received_at": NOW, "extra": {"idempotency_key": "mara/O1/A2"}})
        w4 = self.work()
        self.assertEqual(["mara/O1"], [o["id"] for o in w4["returned"]])

    def test_returned_via_claim_run_on_latest_attempt(self):
        # has_current_result also accepts a result for the run recorded
        # on a claim belonging to the latest attempt, even when the
        # attempt's own run has no result and no idempotency link exists.
        self.add_obj("mara/O1", status="review", waiting_on="owner",
                     title="Claim-linked return")
        self.add_attempt("mara/O1", "mara/O1/A1", "fixture-run-attempt")
        self.signal("run", "fixture-run-attempt", {"state": "complete"})
        self.repo.upsert_claim({
            "key": "fixture-claim-1", "leader": "mara",
            "objective_id": "mara/O1", "attempt_id": "mara/O1/A1",
            "run": "fixture-run-claimed-1", "version": 1,
            "created_at": NOW, "extra": {}})
        self.signal("run", "fixture-run-claimed-1", {"state": "complete"})
        w = self.work()
        self.assertNotIn("mara/O1", [o["id"] for o in w["returned"]],
                         "claim run has no stored result yet")
        self.add_result("fixture-run-claimed-1")
        w2 = self.work()
        self.assertEqual(["mara/O1"], [o["id"] for o in w2["returned"]],
                         "result for the latest attempt's claim run counts")
        # a claim on a previous attempt no longer counts for the latest
        self.add_attempt("mara/O1", "mara/O1/A2", "fixture-run-attempt-2")
        self.signal("run", "fixture-run-attempt-2", {"state": "complete"})
        self.repo.upsert_claim({
            "key": "fixture-claim-2", "leader": "mara",
            "objective_id": "mara/O1", "attempt_id": "mara/O1/A2",
            "run": "fixture-run-claimed-2", "version": 1,
            "created_at": NOW, "extra": {}})
        self.signal("run", "fixture-run-claimed-2", {"state": "complete"})
        w3 = self.work()
        self.assertNotIn("mara/O1", [o["id"] for o in w3["returned"]],
                         "previous attempt's claim result is obsolete")
        self.add_result("fixture-run-claimed-2")
        w4 = self.work()
        self.assertEqual(["mara/O1"], [o["id"] for o in w4["returned"]])

    def test_session_scope_unknown_never_released_blank_main_only(self):
        self.signal("session", MAIN, {"state": "live", "main": True})
        self.add_obj("mara/O1", session=SIDE, title="Side session work")
        self.add_obj("mara/O2", session=None, raised_in=None, title="Blank work")
        self.add_obj("mara/O3", session=MAIN, title="Main work")
        w = self.work(token=MAIN_WRITE)
        ids = self.cand_ids(w) + [b["objective_id"] for b in w["blocked"]]
        self.assertNotIn("mara/O1", ids, "unknown liveness never releases to main")
        self.assertIn("mara/O2", self.cand_ids(w), "blank goes to verified main")
        self.assertIn("mara/O3", self.cand_ids(w))
        # side (not main) sees its own, not the blank one
        w_side = self.work(token=SIDE_WRITE)
        self.assertIn("mara/O1", self.cand_ids(w_side))
        self.assertNotIn("mara/O2", self.cand_ids(w_side))
        # a caller with no acting session sees no session-scoped rows
        w_none = self.work(token=NOSESSION_READ)
        self.assertEqual([], w_none["candidates"])
        self.assertEqual([], w_none["blocked"])
        # confirmed gone releases the side item to main
        self.signal("session", SIDE, {"state": "confirmed_gone"})
        w2 = self.work(token=MAIN_WRITE)
        self.assertIn("mara/O1", self.cand_ids(w2))

    def test_dealer_linked_no_fresh_start_review_still_listed(self):
        self.add_obj("mara/O1", status="review", waiting_on="owner",
                     dealer_issue="dealer-1", title="Returned dealer work")
        self.signal("dealer-issue", "dealer-1", {"state": "live"})
        self.add_obj("mara/O2", dealer_issue="dealer-2", title="Queued dealer work")
        self.signal("dealer-issue", "dealer-2", {"state": "queued"})
        self.add_obj("mara/O3", title="Free work")
        w = self.work()
        # no stored run result: listed as review/blocked, not as a return
        self.assertNotIn("mara/O1", [o["id"] for o in w["returned"]])
        self.assertIn("mara/O1",
                      [e["objective_id"] for e in w["groups"]["needs-verification"]])
        self.assertNotIn("mara/O1", self.cand_ids(w))
        self.assertNotIn("mara/O2", self.cand_ids(w))
        self.assertTrue(any("dealer" in r for r in self.blocked_reasons(w, "mara/O2")))
        self.assertIn("mara/O3", self.cand_ids(w))

    def test_claude_capped_falls_back_to_cursor(self):
        # parity R29: preferred claude capped -> cursor, not codex
        self.signal("client-cap", "claude", {"until": "2026-01-21T00:00:00-08:00"})
        self.add_obj("mara/O1", client="claude", title="Wants claude")
        w = self.work()
        self.assertEqual("cursor", self.cand(w, "mara/O1")["assigned_client"])

    def test_dealer_needs_human_listed_but_never_auto(self):
        # parity R33: a dealer-needs_human item stays a ranked candidate
        # but never auto-starts
        self.add_obj("mara/O1", dealer_issue="dealer-9", title="Dealer returned")
        self.signal("dealer-issue", "dealer-9", {"state": "needs_human"})
        w = self.work()
        self.assertIn("mara/O1", self.cand_ids(w))
        self.assertFalse(self.cand(w, "mara/O1")["auto"])

    def test_handed_over_not_a_candidate(self):
        # parity R09: own handed-over work is not eligible until accepted
        self.add_obj("mara/O1", handed_over=True, title="Handed to me")
        self.add_obj("mara/O2", title="Plain work")
        w = self.work()
        self.assertNotIn("mara/O1", self.cand_ids(w))
        self.assertIn("mara/O2", self.cand_ids(w))

    def test_complete_requires_accepted_run(self):
        # parity R27: commit/complete without an accepted run is refused
        self.add_obj("mara/O1", keys=["k1"])
        st, body = self.claim("mara/O1")
        self.assertEqual(200, st, body)
        st, body2 = self.transition("complete", "mara/O1", body["attempt_id"])
        self.assertEqual(422, st, body2)
        self.assertEqual("attempt_not_accepted", body2.get("code"))

    def test_client_caps_fallback_and_any(self):
        self.signal("client-cap", "codex", {"until": "2026-01-21T00:00:00-08:00"})
        self.add_obj("mara/O1", client="codex", title="Wants codex")
        self.add_obj("mara/O2", client="any", title="Any client")
        self.add_obj("mara/O3", client=None, title="Default client")
        w = self.work()
        self.assertEqual("cursor", self.cand(w, "mara/O1")["assigned_client"])
        self.assertEqual("claude", self.cand(w, "mara/O2")["assigned_client"],
                         "any takes codex then claude; codex capped -> claude")
        self.assertEqual("cursor", self.cand(w, "mara/O3")["assigned_client"])

    def test_stale_client_cap_past_until_ignored(self):
        self.signal("client-cap", "cursor", {"until": "2026-01-19T00:00:00-08:00"})
        self.add_obj("mara/O1", client="cursor")
        w = self.work()
        self.assertEqual("cursor", self.cand(w, "mara/O1")["assigned_client"])
        self.assertEqual("known", w["signal_status"]["client-cap"])

    def test_unknown_signals_marked_and_linked_run_inflight(self):
        # no session signal for MAIN, no run signal for the linked run
        self.add_obj("mara/O1", title="Running work")
        self.repo.upsert_attempt({
            "id": "mara/O1/A1", "objective_id": "mara/O1", "leader": "mara",
            "kind": "manual", "state": "accepted", "run": "run-1",
            "version": 1, "created_at": NOW, "updated_at": NOW, "extra": {}})
        w = self.work()
        self.assertNotIn("mara/O1", self.cand_ids(w))
        reasons = self.blocked_reasons(w, "mara/O1")
        self.assertTrue(any("run-1 in flight" in r and "unknown" in r for r in reasons), reasons)
        self.assertEqual("unknown", w["signal_status"]["session"])
        self.assertEqual("unknown", w["signal_status"]["run"])
        self.assertIn("session", w["unknown_inputs"])
        self.assertIn("run", w["unknown_inputs"])
        blk = next(b for b in w["blocked"] if b["objective_id"] == "mara/O1")
        self.assertIn("run", blk["unknowns"])
        # a terminal run signal clears the inflight block (attempt still
        # unresolved, so still blocked, but no longer as unknown-run)
        self.signal("run", "run-1", {"state": "complete"})
        w2 = self.work()
        blk2 = next(b for b in w2["blocked"] if b["objective_id"] == "mara/O1")
        self.assertNotIn("run", blk2["unknowns"])

    def test_groups_stale_flag(self):
        self.add_obj("mara/O1", waiting_on="owner", ask="which colour?",
                     asked_at="2026-01-01T00:00:00-08:00", check_by="2026-01-01")
        self.add_obj("mara/O2", status="review", waiting_on="owner", title="Verify me")
        self.add_obj("mara/O3", title="Fresh candidate")
        w = self.work()
        g = w["groups"]
        self.assertIn("mara/O1", [e["objective_id"] for e in g["needs-me"]])
        self.assertIn("mara/O2", [e["objective_id"] for e in g["needs-verification"]])
        self.assertIn("mara/O3", [e["objective_id"] for e in g["left-to-do"]])
        stale_entry = next(e for e in g["needs-me"] if e["objective_id"] == "mara/O1")
        self.assertTrue(stale_entry["stale"], "older than 7 days is stale")
        fresh = next(e for e in g["left-to-do"] if e["objective_id"] == "mara/O3")
        self.assertFalse(fresh["stale"])

    def test_handovers_misc_and_asks(self):
        self.add_obj("mara/O1", handed_over=True, title="Handed to me")
        self.add_obj("mara/O2", quest="misc", title="Misc work")
        self.add_obj("mara/O3", waiting_on="owner", ask="Which colour?", label="colour",
                     reported=False, asked_at="2026-01-19T00:00:00-08:00")
        self.add_obj("mara/O4", waiting_on="owner", ask="Already told?", label="done-ask",
                     reported=True, asked_at="2026-01-18T00:00:00-08:00")
        self.add_obj("mara/O5", ask="Closed ask", status="done", reported=False)
        w = self.work()
        self.assertIn("mara/O1", [o["id"] for o in w["handovers_to_accept"]])
        self.assertIn("mara/O2", [o["id"] for o in w["miscellaneous"]])
        st, asks = req(self.port, "GET", "/v1/leaders/mara/asks", token=MAIN_READ)
        self.assertEqual(200, st, asks)
        by_id = {a["objective_id"]: a for a in asks["asks"]}
        self.assertEqual("Which colour?", by_id["mara/O3"]["ask"])
        self.assertEqual("colour", by_id["mara/O3"]["label"])
        self.assertTrue(by_id["mara/O3"]["not_yet_reported"])
        self.assertFalse(by_id["mara/O4"]["not_yet_reported"])
        self.assertNotIn("mara/O5", by_id)

    def test_asks_only_owner_wait_identical_text_context_keeps_history(self):
        # identical fabricated question on none / other / owner waits:
        # only the outstanding owner wait is an open ask, verbatim;
        # the other rows keep their historical ask text in context.
        text = "Approve the fixture plan? I recommend yes."
        self.add_obj("mara/O-none", waiting_on="none", ask=text, label="none wait",
                     asked_at="2026-01-19T00:00:00-08:00")
        self.add_obj("mara/O-other", waiting_on="other", check_by="2026-01-25",
                     ask=text, label="other wait",
                     asked_at="2026-01-19T00:00:00-08:00")
        self.add_obj("mara/O-owner", waiting_on="owner", check_by="2026-01-25",
                     ask=text, label="owner wait", reported=False,
                     asked_at="2026-01-19T00:00:00-08:00")
        by_id = {a["objective_id"]: a for a in self.asks()}
        self.assertEqual(["mara/O-owner"], sorted(by_id))
        self.assertEqual(text, by_id["mara/O-owner"]["ask"])
        self.assertEqual("owner wait", by_id["mara/O-owner"]["label"])
        for oid in ("mara/O-none", "mara/O-other"):
            self.assertEqual(text, self.context(oid)["objective"]["ask"],
                             f"{oid} historical ask text preserved in context")

    def test_asks_answered_fresh_closed_and_cross_session(self):
        # an answer newer than the ask settles it even if the text and
        # the owner wait are still stored; a fresh question asked after
        # that answer is open again.
        self.add_obj("mara/O-answered", waiting_on="owner", check_by="2026-01-25",
                     ask="Old fixture question?", label="answered",
                     asked_at="2026-01-18T00:00:00-08:00")
        self.answer("mara/O-answered", "2026-01-19")
        self.add_obj("mara/O-fresh", waiting_on="owner", check_by="2026-01-25",
                     ask="Fresh fixture question?", label="fresh",
                     asked_at="2026-01-20T00:00:00-08:00")
        self.answer("mara/O-fresh", "2026-01-19")
        self.add_obj("mara/O-done", waiting_on="owner", status="done",
                     ask="Closed fixture question?", check_by="2026-01-25",
                     asked_at="2026-01-19T00:00:00-08:00")
        self.add_obj("mara/O-canceled", waiting_on="owner", status="canceled",
                     ask="Canceled fixture question?", check_by="2026-01-25",
                     asked_at="2026-01-19T00:00:00-08:00")
        # another session's outstanding owner wait: visible to its own
        # session only, never disclosed across sessions
        self.add_obj("mara/O-side", waiting_on="owner", session=SIDE,
                     raised_in=SIDE, check_by="2026-01-25",
                     ask="Side-only fixture question?",
                     asked_at="2026-01-19T00:00:00-08:00")
        main_ids = [a["objective_id"] for a in self.asks()]
        self.assertEqual(["mara/O-fresh"], main_ids)
        self.assertEqual("Fresh fixture question?", self.asks()[0]["ask"])
        # historical text survives on the answered row's context
        self.assertEqual("Old fixture question?",
                         self.context("mara/O-answered")["objective"]["ask"])
        side_ids = [a["objective_id"] for a in self.asks(token=SIDE_WRITE)]
        self.assertIn("mara/O-side", side_ids)
        self.assertNotIn("mara/O-fresh", side_ids)
        self.assertEqual([], self.asks(token=NOSESSION_READ))

    def test_auto_start_state_in_work(self):
        self.add_obj("mara/O1")
        st, body = self.put_auto_start("mara", False)
        self.assertEqual(200, st, body)
        w = self.work()
        self.assertTrue(w["auto_start"]["stopped"])
        c = self.cand(w, "mara/O1")
        self.assertFalse(c["auto"])
        self.assertIn("auto-start stopped", c["auto_reasons"])
        self.put_auto_start("mara", True)
        w2 = self.work()
        self.assertFalse(w2["auto_start"]["stopped"])
        self.assertTrue(self.cand(w2, "mara/O1")["auto"])

    def test_context_dispatchable_verdict(self):
        self.add_goal()
        self.add_quest()
        self.add_obj("mara/O0", status="done", goal_id="mara/G1", quest="mara/G1/Q1")
        self.evidence("mara/O0")
        self.add_obj("mara/O1", goal_id="mara/G1", quest="mara/G1/Q1",
                     parent="mara/O0", depends_on=["mara/O0"],
                     done_check="jig record", title="Context work")
        self.add_obj("mara/O2", goal_id="mara/G1", quest="mara/G1/Q1",
                     depends_on=["mara/O1"], title="Blocked context work")
        st, ctx = req(self.port, "GET", "/v1/leaders/mara/objectives/mara/O1/context",
                      token=MAIN_READ)
        self.assertEqual(200, st, ctx)
        self.assertTrue(ctx["dispatchable"], ctx)
        self.assertEqual([], ctx["dispatchable_reasons"])
        self.assertEqual("mara/G1", ctx["goal"]["id"])
        self.assertEqual("done line", ctx["quest"]["done_when"])
        self.assertEqual("done line", ctx["finish_line"])
        self.assertEqual("2026-02-01", ctx["deadline"])
        self.assertEqual("jig record", ctx["objective"]["done_check"])
        self.assertEqual("mara/O0", ctx["parent"]["id"])
        self.assertEqual(["mara/O0"], [d["id"] for d in ctx["depends_on"]])
        st, ctx2 = req(self.port, "GET", "/v1/leaders/mara/objectives/mara/O2/context",
                       token=MAIN_READ)
        self.assertEqual(200, st, ctx2)
        self.assertFalse(ctx2["dispatchable"])
        self.assertTrue(any("not done" in r for r in ctx2["dispatchable_reasons"]))

    def test_ranking_all_tiers_focus_order_ties_and_capped_client(self):
        self.add_goal("mara/G1", priority=2, review_date="2026-03-01")
        self.add_quest("mara/G1/Q1")
        self.add_quest("mara/G1/Q2")
        self.repo.set_focus("mara", ["mara/G1/Q2", "mara/G1/Q1"])
        self.add_quest("mara/G1/Q3")  # unfocused: tier 3 unless tier 0/1
        self.signal("client-cap", "codex", {"until": "2026-01-21T00:00:00-08:00"})
        unfocused = {"goal_id": "mara/G1", "quest": "mara/G1/Q3"}
        focused1 = {"goal_id": "mara/G1", "quest": "mara/G1/Q1"}
        self.add_obj("mara/Orev", status="review", waiting_on="owner",
                     title="Returned", **unfocused)
        self.add_obj("mara/Odue", check_by="2026-01-19", title="Due", **unfocused)
        self.add_obj("mara/Oup", keys=["box:uptime"], title="Plain", **unfocused)
        self.add_obj("mara/Of2", quest="mara/G1/Q2", goal_id="mara/G1",
                     title="Focused second quest")
        self.add_obj("mara/Of1", title="Focused first quest", **focused1)
        # tier 3 pair tied on check_by: oldest ID date wins (2026-01-02 < 2026-01-05)
        self.add_obj("mara/2026-01-05-zlate", check_by="2026-02-01",
                     client="any", title="Late id", **unfocused)
        self.add_obj("mara/2026-01-02-aearly", check_by="2026-02-01",
                     client="codex", title="Early id", **unfocused)
        w = self.work()
        order = self.cand_ids(w)
        # NOT-1623: the overdue ordinary active item (waiting_on none)
        # keeps its normal tier 3 instead of jumping to tier 0, so the
        # return leads, then uptime, then focused quests in focus order,
        # then the tier-3 rest in date order (Odue's 2026-01-19 first).
        self.assertEqual(
            ["mara/Orev", "mara/Oup", "mara/Of2", "mara/Of1", "mara/Odue",
             "mara/2026-01-02-aearly", "mara/2026-01-05-zlate"], order, order)
        tiers = {c["objective_id"]: c["tier"] for c in w["candidates"]}
        self.assertEqual([0, 1, 2, 2, 3, 3, 3],
                         [tiers[i] for i in order])
        # capped codex: specific codex falls back to cursor; any -> claude
        self.assertEqual("cursor", self.cand(w, "mara/2026-01-02-aearly")["assigned_client"])
        self.assertEqual("claude", self.cand(w, "mara/2026-01-05-zlate")["assigned_client"])
        for _ in range(9):  # ten identical reads in total
            self.assertEqual(order, self.cand_ids(self.work()))

    def test_overdue_active_items_keep_normal_tier_review_first(self):
        # NOT-1623, fixed clock NOW=2026-01-20: a review precedes a
        # focused active item with an old check, which precedes an
        # unfocused active item with an even earlier check — matching
        # the files ranking (R31), not a blanket past-check promotion.
        self.add_goal("mara/G1", priority=1, review_date="2026-03-01")
        self.add_quest("mara/G1/Qf")
        self.add_quest("mara/G1/Qu")
        self.repo.set_focus("mara", ["mara/G1/Qf"])
        focused = {"goal_id": "mara/G1", "quest": "mara/G1/Qf"}
        unfocused = {"goal_id": "mara/G1", "quest": "mara/G1/Qu"}
        self.add_obj("mara/Orev", status="review", waiting_on="owner",
                     title="Returned", **unfocused)
        self.add_attempt("mara/Orev", "mara/Orev/A1", "tier-review-run")
        self.signal("run", "tier-review-run", {"state": "complete"})
        self.add_result("tier-review-run")
        self.add_obj("mara/Ofocused-old", check_by="2026-01-10",
                     title="Focused overdue", **focused)
        self.add_obj("mara/Ounfocused-old", check_by="2026-01-05",
                     title="Unfocused overdue", **unfocused)
        # non-due controls: future checks stay in their normal tiers too
        self.add_obj("mara/Ofocused-future", check_by="2026-02-01",
                     title="Focused not due", **focused)
        self.add_obj("mara/Ounfocused-future", check_by="2026-02-01",
                     title="Unfocused not due", **unfocused)
        # stable tie pair: same tier and check_by; oldest ID date wins
        self.add_obj("mara/2026-01-09-ztie", check_by="2026-02-10",
                     title="Tie late id", **unfocused)
        self.add_obj("mara/2026-01-02-atie", check_by="2026-02-10",
                     title="Tie early id", **unfocused)
        w = self.work()
        order = self.cand_ids(w)
        self.assertEqual(
            ["mara/Orev", "mara/Ofocused-old", "mara/Ofocused-future",
             "mara/Ounfocused-old", "mara/Ounfocused-future",
             "mara/2026-01-02-atie", "mara/2026-01-09-ztie"], order, order)
        tiers = {c["objective_id"]: c["tier"] for c in w["candidates"]}
        self.assertEqual([0, 2, 2, 3, 3, 3, 3], [tiers[i] for i in order])
        # overdue checks are still visible as due checks (and only those)
        due_ids = [o["id"] for o in w["due_checks"]]
        self.assertIn("mara/Ofocused-old", due_ids)
        self.assertIn("mara/Ounfocused-old", due_ids)
        self.assertNotIn("mara/Ofocused-future", due_ids)
        self.assertNotIn("mara/Ounfocused-future", due_ids)
        self.assertIn("mara/Orev", [o["id"] for o in w["returned"]])
        # repeating GET /work preserves the order as served, no resorting
        for _ in range(3):
            self.assertEqual(order, self.cand_ids(self.work()))

    def test_due_wait_keeps_tier0_handle_future_wait_blocked(self):
        # Files R18/R31 control: a due *waiting* item is a tier-0 handle
        # row; the same wait with a future check is not due and blocks.
        self.add_obj("mara/Odue-wait", waiting_on="other",
                     check_by="2026-01-20", title="Due wait")
        self.add_obj("mara/Ofuture-wait", waiting_on="other",
                     check_by="2026-01-21", title="Future wait")
        self.add_obj("mara/Ofresh", title="Fresh work")
        w = self.work()
        self.assertEqual(0, self.cand(w, "mara/Odue-wait")["tier"])
        self.assertIn("mara/Odue-wait", [o["id"] for o in w["due_checks"]])
        self.assertNotIn("mara/Ofuture-wait", self.cand_ids(w))
        self.assertTrue(any("other" in r
                            for r in self.blocked_reasons(w, "mara/Ofuture-wait")))
        self.assertIn("mara/Ofresh", self.cand_ids(w))

    def test_finished_open_rows_match_node_fixture(self):
        # NOT-1913: the Python work view returns the same six
        # finished_open rows (kind/id/reason/since, in order) as the
        # Node fixture of the same name in runtime/test/work.test.mjs.
        self.add_goal("mara/G1")
        self.add_obj("mara/O-run", title="Run ended fixture")
        self.add_attempt("mara/O-run", "mara/O-run/A1", "run-ended-1",
                         state="accepted")
        self.repo.put_signal({
            "kind": "run", "key": "run-ended-1", "leader": "mara",
            "body": {"state": "complete"},
            "observed_at": "2026-01-19T09:00:00-08:00",
            "version": 1, "extra": {}})
        self.add_obj("mara/O-dealer", title="Dealer done fixture",
                     dealer_issue="dealer-1")
        self.repo.put_signal({
            "kind": "dealer-issue", "key": "dealer-1", "leader": "mara",
            "body": {"state": "done"},
            "observed_at": "2026-01-18T09:00:00-08:00",
            "version": 1, "extra": {}})
        self.add_obj("mara/O-answered", title="Owner answered fixture",
                     waiting_on="owner", check_by="2026-02-01",
                     ask="Fixture question?",
                     asked_at="2026-01-17T09:00:00-08:00")
        self.repo.put_objective_event({
            "id": "mara/O-answered/A1", "objective_id": "mara/O-answered",
            "leader": "mara", "kind": "answer", "body": "fixture answer",
            "at": "2026-01-18T10:00:00-08:00",
            "extra": {"date": "2026-01-18"}})
        self.add_obj("mara/O-wait", title="Wait passed fixture",
                     waiting_on="other", check_by="2026-01-19")
        self.add_quest("mara/G1/Q-idle", by="2026-03-01")
        self.add_obj("mara/O-idle-done", goal_id="mara/G1",
                     quest="mara/G1/Q-idle", status="done", title="Idle done",
                     extra={"done_date": "2026-01-15"})
        self.add_obj("mara/O-idle-canceled", goal_id="mara/G1",
                     quest="mara/G1/Q-idle", status="canceled",
                     title="Idle canceled",
                     extra={"canceled_at": "2026-01-16T09:00:00-08:00"})
        self.add_obj("mara/O-idle-open", goal_id="mara/G1",
                     quest="mara/G1/Q-idle", title="Idle open")
        self.add_attempt("mara/O-idle-open", "mara/O-idle-open/A1",
                         "idle-run", state="failed")
        self.add_quest("mara/G1/Q-past", by="2026-01-10")
        self.add_obj("mara/O-past-open", goal_id="mara/G1",
                     quest="mara/G1/Q-past", title="Past open",
                     waiting_on="other", check_by="2026-02-01")
        w = self.work()
        rows = [{k: r[k] for k in ("kind", "id", "reason", "since")}
                for r in w["finished_open"]]
        self.assertEqual([
            {"kind": "quest", "id": "mara/G1/Q-past",
             "reason": "quest_past_date", "since": "2026-01-11T00:00:00Z"},
            {"kind": "quest", "id": "mara/G1/Q-idle",
             "reason": "quest_idle", "since": "2026-01-16T17:00:00Z"},
            {"kind": "objective", "id": "mara/O-dealer",
             "reason": "dealer_done", "since": "2026-01-18T17:00:00Z"},
            {"kind": "objective", "id": "mara/O-answered",
             "reason": "owner_answered", "since": "2026-01-18T18:00:00Z"},
            {"kind": "objective", "id": "mara/O-wait",
             "reason": "wait_date_passed", "since": "2026-01-19T00:00:00Z"},
            {"kind": "objective", "id": "mara/O-run",
             "reason": "run_ended", "since": "2026-01-19T17:00:00Z"},
        ], rows)
        for row in w["finished_open"]:
            self.assertTrue(row["detail"])
            self.assertNotIn("\n", row["detail"])

    def test_finished_open_repairs_match_node(self):
        # NOT-1913 repair round: a leader evidence line clears its
        # row regardless of wording, settlement evidence (recorded
        # origin) does not clear its own row, a dealer signal for an
        # objective with no dealer_issue creates no dealer_done row,
        # and a failed journal read is diagnosed with its cause
        # while unaffected rows still return. Mirrors the Node test
        # of the same name in runtime/test/work.test.mjs.
        self.add_goal("mara/G1")
        self.add_obj("mara/O-run", title="Run ended fixture")
        self.add_attempt("mara/O-run", "mara/O-run/A1", "run-ended-1",
                         state="accepted")
        self.repo.put_signal({
            "kind": "run", "key": "run-ended-1", "leader": "mara",
            "body": {"state": "complete"},
            "observed_at": "2026-01-19T09:00:00-08:00",
            "version": 1, "extra": {}})
        self.add_obj("mara/O-dealer", title="Dealer done fixture",
                     dealer_issue="dealer-1")
        self.repo.put_signal({
            "kind": "dealer-issue", "key": "dealer-1", "leader": "mara",
            "body": {"state": "done"},
            "observed_at": "2026-01-18T09:00:00-08:00",
            "version": 1, "extra": {}})
        self.add_obj("mara/O-dealer-unrelated",
                     title="Unrelated dealer fixture")
        self.repo.put_signal({
            "kind": "dealer-issue", "key": "mara/O-dealer-unrelated",
            "leader": "mara", "body": {"state": "done"},
            "observed_at": "2026-01-18T09:00:00-08:00",
            "version": 1, "extra": {}})
        self.repo.put_signal({
            "kind": "dealer-issue", "key": "dealer-unrelated-2",
            "leader": "mara",
            "body": {"state": "merged",
                     "objective_id": "mara/O-dealer-unrelated"},
            "observed_at": "2026-01-18T09:00:00-08:00",
            "version": 1, "extra": {}})

        def rows(w):
            return [{k: r[k] for k in ("kind", "id", "reason", "since")}
                    for r in w["finished_open"]]

        def post(path, body, oid):
            st, resp = req(self.port, "POST", path, body=body,
                           token=MAIN_WRITE, headers={
                               "Idempotency-Key": self.key("fo19"),
                               "If-Match": str(
                                   self.repo.get_objective(oid)["version"])})
            self.assertLess(st, 400, resp)
            return resp

        w = self.work()
        self.assertEqual([
            {"kind": "objective", "id": "mara/O-dealer",
             "reason": "dealer_done", "since": "2026-01-18T17:00:00Z"},
            {"kind": "objective", "id": "mara/O-run",
             "reason": "run_ended", "since": "2026-01-19T17:00:00Z"},
        ], rows(w), "unrelated dealer signals create no dealer_done row")

        post("/v1/leaders/mara/objectives/mara/O-run/run-end",
             {"run": "run-ended-1", "state": "complete"}, "mara/O-run")
        w = self.work()
        self.assertIn(
            {"kind": "objective", "id": "mara/O-run",
             "reason": "run_ended", "since": "2026-01-20T20:00:00Z"},
            rows(w), "settlement evidence does not clear its own row")

        post("/v1/leaders/mara/objectives/mara/O-run/evidence",
             {"body": "run-end review pending: stays open for a "
                     "fixture reason"}, "mara/O-run")
        w = self.work()
        self.assertNotIn("mara/O-run", [r["id"] for r in rows(w)],
                         "leader evidence clears regardless of wording")

        def boom():
            raise RuntimeError("fixture journal unreadable")

        self.repo.list_events = boom
        try:
            w = self.work()
        finally:
            del self.repo.list_events
        diags = w.get("diagnostics") or []
        self.assertTrue(any(
            d.get("code") == "journal_events_unreadable"
            and "fixture journal unreadable" in str(d.get("message"))
            for d in diags), diags)
        self.assertIn("mara/O-dealer", [r["id"] for r in rows(w)],
                      "unaffected rows still return")

    def test_finished_open_normal_answer_still_rows(self):
        # NOT-1913 repair: a normal owner answer through the
        # endpoint stores the answer and clears the stored ask.
        # The owner_answered row must still appear (the ask time
        # remains as asked_at); mirrors the Node test of the same
        # name in runtime/test/work.test.mjs.
        self.add_obj("mara/O-normal-answer",
                     title="Normal answer fixture",
                     waiting_on="owner", check_by="2026-02-01",
                     ask="Fixture question?",
                     asked_at="2026-01-17T09:00:00-08:00")

        def rows(w):
            return [{k: r[k] for k in ("kind", "id", "reason", "since")}
                    for r in w["finished_open"]]

        def post(path, body, oid):
            st, resp = req(self.port, "POST", path, body=body,
                           token=MAIN_WRITE, headers={
                               "Idempotency-Key": self.key("fo20"),
                               "If-Match": str(
                                   self.repo.get_objective(oid)["version"])})
            self.assertLess(st, 400, resp)
            return resp

        self.assertEqual([], rows(self.work()),
                         "no row before the answer")
        post("/v1/leaders/mara/objectives/mara/O-normal-answer/answer",
             {"body": "fixture normal answer"}, "mara/O-normal-answer")
        stored = self.repo.get_objective("mara/O-normal-answer")
        self.assertIsNone(stored.get("ask"),
                          "the answer endpoint clears the stored ask")
        self.assertEqual("none", stored.get("waiting_on"))
        self.assertEqual([
            {"kind": "objective", "id": "mara/O-normal-answer",
             "reason": "owner_answered", "since": "2026-01-20T20:00:00Z"},
        ], rows(self.work()),
            "the triggering answer does not clear its own row")
        post("/v1/leaders/mara/objectives/mara/O-normal-answer/evidence",
             {"body": "fixture: stays open after the normal answer"},
             "mara/O-normal-answer")
        self.assertEqual([], rows(self.work()),
                         "leader evidence at/after since clears")

    def test_work_view_shape_no_quarantine_quest_close_empty(self):
        self.add_obj("mara/O1")
        w = self.work()
        for field in ("returned", "due_checks", "candidates", "blocked",
                      "missing_action_class", "handovers_to_accept",
                      "miscellaneous", "groups", "auto_start", "quest_close",
                      "objectives", "claims", "attempts"):
            self.assertIn(field, w)
        self.assertNotIn("quarantined", w)
        self.assertEqual([], w["quest_close"])

    def test_work_view_write_warnings(self):
        # NOT-1927: named wait/merged warnings recomputed from the
        # stored rows; absent when clean.
        self.add_obj("mara/O1")
        w = self.work()
        self.assertNotIn("warnings", w)
        self.add_obj("mara/WARN1", waiting_on="owner")
        self.add_obj("mara/WARN2", waiting_on="owner", check_by="2027-01-02",
                     ask="Which fixture colour?")
        self.add_obj("mara/WARN3", done_tier="merged",
                     done_check="looks fine to me")
        w = self.work()
        codes = {(r["objective_id"], r["code"]) for r in w.get("warnings") or []}
        self.assertIn(("mara/WARN1", "ask_required"), codes)
        self.assertIn(("mara/WARN1", "check_by_required"), codes)
        self.assertIn(("mara/WARN3", "merged_check_unresolvable"), codes)
        self.assertNotIn(("mara/WARN2", "ask_required"), codes)
        self.assertNotIn(("mara/WARN2", "check_by_required"), codes)

    def test_work_view_stale_ask_uses_captured_events_when_second_read_fails(self):
        # NOT-1927 repair: the work-warning stale check must use the
        # events captured in the read snapshot. If the snapshot read
        # (unfiltered) succeeds but a second filtered answer read
        # fails, stale_ask must still be named from the captured
        # events — never silently omitted as "no newer answer".
        self.add_obj("mara/WARNSTALE", waiting_on="owner",
                     check_by="2027-01-02", ask="Approve the fixture?",
                     asked_at="2026-01-10T09:00:00-08:00")
        self.answer("mara/WARNSTALE", "2026-01-12")
        original = self.repo.list_objective_events

        def flaky(objective_id, kind=None):
            if kind == "answer":
                raise RuntimeError("second answer read unavailable")
            return original(objective_id, kind)

        self.repo.list_objective_events = flaky
        try:
            w = self.work()
        finally:
            del self.repo.list_objective_events
        codes = {(r["objective_id"], r["code"]) for r in w.get("warnings") or []}
        self.assertIn(("mara/WARNSTALE", "stale_ask"), codes, w.get("warnings"))
        # The snapshot read succeeded, so no unreadable-events
        # diagnostic is expected for this objective.
        diags = w.get("diagnostics") or []
        self.assertFalse(any(
            d.get("code") == "objective_events_unreadable"
            and d.get("objective_id") == "mara/WARNSTALE"
            for d in diags), diags)


class TestClaims(ServeCase):
    def test_manual_claim_opens_attempt_and_takes_all_keys(self):
        self.add_obj("mara/O1", keys=["k1", "k2"])
        st, body = self.claim("mara/O1")
        self.assertEqual(200, st, body)
        self.assertEqual("k1", body["key"])
        att = self.repo.get_attempt(body["attempt_id"])
        self.assertEqual("manual", att["kind"])
        self.assertEqual("pending", att["state"])
        self.assertEqual("mara/O1", self.repo.get_claim("k2")["objective_id"])

    def test_claim_cross_leader_race_one_winner_409_names_holder(self):
        self.add_obj("mara/O1", keys=["shared-key"], title="Mara shared")
        self.add_obj("jin/O1", session=JIN_SESS, raised_in=JIN_SESS,
                     keys=["shared-key"], title="Jin shared")
        results = {}

        def run(name, fn):
            results[name] = fn()

        threads = [
            threading.Thread(target=run, args=("mara", lambda: self.claim("mara/O1"))),
            threading.Thread(target=run, args=("jin", lambda: self.claim(
                "jin/O1", leader="jin", token=JIN_WRITE))),
        ]
        [t.start() for t in threads]
        [t.join() for t in threads]
        statuses = sorted(r[0] for r in results.values())
        self.assertEqual([200, 409], statuses, results)
        loser = next(r for r in results.values() if r[0] == 409)
        winner_oid = "jin/O1" if results["mara"][0] == 409 else "mara/O1"
        self.assertEqual("key_conflict", loser[1]["code"])
        self.assertIn(winner_oid, loser[1]["message"])

    def test_claim_override_reason_stored(self):
        self.add_obj("mara/O1", keys=["shared"], title="First holder")
        self.add_obj("jin/O1", session=JIN_SESS, raised_in=JIN_SESS,
                     keys=["shared"], title="Second claimant")
        st1, _ = self.claim("mara/O1")
        self.assertEqual(200, st1)
        st2, body2 = self.claim("jin/O1", leader="jin", token=JIN_WRITE,
                                body={"override_reason": "owner approved the switch"})
        self.assertEqual(200, st2, body2)
        claim = self.repo.get_claim("shared")
        self.assertEqual("owner approved the switch",
                         claim["extra"]["override_reason"])
        att = self.repo.get_attempt(body2["attempt_id"])
        self.assertEqual("owner approved the switch",
                         att["extra"]["override_reason"])

    def test_hold_and_closed_quest_ignore_both_overrides(self):
        self.add_goal()
        self.add_quest(state="done", done="2026-01-10")
        self.add_obj("mara/O1", status="hold", keys=["k1"])
        st, body = self.claim("mara/O1", body={
            "override_reason": "try anyway", "session_override": "try anyway"})
        self.assertEqual((422, "on_hold"), (st, body.get("code")), body)
        self.add_obj("mara/O2", goal_id="mara/G1", quest="mara/G1/Q1", keys=["k2"])
        st, body = self.claim("mara/O2", body={
            "override_reason": "try anyway", "session_override": "try anyway"})
        self.assertEqual((422, "closed_quest"), (st, body.get("code")), body)

    def test_claim_dependency_refusal_and_other_session_claim(self):
        self.signal("session", SIDE, {"state": "live"})
        self.add_obj("mara/O0", status="active")
        self.add_obj("mara/O1", depends_on=["mara/O0"], keys=["k1"])
        st, body = self.claim("mara/O1")
        self.assertEqual((422, "blocked_dependency"), (st, body.get("code")), body)
        # NOT-1984: naming another live session no longer refuses the
        # claim — the leader credential is the whole dispatch
        # permission; an explicit override is still recorded.
        self.add_obj("mara/O2", session=SIDE, keys=["k2"])
        st, body = self.claim("mara/O2")
        self.assertEqual(200, st, body)
        first_attempt = body["attempt_id"]
        # A second claim meets the unresolved attempt, named.
        st, body = self.claim("mara/O2")
        self.assertEqual((409, "attempt_unresolved"), (st, body.get("code")), body)
        self.assertIn(first_attempt, body.get("message", ""))
        self.add_obj("mara/O2b", session=SIDE, keys=["k2b"])
        st, body = self.claim("mara/O2b", body={"session_override": "side session handed over"})
        self.assertEqual(200, st, body)
        att = self.repo.get_attempt(body["attempt_id"])
        self.assertEqual("side session handed over", att["extra"]["session_override"])

    def test_claim_other_session_title_overlap(self):
        self.signal("session", SIDE, {"state": "live"})
        self.add_obj("mara/O1", session=SIDE, title="Fix the paint colour picker")
        self.add_obj("mara/O2", session=MAIN, keys=["k9"],
                     title="Fix the paint colour picker now")
        st, body = self.claim("mara/O2")
        self.assertEqual((409, "other_session"), (st, body.get("code")), body)
        st, body = self.claim("mara/O2", body={"session_override": "coordinated with side"})
        self.assertEqual(200, st, body)

    def test_key_free_after_attempt_fails(self):
        self.add_obj("mara/O1", keys=["k1"])
        self.add_obj("mara/O2", keys=["k1"])
        st, body = self.claim("mara/O1")
        self.assertEqual(200, st, body)
        st, _ = self.transition("fail", "mara/O1", body["attempt_id"])
        self.assertEqual(200, st)
        self.assertIsNone(self.repo.get_claim("k1"))
        st, body2 = self.claim("mara/O2")
        self.assertEqual(200, st, body2)

    def test_key_free_after_attempt_expires_unaccepted(self):
        self.add_obj("mara/O1", keys=["k1"])
        self.add_obj("mara/O2", keys=["k1"])
        self.repo.upsert_attempt({
            "id": "mara/O1/A1", "objective_id": "mara/O1", "leader": "mara",
            "kind": "manual", "state": "pending", "run": None, "version": 1,
            "created_at": OLD, "updated_at": OLD, "extra": {}})
        self.repo.upsert_claim({
            "key": "k1", "leader": "mara", "objective_id": "mara/O1",
            "attempt_id": "mara/O1/A1", "run": None, "version": 1,
            "created_at": OLD, "extra": {}})
        st, body = self.claim("mara/O2")
        self.assertEqual(200, st, body)
        old = self.repo.get_attempt("mara/O1/A1")
        self.assertEqual("failed", old["state"])
        self.assertTrue(old["extra"].get("expired"))

    def test_key_free_after_run_ends(self):
        self.add_obj("mara/O1", keys=["k1"])
        self.add_obj("mara/O2", keys=["k1"])
        st, body = self.claim("mara/O1")
        st, acc = self.transition("accept", "mara/O1", body["attempt_id"],
                                  body={"run": "run-9"})
        self.assertEqual(200, st, acc)
        o = self.repo.get_objective("mara/O1")
        st, ended = req(self.port, "POST", "/v1/leaders/mara/objectives/mara/O1/run-end",
                        {"run": "run-9", "state": "complete"}, token=SIGNALS,
                        headers={"Idempotency-Key": self.key("runend"),
                                 "If-Match": str(o["version"])})
        self.assertEqual(200, st, ended)
        self.assertIsNone(self.repo.get_claim("k1"))
        self.assertEqual("complete", self.repo.get_attempt(body["attempt_id"])["state"])
        st, body2 = self.claim("mara/O2")
        self.assertEqual(200, st, body2)

    def test_key_free_after_item_closes(self):
        self.add_obj("mara/O1", keys=["k1"])
        self.add_obj("mara/O2", keys=["k1"])
        st, body = self.claim("mara/O1")
        self.assertEqual(200, st, body)
        rec = dict(self.repo.get_objective("mara/O1"))
        rec["status"] = "done"  # close itself is NOT-1602's job; simulate it
        self.repo.upsert_objective(rec)
        st, body2 = self.claim("mara/O2")
        self.assertEqual(200, st, body2)

    def test_key_still_held_while_run_live_however_long(self):
        self.add_obj("mara/O1", keys=["k1"])
        self.add_obj("mara/O2", keys=["k1"])
        st, body = self.claim("mara/O1")
        st, acc = self.transition("accept", "mara/O1", body["attempt_id"],
                                  body={"run": "run-live"})
        self.assertEqual(200, st, acc)
        att = dict(self.repo.get_attempt(body["attempt_id"]))
        att["created_at"] = "2026-01-01T00:00:00-08:00"  # ancient, but accepted
        self.repo.upsert_attempt(att)
        self.signal("run", "run-live", {"state": "running"})
        st, refused = self.claim("mara/O2")
        self.assertEqual(409, st, refused)
        self.assertEqual("key_conflict", refused["code"])
        self.assertIn("mara/O1", refused["message"])

    def test_list_claims_by_key(self):
        self.add_obj("mara/O1", keys=["k1"])
        st, _ = self.claim("mara/O1")
        self.assertEqual(200, st)
        st, body = req(self.port, "GET", "/v1/claims?key=k1", token=MAIN_READ)
        self.assertEqual(200, st, body)
        self.assertEqual(["mara/O1"], [c["objective_id"] for c in body["items"]])
        st, body = req(self.port, "GET", "/v1/claims?key=nope", token=MAIN_READ)
        self.assertEqual([], body["items"])


class TestAttempts(ServeCase):
    def eligible(self, oid="mara/O1", **over):
        over.setdefault("keys", ["k1"])
        return self.add_obj(oid, **over)

    def test_automatic_attempt_accepted_claims_and_idempotency_key(self):
        self.eligible()
        st, body = self.create_attempt("mara/O1")
        self.assertEqual(201, st, body)
        self.assertEqual("automatic", body["kind"])
        self.assertEqual("pending", body["state"])
        self.assertEqual(body["id"], body["extra"]["idempotency_key"],
                         "caller uses the attempt ID as Runner idempotency key")
        self.assertEqual("mara/O1", self.repo.get_claim("k1")["objective_id"])
        self.assertEqual(body["id"], self.repo.get_claim("k1")["attempt_id"])

    def test_attempt_refused_missing_action_class_but_manual_claim_ok(self):
        self.eligible(action_class=None)
        st, body = self.create_attempt("mara/O1")
        self.assertEqual((422, "not_auto_startable"), (st, body.get("code")), body)
        w = self.work()
        self.assertIn("mara/O1", self.cand_ids(w))

    def test_attempt_refused_when_stopped_and_accepted_when_enabled(self):
        self.eligible()
        self.put_auto_start("mara", False)
        st, body = self.create_attempt("mara/O1")
        self.assertEqual((409, "auto_start_stopped"), (st, body.get("code")), body)
        self.put_auto_start("mara", True)
        st, body = self.create_attempt("mara/O1")
        self.assertEqual(201, st, body)

    def test_attempt_other_session_admitted_and_second_unresolved(self):
        # NOT-1984: another session's Objective admits under this
        # leader's credential; the second admission is refused by
        # the unresolved attempt, named in the refusal.
        self.add_obj("mara/O1", session=SIDE, keys=["k1"])
        st, body = self.create_attempt("mara/O1")
        self.assertEqual(201, st, body)
        first_attempt = body["id"]
        st, body = self.create_attempt("mara/O1")
        self.assertEqual((409, "attempt_unresolved"), (st, body.get("code")), body)
        self.assertIn(first_attempt, body.get("message", ""))
        self.eligible("mara/O2", keys=["k2"])
        st, body = self.create_attempt("mara/O2")
        self.assertEqual(201, st, body)
        st, body = self.create_attempt("mara/O2")
        self.assertEqual((409, "attempt_unresolved"), (st, body.get("code")), body)

    def test_attempt_refused_dealer_dependency_and_shared_key(self):
        self.add_obj("mara/O0", status="active")
        self.eligible("mara/O1", keys=["k1"], depends_on=["mara/O0"])
        st, body = self.create_attempt("mara/O1")
        self.assertEqual((422, "blocked_dependency"), (st, body.get("code")), body)
        self.eligible("mara/O2", keys=["k2"], dealer_issue="dealer-1")
        self.signal("dealer-issue", "dealer-1", {"state": "live"})
        st, body = self.create_attempt("mara/O2")
        self.assertEqual((422, "not_auto_startable"), (st, body.get("code")), body)
        self.eligible("mara/O3", keys=["shared"])
        self.eligible("mara/O4", keys=["shared"])
        st, body = self.create_attempt("mara/O3")
        self.assertEqual((409, "key_conflict"), (st, body.get("code")), body)

    def test_twenty_concurrent_attempts_exactly_one(self):
        self.eligible()
        results = []
        lock = threading.Lock()

        def run():
            # A burst of simultaneous connects can overflow the listen
            # backlog and reset a connection before any response; retry
            # transport failures (as the concurrent settle-record tests
            # do) so a dropped connection is not counted as a refusal.
            for _try in range(10):
                try:
                    st, body = self.create_attempt("mara/O1")
                    break
                except Exception:
                    continue
            else:
                st, body = 599, {}
            with lock:
                results.append((st, body.get("code")))

        threads = [threading.Thread(target=run) for _ in range(20)]
        [t.start() for t in threads]
        [t.join() for t in threads]
        self.assertEqual(1, [r[0] for r in results].count(201), results)
        self.assertEqual(19, [r for r in results if r == (409, "attempt_unresolved")].__len__())
        self.assertEqual(1, len(self.repo.list_attempts("mara/O1")))

    def test_accept_records_run_once_replay_and_conflict(self):
        self.eligible()
        st, att = self.create_attempt("mara/O1")
        aid = att["id"]
        st, acc = self.transition("accept", "mara/O1", aid, body={"run": "run-1"})
        self.assertEqual(200, st, acc)
        self.assertEqual(("accepted", "run-1"), (acc["state"], acc["run"]))
        self.assertEqual("run-1", self.repo.get_claim("k1")["run"])
        st, replay = self.transition("accept", "mara/O1", aid, body={"run": "run-1"})
        self.assertEqual(200, st, replay)
        self.assertEqual(acc["version"], replay["version"], "replay returns stored result")
        st, conflict = self.transition("accept", "mara/O1", aid, body={"run": "run-2"})
        self.assertEqual(422, st, conflict)

    def test_uncertain_keeps_claims_reconcile_none_stays_uncertain(self):
        self.eligible()
        st, att = self.create_attempt("mara/O1")
        st, unc = self.transition("uncertain", "mara/O1", att["id"])
        self.assertEqual(200, st, unc)
        self.assertEqual("uncertain", unc["state"])
        self.assertIsNotNone(self.repo.get_claim("k1"), "uncertain keeps the claims")
        st, rec = self.transition("reconcile", "mara/O1", att["id"])
        self.assertEqual(200, st, rec)
        self.assertEqual("uncertain", rec["state"], "no Runner row: stays uncertain")

    def test_reconcile_matching_runner_row_accepts_once(self):
        self.eligible()
        st, att = self.create_attempt("mara/O1")
        self.transition("uncertain", "mara/O1", att["id"])
        self.repo.put_result({
            "run": "runner-9", "leader": "mara",
            "result": {"schema": "agent-result/1", "run": "runner-9",
                       "status": "complete", "summary": "did it"},
            "received_at": NOW, "extra": {"idempotency_key": att["id"]}})
        st, rec = self.transition("reconcile", "mara/O1", att["id"])
        self.assertEqual(200, st, rec)
        self.assertEqual(("accepted", "runner-9"), (rec["state"], rec["run"]))
        self.assertEqual("runner-9", self.repo.get_claim("k1")["run"])
        st, replay = self.transition("reconcile", "mara/O1", att["id"])
        self.assertEqual(200, st, replay)
        self.assertEqual(rec["version"], replay["version"])

    def test_expired_attempt_accept_refused_and_claims_gone(self):
        self.eligible()
        st, att = self.create_attempt("mara/O1")
        self.assertEqual(201, st, att)
        rec = dict(self.repo.get_attempt(att["id"]))
        rec["created_at"] = OLD
        self.repo.upsert_attempt(rec)
        st, refused = self.transition("accept", "mara/O1", att["id"],
                                      body={"run": "run-late"})
        self.assertEqual((422, "attempt_expired"), (st, refused.get("code")), refused)
        after = self.repo.get_attempt(att["id"])
        self.assertEqual("failed", after["state"])
        self.assertIsNone(self.repo.get_claim("k1"))

    def test_fail_and_complete_release_claims(self):
        self.eligible("mara/O1", keys=["k1"])
        st, att = self.create_attempt("mara/O1")
        st, done = self.transition("fail", "mara/O1", att["id"])
        self.assertEqual(200, st, done)
        self.assertIsNone(self.repo.get_claim("k1"))
        self.eligible("mara/O2", keys=["k2"])
        st, att2 = self.create_attempt("mara/O2")
        self.transition("accept", "mara/O2", att2["id"], body={"run": "run-c"})
        st, comp = self.transition("complete", "mara/O2", att2["id"])
        self.assertEqual(200, st, comp)
        self.assertIsNone(self.repo.get_claim("k2"))


class TestSignals(ServeCase):
    def test_put_each_signal_kind_and_unknown_kind_refused(self):
        for kind, key, body in (
                ("run", "run-1", {"state": "running"}),
                ("session", MAIN, {"state": "live", "main": True}),
                ("dealer-issue", "dealer-1", {"state": "queued"}),
                ("client-cap", "codex", {"until": "2026-01-21T00:00:00-08:00"})):
            st, resp = self.put_signal_api(kind, key, body)
            self.assertEqual(200, st, resp)
            self.assertEqual(kind, resp["kind"])
            stored = self.repo.get_signal(kind, key)
            self.assertEqual(body["state"] if "state" in body else body["until"],
                             (stored["body"].get("state") or stored["body"].get("until")))
        st, resp = self.put_signal_api("bogus", "x", {"state": "live"})
        self.assertEqual(422, st, resp)
        self.assertEqual("validation_failed", resp["code"])


class TestPerformance(ServeCase):
    def test_work_150_objectives_under_200ms_no_outbound(self):
        for i in range(150):
            self.add_obj(f"mara/O{i:03d}", title=f"Bulk work {i}",
                         keys=[f"bulk-{i}"])
        original_connect = socket.socket.connect
        seen = []

        def trap(sock, address):
            seen.append(address)
            if address != ("127.0.0.1", self.port):
                raise AssertionError(f"outbound connection attempted: {address!r}")
            return original_connect(sock, address)

        socket.socket.connect = trap
        try:
            start = time.perf_counter()
            w = self.work()
            elapsed = time.perf_counter() - start
        finally:
            socket.socket.connect = original_connect
        self.assertEqual(150, len(w["candidates"]))
        self.assertLess(elapsed, 0.2, f"GET /work took {elapsed:.3f}s")
        self.assertTrue(seen, "trap saw the loopback test connection")
        self.assertTrue(all(a == ("127.0.0.1", self.port) for a in seen), seen)


if __name__ == "__main__":
    unittest.main()

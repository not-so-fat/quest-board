"""NOT-1629: scheduled routines fire inside the local quest service.

With no hosted service involved, a test clock is advanced through a
06:00 local occurrence: exactly one routine Objective, one wake event
and (after the run is settled through the existing result/record
grading path) one graded result appear on the board, across tick
retries and a service restart. While paused nothing fires; after
resume the next day's occurrence produces a distinct graded result.
Manual fire stays separate from scheduled occurrences, and a routine
owned by the hosted scheduler is never fired locally.

This file deliberately imports only modules that exist at the issue
base (clock, http_api, repository, sqlite_repository, client) and
exercises the behaviour over HTTP, so reverting the implementation
fails with criterion-specific assertions (404 no-route), not an
import error for the new routine code.
"""
import http.client
import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "src"))

from quest_service.clock import FixedClock  # noqa: E402
from quest_service.client import QuestClient  # noqa: E402
from quest_service.http_api import make_server, seed_token  # noqa: E402
from quest_service.sqlite_repository import SQLiteRepository  # noqa: E402


ADMIN = "rou-admin-secret"
WRITE = "rou-write-secret"     # mara, session claude:s1
READ = "rou-read-secret"
SIGNALS = "rou-signals-secret"
ROUTINE_TOK = "rou-routine-secret"


class MutableClock(FixedClock):
    """FixedClock whose instant tests can advance."""

    def set_iso(self, iso):
        self._dt = FixedClock(iso)._dt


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


def make_test_server(port_host, repo, clock):
    try:
        return make_server(port_host, 0, repo, mode="serve", clock=clock,
                           routine_tick_interval=0)
    except TypeError:  # base implementation has no ticker knob yet
        return make_server(port_host, 0, repo, mode="serve", clock=clock)


class RoutineCase(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.db_path = str(Path(self._tmp.name) / "routines.db")
        self.clock = MutableClock("2026-01-16T05:59:00-08:00")
        self.repo = SQLiteRepository(self.db_path)
        self._seed(self.repo)
        self._start()
        self._k = 0

    def tearDown(self):
        self._stop()
        self._tmp.cleanup()

    def _seed(self, repo):
        seed_token(repo, ADMIN, None, ["admin"])
        seed_token(repo, WRITE, "mara", ["write:mara", "read:mara"], session="claude:s1")
        seed_token(repo, READ, "mara", ["read:mara"])
        seed_token(repo, SIGNALS, None, ["signals", "read:mara"])
        seed_token(repo, ROUTINE_TOK, "mara", ["routine:mara"])
        repo.upsert_goal({"id": "mara/G1", "leader": "mara", "title": "Goal one",
                          "state": "active", "version": 1, "extra": {}})
        repo.upsert_quest({"id": "mara/G1/Q1", "leader": "mara", "goal_id": "mara/G1",
                           "title": "Quest one", "state": "active",
                           "done_when": "the routine result is graded",
                           "version": 1, "extra": {}})

    def _start(self):
        self.server = make_test_server("127.0.0.1", self.repo, self.clock)
        self.port = self.server.server_address[1]
        self._thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self._thread.start()

    def _stop(self):
        self.server.shutdown()
        self.server.server_close()
        self._thread.join(timeout=5)
        if hasattr(self.repo, "close"):
            self.repo.close()

    def restart(self):
        """Restart the service on the same SQLite store (same clock)."""
        self._stop()
        self.repo = SQLiteRepository(self.db_path)
        self._start()

    def call(self, method, path, body=None, token=WRITE, version=None, key=None):
        self._k += 1
        headers = {}
        if method != "GET":
            headers["Idempotency-Key"] = key or f"rou-k-{self._k}"
        if version is not None:
            headers["If-Match"] = str(version)
        return req(self.port, method, path, body, token=token, headers=headers)

    def client(self, token=WRITE):
        return QuestClient(f"http://127.0.0.1:{self.port}", token)

    # -- helpers ------------------------------------------------------
    def create_routine(self, rid="nightly", **over):
        body = {
            "id": rid, "title": "Nightly routine", "instructions": "Run the nightly check",
            "schedule": {"type": "daily", "time": "06:00"},
            "timezone": "America/Los_Angeles",
            "goal_id": "mara/G1", "quest": "mara/G1/Q1",
            "done_tier": "verified", "done_check": "verified entries pass now",
        }
        body.update(over)
        return self.call("POST", "/v1/leaders/mara/routines", body)

    def tick(self, at_iso):
        self.clock.set_iso(at_iso)
        return self.call("POST", "/v1/leaders/mara/routines/tick", {})

    def routine_objectives(self, rid="nightly"):
        return [o for o in self.repo.list_objectives("mara")
                if o.get("routine_id") == rid]

    def wake_events(self):
        return [e for e in self.repo.list_events() if e.get("type") == "routine.fired"]

    def grade(self, oid, run):
        """Settle a run through the existing result/record grading path."""
        self.repo.upsert_attempt({
            "id": f"{oid}/A1", "objective_id": oid, "leader": "mara",
            "kind": "automatic", "state": "pending", "run": run,
            "version": 1, "created_at": self.clock.now_iso(),
            "updated_at": self.clock.now_iso(), "extra": {}})
        result = {
            "schema": "agent-result/1", "run": run, "status": "complete",
            "summary": f"routine run {run} finished", "ledger": oid,
            "outcome": "done",
            "verified": [{"claim": "nightly check ran",
                          "failed_first": "no run existed before firing",
                          "passes_now": "checked and passing"}],
        }
        st, body = self.call("POST", f"/v1/runs/{run}/result", result, token=SIGNALS)
        self.assertEqual(201, st, body)
        version = self.repo.get_objective(oid)["version"]
        st, body = self.call("POST", f"/v1/leaders/mara/objectives/{oid}/record",
                             {"source": run}, version=version)
        self.assertEqual(200, st, body)
        return body

    def board(self):
        st, body = self.call("GET", "/v1/leaders/mara/board", token=READ)
        self.assertEqual(200, st, body)
        return body

    def board_objective_ids(self):
        ids = []
        for goal in self.board().get("goals") or []:
            ids += [o["id"] for o in goal.get("objectives") or []]
        return ids


class TestScheduledFiring(RoutineCase):
    def test_one_objective_one_wake_one_grade_across_retry_restart_pause_resume(self):
        st, routine = self.create_routine()
        self.assertEqual(201, st, routine)
        self.assertEqual("nightly", routine["id"])
        self.assertEqual("mara", routine["leader"])
        self.assertEqual({"type": "daily", "time": "06:00"}, routine["schedule"])
        self.assertEqual("America/Los_Angeles", routine["timezone"])
        self.assertEqual("Run the nightly check", routine["instructions"])
        self.assertTrue(routine["enabled"])
        self.assertEqual("local", routine.get("scheduler"))

        # Before 06:00 local: nothing due.
        st, ticked = self.tick("2026-01-16T05:59:00-08:00")
        self.assertEqual(200, st, ticked)
        self.assertEqual([], ticked["fired"])
        self.assertEqual([], self.routine_objectives())
        self.assertEqual([], self.wake_events())

        # Through 06:00: exactly one Objective and one wake.
        st, ticked = self.tick("2026-01-16T06:00:00-08:00")
        self.assertEqual(200, st, ticked)
        self.assertEqual(1, len(ticked["fired"]), ticked)
        fired = ticked["fired"][0]
        self.assertEqual("routine", fired["form"])
        self.assertEqual("nightly", fired["routine_id"])
        self.assertEqual("mara/nightly@2026-01-16T06:00:00-08:00", fired["routine_firing_id"])
        self.assertTrue(fired["wake"])
        self.assertEqual(1, len(self.routine_objectives()))
        self.assertEqual(1, len(self.wake_events()))
        self.assertEqual(fired["id"], self.wake_events()[0]["entity_id"])
        self.assertIn(fired["id"], self.board_objective_ids())

        # Retry at the same instant: still one of each.
        st, ticked = self.tick("2026-01-16T06:00:00-08:00")
        self.assertEqual(200, st, ticked)
        self.assertEqual([], ticked["fired"])
        self.assertEqual(1, len(self.routine_objectives()))
        self.assertEqual(1, len(self.wake_events()))

        # Restart on the same store, retry again: still one of each.
        self.restart()
        st, ticked = self.tick("2026-01-16T06:05:00-08:00")
        self.assertEqual(200, st, ticked)
        self.assertEqual([], ticked["fired"])
        self.assertEqual(1, len(self.routine_objectives()))
        self.assertEqual(1, len(self.wake_events()))

        # Grade the run via the existing record/grading path.
        recorded = self.grade(fired["id"], "run-day1")
        self.assertEqual("done", recorded["status"])
        self.assertEqual("pass", recorded["grade"]["state"])
        goal = self.board()["goals"][0]
        done_entries = [{"id": d["id"], "title": d["title"]}
                        for d in goal.get("done") or []]
        self.assertIn({"id": fired["id"], "title": fired["title"]}, done_entries)
        # persisted routine shows the fired occurrence
        persisted = self.repo.get_routine("mara", "nightly")
        self.assertEqual("2026-01-16T06:00:00-08:00", persisted["last_fired_due"])

        # Paused: the next 06:00 passes with no Objective and no wake.
        routine = self.repo.get_routine("mara", "nightly")
        st, paused = self.call("POST", "/v1/leaders/mara/routines/nightly/pause", {},
                               version=routine["version"])
        self.assertEqual(200, st, paused)
        self.assertFalse(paused["enabled"])
        st, ticked = self.tick("2026-01-17T06:00:00-08:00")
        self.assertEqual(200, st, ticked)
        self.assertEqual([], ticked["fired"])
        self.assertEqual(1, len(self.routine_objectives()))
        self.assertEqual(1, len(self.wake_events()))

        # Resume: the next day's occurrence fires as a distinct result.
        routine = self.repo.get_routine("mara", "nightly")
        st, resumed = self.call("POST", "/v1/leaders/mara/routines/nightly/resume", {},
                                version=routine["version"])
        self.assertEqual(200, st, resumed)
        self.assertTrue(resumed["enabled"])
        st, ticked = self.tick("2026-01-18T06:00:00-08:00")
        self.assertEqual(200, st, ticked)
        self.assertEqual(1, len(ticked["fired"]), ticked)
        day3 = ticked["fired"][0]
        self.assertNotEqual(fired["id"], day3["id"])
        self.assertEqual("mara/nightly@2026-01-18T06:00:00-08:00", day3["routine_firing_id"])
        self.assertEqual(2, len(self.routine_objectives()))
        self.assertEqual(2, len(self.wake_events()))

        recorded3 = self.grade(day3["id"], "run-day3")
        self.assertEqual("done", recorded3["status"])
        self.assertEqual("pass", recorded3["grade"]["state"])
        done_ids = [d["id"] for d in self.board()["goals"][0].get("done") or []]
        self.assertIn(fired["id"], done_ids)
        self.assertIn(day3["id"], done_ids)

        # A late retry of day 3 still cannot duplicate it.
        st, ticked = self.tick("2026-01-18T07:30:00-08:00")
        self.assertEqual([], ticked["fired"])
        self.assertEqual(2, len(self.routine_objectives()))
        self.assertEqual(2, len(self.wake_events()))

    def test_manual_fire_is_separate_from_scheduled_occurrence(self):
        st, routine = self.create_routine()
        self.assertEqual(201, st, routine)

        st, manual = self.call("POST", "/v1/leaders/mara/routines/nightly/fire", {})
        self.assertEqual(201, st, manual)
        self.assertIn("@manual-", manual["routine_firing_id"])
        self.assertEqual(1, len(self.routine_objectives()))
        # Manual fire does not consume the scheduled occurrence.
        st, ticked = self.tick("2026-01-16T06:00:00-08:00")
        self.assertEqual(200, st, ticked)
        self.assertEqual(1, len(ticked["fired"]), ticked)
        self.assertEqual("mara/nightly@2026-01-16T06:00:00-08:00",
                         ticked["fired"][0]["routine_firing_id"])
        self.assertEqual(2, len(self.routine_objectives()))

        # Manual fire still works while paused; scheduled does not fire.
        routine = self.repo.get_routine("mara", "nightly")
        st, paused = self.call("POST", "/v1/leaders/mara/routines/nightly/pause", {},
                               version=routine["version"])
        self.assertEqual(200, st, paused)
        st, manual2 = self.call("POST", "/v1/leaders/mara/routines/nightly/fire", {})
        self.assertEqual(201, st, manual2)
        self.assertNotEqual(manual["routine_firing_id"], manual2["routine_firing_id"])
        st, ticked = self.tick("2026-01-17T06:00:00-08:00")
        self.assertEqual([], ticked["fired"])
        self.assertEqual(3, len(self.routine_objectives()))

    def test_hosted_scheduler_and_creation_cursor(self):
        # A hosted-scheduler routine is persisted but never fired locally.
        st, hosted = self.create_routine("hosted-one", scheduler="hosted")
        self.assertEqual(201, st, hosted)
        self.assertEqual("hosted", hosted["scheduler"])
        st, ticked = self.tick("2026-01-16T06:00:00-08:00")
        self.assertEqual(200, st, ticked)
        self.assertEqual([], ticked["fired"])
        reasons = {s["routine_id"]: s["reason"] for s in ticked.get("skipped") or []}
        self.assertEqual("hosted_scheduler", reasons.get("hosted-one"))
        self.assertEqual([], self.routine_objectives("hosted-one"))

        # Created after today's due instant: no retroactive firing today,
        # but tomorrow's occurrence fires.
        self.clock.set_iso("2026-01-16T07:00:00-08:00")
        st, late = self.create_routine("late-one")
        self.assertEqual(201, st, late)
        st, ticked = self.tick("2026-01-16T07:05:00-08:00")
        self.assertEqual([], [f for f in ticked["fired"]
                              if f.get("routine_id") == "late-one"])
        st, ticked = self.tick("2026-01-17T06:00:00-08:00")
        fired = [f for f in ticked["fired"] if f.get("routine_id") == "late-one"]
        self.assertEqual(1, len(fired), ticked)
        self.assertEqual("mara/late-one@2026-01-17T06:00:00-08:00", fired[0]["routine_firing_id"])

    def test_weekly_schedule_fires_on_its_weekday(self):
        # 2026-01-16 is a Friday (weekday 4).
        st, routine = self.create_routine(
            "weekly", schedule={"type": "weekly", "time": "06:00", "weekdays": [4]})
        self.assertEqual(201, st, routine)
        # First tick is Saturday: Friday's occurrence is the latest due
        # and fires (catch-up of one occurrence, never Saturday's).
        st, ticked = self.tick("2026-01-17T06:00:00-08:00")  # Saturday
        fired = [f for f in ticked["fired"] if f.get("routine_id") == "weekly"]
        self.assertEqual(1, len(fired), ticked)
        self.assertEqual("mara/weekly@2026-01-16T06:00:00-08:00",
                         fired[0]["routine_firing_id"])
        st, ticked = self.tick("2026-01-23T06:00:00-08:00")  # next Friday
        fired = [f for f in ticked["fired"] if f.get("routine_id") == "weekly"]
        self.assertEqual(1, len(fired), ticked)
        self.assertEqual("mara/weekly@2026-01-23T06:00:00-08:00",
                         fired[0]["routine_firing_id"])


class TestRoutineClientAndValidation(RoutineCase):
    def test_client_create_list_pause_resume_tick(self):
        c = self.client()
        created = c.createRoutine("mara", {
            "id": "client-routine", "title": "Client routine",
            "instructions": "Check the thing", "schedule": "06:00",
            "timezone": "America/Los_Angeles", "quest": "misc"})
        self.assertEqual("client-routine", created["id"])
        self.assertEqual({"type": "daily", "time": "06:00"}, created["schedule"])

        listed = c.listRoutines("mara")
        self.assertEqual(["client-routine"],
                         [r["id"] for r in listed["items"]])

        paused = c.pauseRoutine("mara", "client-routine",
                                expected_version=created["version"])
        self.assertFalse(paused["enabled"])
        resumed = c.resumeRoutine("mara", "client-routine",
                                  expected_version=paused["version"])
        self.assertTrue(resumed["enabled"])

        self.clock.set_iso("2026-01-16T06:00:00-08:00")
        ticked = c.tickRoutines("mara")
        self.assertEqual(1, len([f for f in ticked["fired"]
                                 if f["routine_id"] == "client-routine"]), ticked)

        manual = c.fireRoutine("mara", "client-routine")
        self.assertIn("@manual-", manual["routine_firing_id"])

    def test_create_validation_refusals(self):
        cases = [
            ({"timezone": "Nowhere/Special"}, "timezone"),
            ({"schedule": {"type": "daily", "time": "25:99"}}, "schedule"),
            ({"schedule": {"type": "fortnightly", "time": "06:00"}}, "schedule"),
            ({"instructions": "  "}, "instructions"),
            ({"id": "bad/id"}, "id"),
        ]
        for over, field in cases:
            with self.subTest(field=field, over=over):
                body = {"id": "victim", "title": "Victim routine",
                        "instructions": "Do the victim thing",
                        "schedule": {"type": "daily", "time": "06:00"},
                        "timezone": "America/Los_Angeles"}
                body.update(over)
                st, resp = self.call("POST", "/v1/leaders/mara/routines", body)
                self.assertEqual(422, st, resp)
                self.assertIsNone(self.repo.get_routine("mara", "victim"))

    def test_pause_missing_routine_404(self):
        st, resp = self.call("POST", "/v1/leaders/mara/routines/nope/pause", {})
        self.assertEqual(404, st, resp)

    def test_quest_cli_routines(self):
        env = dict(os.environ)
        env["PYTHONPATH"] = str(ROOT / "src")
        proc = subprocess.run(
            [sys.executable, "-m", "quest_service.cli", "quest",
             "--base-url", f"http://127.0.0.1:{self.port}", "--token", WRITE, "--json",
             "routines", "create", "--leader", "mara", "--id", "cli-routine",
             "--title", "CLI routine", "--instructions", "Do the CLI thing",
             "--schedule", "06:00", "--timezone", "America/Los_Angeles",
             "--quest", "misc"],
            capture_output=True, text=True, env=env, cwd=str(ROOT))
        self.assertEqual(0, proc.returncode, proc.stdout + proc.stderr)
        created = json.loads(proc.stdout)
        self.assertEqual("cli-routine", created["id"])
        proc = subprocess.run(
            [sys.executable, "-m", "quest_service.cli", "quest",
             "--base-url", f"http://127.0.0.1:{self.port}", "--token", WRITE, "--json",
             "routines", "list", "--leader", "mara"],
            capture_output=True, text=True, env=env, cwd=str(ROOT))
        self.assertEqual(0, proc.returncode, proc.stdout + proc.stderr)
        listed = json.loads(proc.stdout)
        self.assertIn("cli-routine", [r["id"] for r in listed["items"]])


if __name__ == "__main__":
    unittest.main()

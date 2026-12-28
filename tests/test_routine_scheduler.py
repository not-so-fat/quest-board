"""NOT-1629: scheduled routines fire inside the quest service.

With hosted Tack unreachable, advancing the service clock through
06:00 local fires exactly one routine Objective (one wake, one
graded result on the board) across tick retries and a service
restart on the same SQLite store; nothing fires while paused; a
distinct Objective fires the next day after resume. Manual fire
stays separate from the scheduled occurrence, and a routine never
has both schedulers enabled.

This file deliberately imports only modules that exist at the issue
base (clock, client, http_api, repository, sqlite_repository) and
drives the real HTTP service, so reverting the implementation to
base fails with criterion-specific assertions (404 no route /
AttributeError for the missing client methods), not a uniform
ModuleNotFoundError for a new module.
"""
import http.client
import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "src"))

from quest_service.client import QuestApiError, QuestClient  # noqa: E402
from quest_service.clock import PT  # noqa: E402
from quest_service.http_api import make_server, seed_token  # noqa: E402
from quest_service.repository import InMemoryRepository  # noqa: E402
from quest_service.sqlite_repository import SQLiteRepository  # noqa: E402

WRITE = "qs-routine-write"
SIGNALS = "qs-routine-signals"
SESSION = "claude:session-mara-1"
TZ = "America/Los_Angeles"


class SettableClock:
    """Injectable test clock the test advances through due instants."""

    def __init__(self, iso):
        self.set(iso)

    def set(self, iso):
        dt = datetime.fromisoformat(iso)
        self._dt = dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)

    def now(self):
        return self._dt.astimezone(PT)

    def now_iso(self):
        return self.now().isoformat()

    def today_iso(self):
        return self.now().date().isoformat()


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


def routine_body(**over):
    body = {
        "id": "morning-check",
        "title": "Morning check",
        "schedule": "daily 06:00",
        "timezone": TZ,
        "instructions": "Run the morning check and report what changed.",
        "done_tier": "verified",
        "done_check": "the check run is verified by a stored result",
    }
    body.update(over)
    return body


class RoutineServerCase(unittest.TestCase):
    """Serve mode on a fresh in-memory repo per test, clock at 05:00 PT."""

    def setUp(self):
        self.repo = InMemoryRepository()
        self.clock = SettableClock("2026-01-15T05:00:00-08:00")
        seed_token(self.repo, secret=WRITE, leader="mara",
                   scopes=["write:mara", "read:mara"], session=SESSION)
        seed_token(self.repo, secret=SIGNALS, leader=None,
                   scopes=["signals", "read:mara"], session=None)
        self._start()

    def _start(self):
        self.server = make_server("127.0.0.1", 0, self.repo, mode="serve",
                                  clock=self.clock)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(
            target=lambda: self.server.serve_forever(poll_interval=0.01),
            daemon=True)
        self.thread.start()

    def _stop(self):
        self.server.shutdown()
        self.server.server_close()

    def tearDown(self):
        self._stop()

    def client(self, token=WRITE):
        return QuestClient(f"http://127.0.0.1:{self.port}", token=token)

    def tick(self, token=WRITE):
        self._tick_n = getattr(self, "_tick_n", 0) + 1
        st, body = req(self.port, "POST", "/v1/leaders/mara/routines/tick",
                       {}, token=token,
                       headers={"Idempotency-Key": f"tick-{self._tick_n}-{self.clock.now_iso()}"})
        self.assertEqual(200, st, body)
        return body

    def fired_objectives(self, routine_id="morning-check"):
        return [o for o in self.repo.list_objectives("mara")
                if o.get("routine_id") == routine_id]

    def grade_objective(self, oid, run):
        """Claim, submit a passing result, record: one graded result."""
        obj = self.repo.get_objective(oid)
        c = self.client()
        claimed = c.claimObjective("mara", oid, {"key": f"{oid}-{run}", "run": run},
                                   expected_version=obj["version"])
        self.assertTrue(claimed.get("attempt_id"), claimed)
        result = {
            "schema": "agent-result/1", "run": run, "status": "complete",
            "summary": "morning check ran", "ledger": oid, "outcome": "done",
            "verified": [{"claim": "the morning check ran",
                          "failed_first": "no run existed yet",
                          "passes_now": "the run completed and reported"}],
        }
        self.client(SIGNALS).submitResult(run, result)
        obj = self.repo.get_objective(oid)
        recorded = self.client().recordObjective(
            "mara", oid, {"source": run}, expected_version=obj["version"])
        return recorded


class TestScheduledFiring(RoutineServerCase):
    def test_create_list_pause_resume_roundtrip_via_client(self):
        c = self.client()
        created = c.createRoutine("mara", routine_body())
        self.assertEqual("morning-check", created["id"])
        self.assertEqual("mara", created["leader"])
        self.assertEqual("daily 06:00", created["schedule"])
        self.assertEqual(TZ, created["timezone"])
        self.assertIn("morning check", created["instructions"])
        self.assertTrue(created["enabled"])
        listed = c.listRoutines("mara")
        self.assertEqual(["morning-check"],
                         [r["id"] for r in listed["items"]])
        paused = c.pauseRoutine("mara", "morning-check",
                                expected_version=created["version"])
        self.assertFalse(paused["enabled"])
        self.assertFalse(c.listRoutines("mara")["items"][0]["enabled"])
        resumed = c.resumeRoutine("mara", "morning-check",
                                  expected_version=paused["version"])
        self.assertTrue(resumed["enabled"])

    def test_cli_create_list_pause(self):
        env = dict(os.environ)
        env["PYTHONPATH"] = str(ROOT / "src")

        def quest_cli(*args):
            proc = subprocess.run(
                [sys.executable, "-m", "quest_service.cli", "quest",
                 "--base-url", f"http://127.0.0.1:{self.port}",
                 "--token", WRITE, "--json", *args],
                capture_output=True, text=True, env=env, cwd=str(ROOT))
            self.assertEqual(0, proc.returncode, proc.stdout + proc.stderr)
            return json.loads(proc.stdout)

        created = quest_cli(
            "routines", "create", "--leader", "mara", "--id", "morning-check",
            "--title", "Morning check", "--schedule", "daily 06:00",
            "--timezone", TZ, "--instructions", "Run the morning check.")
        self.assertEqual("morning-check", created["id"])
        listed = quest_cli("routines", "list", "--leader", "mara")
        self.assertEqual(["morning-check"], [r["id"] for r in listed["items"]])
        paused = quest_cli("routines", "pause", "--leader", "mara",
                           "--id", "morning-check", "--if-match", "1")
        self.assertFalse(paused["enabled"])

    def test_refusals_bad_schedule_timezone_instructions_and_conflict(self):
        c = self.client()
        with self.assertRaises(QuestApiError) as cm:
            c.createRoutine("mara", routine_body(schedule="whenever"))
        self.assertEqual(422, cm.exception.status)
        self.assertEqual("schedule", cm.exception.field)
        with self.assertRaises(QuestApiError) as cm:
            c.createRoutine("mara", routine_body(timezone="Nowhere/Special"))
        self.assertEqual(422, cm.exception.status)
        self.assertEqual("timezone", cm.exception.field)
        with self.assertRaises(QuestApiError) as cm:
            c.createRoutine("mara", routine_body(instructions="   "))
        self.assertEqual(422, cm.exception.status)
        self.assertEqual("instructions", cm.exception.field)
        # never both schedulers: an enabled local routine may not also
        # leave the hosted scheduler enabled for the same routine
        with self.assertRaises(QuestApiError) as cm:
            c.createRoutine("mara", routine_body(hosted_scheduler=True))
        self.assertEqual(422, cm.exception.status)
        self.assertEqual("scheduler_conflict", cm.exception.code)
        # a refused create persists nothing
        self.assertEqual([], c.listRoutines("mara")["items"])

    def test_hosted_owned_routine_is_never_fired_locally(self):
        c = self.client()
        created = c.createRoutine(
            "mara", routine_body(enabled=False, hosted_scheduler=True))
        self.assertFalse(created["enabled"])
        self.clock.set("2026-01-15T06:05:00-08:00")
        body = self.tick()
        self.assertEqual([], body["fired"])
        self.assertEqual([], self.fired_objectives())
        reasons = {s["routine_id"]: s["reason"] for s in body["skipped"]}
        self.assertEqual("hosted_scheduler", reasons["morning-check"])

    def test_manual_fire_is_separate_from_scheduled_occurrence(self):
        c = self.client()
        c.createRoutine("mara", routine_body())
        manual = c.fireRoutine("mara", "morning-check")
        self.assertIn("manual", manual["routine_firing_id"])
        self.assertTrue(manual["wake"])
        # the manual fire does not consume the scheduled 06:00 slot
        self.clock.set("2026-01-15T06:00:00-08:00")
        body = self.tick()
        self.assertEqual(1, len(body["fired"]), body)
        scheduled_id = body["fired"][0]["objective_id"]
        self.assertNotEqual(manual["id"], scheduled_id)
        self.assertEqual(2, len(self.fired_objectives()))
        # and the scheduled slot is now spent exactly once
        self.assertEqual([], self.tick()["fired"])

    def test_no_occurrence_before_creation_time(self):
        # created at 07:00: today's 06:00 due already passed before the
        # routine existed, so the first firing is tomorrow's
        self.clock.set("2026-01-15T07:00:00-08:00")
        self.client().createRoutine("mara", routine_body())
        self.assertEqual([], self.tick()["fired"])
        self.clock.set("2026-01-16T06:00:00-08:00")
        self.assertEqual(1, len(self.tick()["fired"]))

    def test_cron_schedule_form_fires_at_0600(self):
        self.client().createRoutine("mara", routine_body(schedule="0 6 * * *"))
        self.clock.set("2026-01-15T05:59:00-08:00")
        self.assertEqual([], self.tick()["fired"])
        self.clock.set("2026-01-15T06:00:00-08:00")
        self.assertEqual(1, len(self.tick()["fired"]))


class TestClockThrough0600AcrossRestart(RoutineServerCase):
    """The NOT-1629 pass scenario on a durable SQLite store."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db = str(Path(self.tmp.name) / "quest.db")
        self.repo = SQLiteRepository(self.db)
        self.clock = SettableClock("2026-01-15T05:00:00-08:00")
        seed_token(self.repo, secret=WRITE, leader="mara",
                   scopes=["write:mara", "read:mara"], session=SESSION)
        seed_token(self.repo, secret=SIGNALS, leader=None,
                   scopes=["signals", "read:mara"], session=None)
        self._start()

    def tearDown(self):
        self._stop()
        self.repo.close()
        self.tmp.cleanup()

    def restart(self):
        self._stop()
        self.repo.close()
        self.repo = SQLiteRepository(self.db)
        self._start()

    def test_one_objective_one_wake_one_grade_then_distinct_next_day(self):
        c = self.client()
        created = c.createRoutine("mara", routine_body())
        self.assertEqual("morning-check", created["id"])

        # before 06:00 local: nothing due
        self.clock.set("2026-01-15T05:59:00-08:00")
        self.assertEqual([], self.tick()["fired"])

        # through 06:00 local: exactly one firing, keyed by leader,
        # routine and due instant (06:00 PST == 14:00 UTC)
        self.clock.set("2026-01-15T06:00:00-08:00")
        body = self.tick()
        self.assertEqual(1, len(body["fired"]), body)
        fired = body["fired"][0]
        oid = fired["objective_id"]
        self.assertEqual("mara/morning-check@2026-01-15T14:00:00+00:00",
                         fired["routine_firing_id"])

        # retry: same occurrence, no second objective
        self.assertEqual([], self.tick()["fired"])
        self.assertEqual([oid], [o["id"] for o in self.fired_objectives()])

        # restart on the same store: still exactly one
        self.restart()
        self.assertEqual([], self.tick()["fired"])
        self.assertEqual([oid], [o["id"] for o in self.fired_objectives()])

        # one wake: the objective carries wake=true and exactly one
        # routine.fired journal event exists for it
        obj = self.client().getObjective("mara", oid)
        self.assertTrue(obj["wake"])
        self.assertEqual("morning-check", obj["routine_id"])
        self.assertEqual(fired["routine_firing_id"], obj["routine_firing_id"])
        self.assertEqual("routine", obj["form"])
        wake_events = [e for e in self.client().listEvents()["items"]
                       if e["type"] == "routine.fired"
                       and e["entity_id"] == oid]
        self.assertEqual(1, len(wake_events), wake_events)

        # one graded result, visible on the board
        recorded = self.grade_objective(oid, "run-morning-1")
        self.assertEqual("done", recorded["status"])
        self.assertEqual("pass", recorded["done_check_grade"]["state"])
        board = self.client().getBoard("mara")
        board_objs = [o for g in board["goals"] for o in g["objectives"]]
        self.assertEqual([oid], [o["id"] for o in board_objs
                                 if o.get("routine_id") == "morning-check"])
        self.assertEqual("done", board_objs[0]["status"])
        grade_lines = [e["body"] for e in
                       self.repo.list_objective_events(oid, "evidence")
                       if e["body"].startswith("done check pass")]
        self.assertEqual(1, len(grade_lines), grade_lines)

        # paused: the next day's 06:00 produces nothing
        routine = self.client().listRoutines("mara")["items"][0]
        paused = self.client().pauseRoutine(
            "mara", "morning-check", expected_version=routine["version"])
        self.assertFalse(paused["enabled"])
        self.clock.set("2026-01-16T06:00:00-08:00")
        self.assertEqual([], self.tick()["fired"])
        self.assertEqual([oid], [o["id"] for o in self.fired_objectives()])

        # after resume, the following day fires a distinct occurrence
        resumed = self.client().resumeRoutine(
            "mara", "morning-check", expected_version=paused["version"])
        self.assertTrue(resumed["enabled"])
        self.clock.set("2026-01-17T06:00:00-08:00")
        body = self.tick()
        self.assertEqual(1, len(body["fired"]), body)
        oid2 = body["fired"][0]["objective_id"]
        self.assertNotEqual(oid, oid2)
        self.assertEqual("mara/morning-check@2026-01-17T14:00:00+00:00",
                         body["fired"][0]["routine_firing_id"])
        self.assertEqual([], self.tick()["fired"])  # retry-safe again
        objectives = self.fired_objectives()
        self.assertEqual({oid, oid2}, {o["id"] for o in objectives})

        # the second occurrence grades independently on the board
        recorded2 = self.grade_objective(oid2, "run-morning-2")
        self.assertEqual("done", recorded2["status"])
        self.assertEqual("pass", recorded2["done_check_grade"]["state"])
        board = self.client().getBoard("mara")
        done_ids = {d["id"] for g in board["goals"] for d in g["done"]}
        self.assertEqual({oid, oid2},
                         {o["id"] for g in board["goals"]
                          for o in g["objectives"]}, board_objs)
        self.assertTrue({oid, oid2}.issubset(done_ids), done_ids)


if __name__ == "__main__":
    unittest.main()

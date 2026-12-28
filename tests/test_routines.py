"""NOT-1629: scheduled routines fire inside the quest service.

With no hosted scheduler involved, a persisted routine is evaluated
by ``tickRoutines`` against the service clock. The local-clock test
advances a FixedClock through 06:00 local, retries the tick,
restarts the service on the same SQLite store, and proves exactly
one Objective, one wake (``routine.fired`` event) and one graded
result per enabled occurrence; none while paused; a distinct
result the next day after resume.
"""
import http.client
import json
import sys
import tempfile
import threading
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "src"))

from quest_service.client import QuestApiError, QuestClient  # noqa: E402
from quest_service.clock import FixedClock  # noqa: E402
from quest_service.http_api import make_server  # noqa: E402
from quest_service.sqlite_repository import SQLiteRepository  # noqa: E402

WRITE = "qs-routine-write"
READ = "qs-routine-read"
SIGNALS = "qs-routine-signals"
GOAL = "mara/G1"
QUEST = "mara/G1/Q1"
DAY1 = "2026-01-15"  # Thursday (PT, -08:00)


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


def seed(repo):
    repo.put_token({"id": "tok-write", "leader": "mara", "label": "w",
                    "scopes": ["write:mara", "read:mara"],
                    "session": "claude:session-mara-1", "run": None,
                    "revoked": False, "_secret": WRITE, "created_at": None, "version": 1})
    repo.put_token({"id": "tok-read", "leader": "mara", "label": "r",
                    "scopes": ["read:mara"], "session": None, "run": None,
                    "revoked": False, "_secret": READ, "created_at": None, "version": 1})
    repo.put_token({"id": "tok-signals", "leader": None, "label": "s",
                    "scopes": ["signals", "read:mara"], "session": None, "run": None,
                    "revoked": False, "_secret": SIGNALS, "created_at": None, "version": 1})
    repo.upsert_goal({"id": GOAL, "leader": "mara", "title": "Goal",
                      "state": "active", "version": 1, "extra": {}})
    repo.upsert_quest({"id": QUEST, "leader": "mara", "goal_id": GOAL,
                       "title": "Quest", "summary": None, "state": "active",
                       "done_when": "briefs are graded", "by": "2026-02-10",
                       "done": None, "version": 1, "extra": {}})


class RoutineCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db = str(Path(self.tmp.name) / "quest.db")
        self.repo = SQLiteRepository(self.db)
        seed(self.repo)
        self.clock = FixedClock(f"{DAY1}T05:30:00-08:00")
        self._start()

    def tearDown(self):
        self._stop()
        self.repo.close()
        self.tmp.cleanup()

    def _start(self):
        self.server = make_server("127.0.0.1", 0, self.repo, mode="serve", clock=self.clock)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.client = QuestClient(f"http://127.0.0.1:{self.port}", WRITE)

    def _stop(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=10)

    def restart(self, iso):
        """Restart the service on the same SQLite store at a new clock instant."""
        self._stop()
        self.repo.close()
        self.repo = SQLiteRepository(self.db)
        self.clock = FixedClock(iso)
        self._start()

    def at(self, iso):
        self.clock.set(iso)

    def create_routine(self, **over):
        body = {
            "id": "daily-brief", "title": "Daily brief",
            "schedule": "daily 06:00", "timezone": "America/Los_Angeles",
            "instructions": "Write the daily brief and grade it.",
            "goal_id": GOAL, "quest": QUEST,
            "done_tier": "verified", "done_check": "verified brief entries pass",
        }
        body.update(over)
        return self.client.createRoutine("mara", body=body)

    def routine(self, rid="daily-brief"):
        items = self.client.listRoutines("mara")["items"]
        matches = [r for r in items if r["id"] == rid]
        self.assertEqual(1, len(matches), items)
        return matches[0]

    def tick(self, **kw):
        return self.client.tickRoutines("mara", **kw)

    def routine_objectives(self):
        return [o for o in self.repo.list_objectives("mara") if o.get("routine_id")]

    def wakes(self):
        return [e for e in self.repo.list_events() if e.get("type") == "routine.fired"]

    def grade(self, oid, run):
        ver = self.repo.get_objective(oid)["version"]
        st, body = req(self.port, "POST", f"/v1/leaders/mara/objectives/{oid}/attempts",
                       {"kind": "automatic", "run": run}, token=WRITE,
                       headers={"Idempotency-Key": f"attempt-{run}", "If-Match": str(ver)})
        self.assertEqual(201, st, body)
        result = {
            "schema": "agent-result/1", "run": run, "status": "complete",
            "summary": "brief written", "ledger": oid, "outcome": "done",
            "verified": [{"claim": "brief lists the day",
                          "failed_first": "empty brief",
                          "passes_now": "brief passes now"}],
        }
        st, body = req(self.port, "POST", f"/v1/runs/{run}/result", result, token=SIGNALS,
                       headers={"Idempotency-Key": f"result-{run}"})
        self.assertIn(st, (200, 201), body)
        ver = self.repo.get_objective(oid)["version"]
        st, body = req(self.port, "POST", f"/v1/leaders/mara/objectives/{oid}/record",
                       {"source": run}, token=WRITE,
                       headers={"Idempotency-Key": f"record-{run}", "If-Match": str(ver)})
        self.assertEqual(200, st, body)
        self.assertEqual("done", body["status"], body)
        grade = body.get("done_check_grade") or body.get("grade") or {}
        self.assertEqual("pass", grade.get("state"), body)
        return body

    def board_objective(self, oid):
        board = self.client.getBoard("mara")
        for goal in board["goals"]:
            for obj in goal.get("objectives") or []:
                if obj["id"] == oid:
                    return obj, goal
        self.fail(f"objective {oid} not on board: {board}")
        return None, None


class TestLocalClockAcceptance(RoutineCase):
    def test_one_objective_wake_and_grade_per_occurrence(self):
        rec = self.create_routine()
        self.assertEqual("local", rec["scheduler"])
        self.assertTrue(rec["enabled"])
        self.assertEqual("daily 06:00", rec["schedule"])
        self.assertEqual("America/Los_Angeles", rec["timezone"])
        self.assertEqual("Write the daily brief and grade it.", rec["instructions"])
        self.assertEqual(1, len(self.client.listRoutines("mara")["items"]))

        # before 06:00 local: nothing due
        self.assertEqual([], self.tick()["fired"])

        # through 06:00 local: exactly one objective + one wake
        self.at(f"{DAY1}T06:00:00-08:00")
        first = self.tick(idempotency_key="tick-day1")
        self.assertEqual(1, len(first["fired"]), first)
        fired = first["fired"][0]
        self.assertEqual("daily-brief", fired["routine_id"])
        self.assertEqual(f"{DAY1}T14:00:00+00:00", fired["due_at"])
        self.assertTrue(fired["wake"])
        self.assertIn(fired["due_at"], fired["firing_id"])
        oid = fired["objective_id"]
        obj = self.repo.get_objective(oid)
        self.assertIsNotNone(obj)
        self.assertEqual("routine", obj["form"])
        self.assertEqual("daily-brief", obj["routine_id"])
        self.assertEqual(fired["firing_id"], obj["routine_firing_id"])
        self.assertTrue(obj["wake"])
        self.assertEqual("scheduled-local", (obj.get("extra") or {}).get("routine_source"))
        self.assertEqual("Write the daily brief and grade it.",
                         (obj.get("extra") or {}).get("instructions"))
        self.assertEqual(1, len(self.routine_objectives()))
        self.assertEqual(1, len(self.wakes()))
        self.assertEqual(oid, self.wakes()[0].get("entity_id"))
        firing = self.repo.get_routine_firing("mara", "daily-brief", fired["due_at"])
        self.assertEqual(oid, firing["objective_id"])

        # retry: same Idempotency-Key replays; a fresh tick fires nothing
        replay = self.tick(idempotency_key="tick-day1")
        self.assertEqual(first["fired"], replay["fired"])
        self.at(f"{DAY1}T06:01:00-08:00")
        self.assertEqual([], self.tick()["fired"])
        self.assertEqual(1, len(self.routine_objectives()))
        self.assertEqual(1, len(self.wakes()))

        # one graded result, visible on the board
        self.grade(oid, "routine-run-1")
        obj_on_board, goal = self.board_objective(oid)
        self.assertEqual("done", obj_on_board["status"])
        self.assertEqual("verified", obj_on_board["done_tier"])
        self.assertIn(oid, [d["id"] for d in goal.get("done") or []])

        # restart on the same store: still exactly one of everything
        self.restart(f"{DAY1}T06:02:00-08:00")
        self.assertEqual([], self.tick()["fired"])
        self.assertEqual(1, len(self.routine_objectives()))
        self.assertEqual(1, len(self.wakes()))
        obj_on_board, _ = self.board_objective(oid)
        self.assertEqual("done", obj_on_board["status"])

        # paused: the next 06:00 passes with no objective, wake or grade
        rec = self.routine()
        paused = self.client.pauseRoutine("mara", "daily-brief",
                                          expected_version=rec["version"])
        self.assertFalse(paused["enabled"])
        self.at("2026-01-16T06:00:00-08:00")
        ticked = self.tick()
        self.assertEqual([], ticked["fired"])
        self.assertEqual(1, len(ticked["skipped"]), ticked)
        self.assertEqual(1, len(self.routine_objectives()))
        self.assertEqual(1, len(self.wakes()))

        # resumed later that day; the next day's occurrence is distinct
        self.at("2026-01-16T07:00:00-08:00")
        rec = self.routine()
        resumed = self.client.resumeRoutine("mara", "daily-brief",
                                            expected_version=rec["version"])
        self.assertTrue(resumed["enabled"])
        self.at("2026-01-17T06:00:00-08:00")
        second = self.tick()["fired"]
        self.assertEqual(1, len(second), second)
        oid2 = second[0]["objective_id"]
        self.assertNotEqual(oid, oid2)
        self.assertNotEqual(fired["firing_id"], second[0]["firing_id"])
        self.assertEqual("2026-01-17T14:00:00+00:00", second[0]["due_at"])
        self.assertEqual(2, len(self.routine_objectives()))
        self.assertEqual(2, len(self.wakes()))
        self.assertEqual([], self.tick()["fired"])  # retry at the same instant

        self.grade(oid2, "routine-run-2")
        obj2_on_board, goal = self.board_objective(oid2)
        self.assertEqual("done", obj2_on_board["status"])
        done_ids = [d["id"] for d in goal.get("done") or []]
        self.assertIn(oid, done_ids)
        self.assertIn(oid2, done_ids)


class TestManualFireSeparate(RoutineCase):
    def test_manual_routine_objective_does_not_consume_the_occurrence(self):
        self.create_routine()
        self.at(f"{DAY1}T05:45:00-08:00")
        manual = self.client.createObjective("mara", body={
            "id": "mara/manual-brief-1", "form": "routine", "title": "Manual brief",
            "routine_id": "daily-brief", "routine_firing_id": "manual-1",
            "goal_id": GOAL, "quest": QUEST,
            "done_tier": "verified", "done_check": "verified brief entries pass",
        })
        self.assertEqual("manual-1", manual["routine_firing_id"])
        self.assertNotEqual("scheduled-local",
                            (manual.get("extra") or {}).get("routine_source"))

        # the scheduled occurrence still fires, distinct from the manual one
        self.at(f"{DAY1}T06:00:00-08:00")
        fired = self.tick()["fired"]
        self.assertEqual(1, len(fired), fired)
        self.assertNotEqual("mara/manual-brief-1", fired[0]["objective_id"])
        self.assertNotEqual("manual-1", fired[0]["firing_id"])
        self.assertEqual(2, len(self.routine_objectives()))
        self.assertEqual(1, len(self.wakes()))
        self.assertEqual([], self.tick()["fired"])
        self.assertEqual(2, len(self.routine_objectives()))


class TestSchedulers(RoutineCase):
    def test_local_tick_never_fires_a_hosted_routine(self):
        rec = self.create_routine(id="hosted-brief", scheduler="hosted")
        self.assertEqual("hosted", rec["scheduler"])
        self.assertTrue(rec["enabled"])
        self.at(f"{DAY1}T06:00:00-08:00")
        self.assertEqual([], self.tick()["fired"])
        self.assertEqual([], self.routine_objectives())
        self.assertEqual([], self.wakes())

    def test_both_schedulers_cannot_be_enabled_for_one_routine(self):
        self.create_routine()  # local, enabled
        with self.assertRaises(QuestApiError) as raised:
            self.create_routine(scheduler="hosted")
        self.assertEqual(409, raised.exception.status)
        self.assertEqual("scheduler_conflict", raised.exception.code)
        self.assertTrue(self.routine()["enabled"])
        self.assertEqual("local", self.routine()["scheduler"])

    def test_move_to_another_scheduler_requires_pause_first(self):
        self.create_routine()
        rec = self.routine()
        self.client.pauseRoutine("mara", "daily-brief", expected_version=rec["version"])
        moved = self.create_routine(scheduler="hosted")
        self.assertEqual("hosted", moved["scheduler"])

        # a hosted-owned routine is resumed by its own scheduler, not locally
        with self.assertRaises(QuestApiError) as raised:
            self.client.resumeRoutine("mara", "daily-brief",
                                      expected_version=moved["version"])
        self.assertEqual(409, raised.exception.status)
        self.assertEqual("scheduler_conflict", raised.exception.code)

        # and the local tick leaves it alone at the next due instant
        self.at(f"{DAY1}T06:00:00-08:00")
        self.assertEqual([], self.tick()["fired"])
        self.assertEqual([], self.routine_objectives())


class TestPauseWithoutTick(RoutineCase):
    def test_occurrence_passing_while_paused_is_dropped_on_resume(self):
        self.create_routine()
        rec = self.routine()
        self.client.pauseRoutine("mara", "daily-brief", expected_version=rec["version"])
        # no tick runs while paused; resume the next day after 06:00
        self.at("2026-01-16T07:00:00-08:00")
        rec = self.routine()
        self.client.resumeRoutine("mara", "daily-brief", expected_version=rec["version"])
        self.assertEqual([], self.tick()["fired"])
        self.assertEqual([], self.routine_objectives())
        # the following day fires normally
        self.at("2026-01-17T06:00:00-08:00")
        self.assertEqual(1, len(self.tick()["fired"]))


class TestCronAndValidation(RoutineCase):
    def test_cron_schedule_fires_at_its_wall_time(self):
        self.create_routine(schedule="30 7 * * *")
        self.at(f"{DAY1}T07:29:00-08:00")
        self.assertEqual([], self.tick()["fired"])
        self.at(f"{DAY1}T07:30:00-08:00")
        fired = self.tick()["fired"]
        self.assertEqual(1, len(fired), fired)
        self.assertEqual(f"{DAY1}T15:30:00+00:00", fired[0]["due_at"])

    def test_create_validation_refuses_bad_schedule_timezone_and_id(self):
        with self.assertRaises(QuestApiError) as raised:
            self.create_routine(schedule="every so often")
        self.assertEqual(422, raised.exception.status)
        self.assertEqual("schedule", raised.exception.field)
        with self.assertRaises(QuestApiError) as raised:
            self.create_routine(timezone="Nowhere/Nope")
        self.assertEqual(422, raised.exception.status)
        self.assertEqual("timezone", raised.exception.field)
        with self.assertRaises(QuestApiError) as raised:
            self.create_routine(id="bad id!")
        self.assertEqual(422, raised.exception.status)
        self.assertEqual("id", raised.exception.field)
        with self.assertRaises(QuestApiError) as raised:
            self.create_routine(instructions="")
        self.assertEqual(422, raised.exception.status)
        self.assertEqual([], self.client.listRoutines("mara")["items"])


if __name__ == "__main__":
    unittest.main()

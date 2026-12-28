"""Live quest-board tests: the page server reading the quest service.

Seeds a temporary ``quest-service fake`` (NOT-1600) over loopback with
>=150 mixed objectives via ``PUT /__fake/state``, times ten full
``GET /`` responses, then moves the fake's state (``boards`` override
standing for a record and an answer, with a new revision) and checks
the next HTML and JSON agree with the new revision. Also covers the
unavailable paths: scripted 503, malformed and partial boards, a
timed-out upstream, and an unreachable upstream must answer an
explicit 502 -- never an empty or stale success -- and the next
healthy request must recover.

The live mode must never run a snapshot command or reach any other
upstream endpoint: these tests count subprocess calls during live
GETs and audit the fake's recorded requests.
"""
import json
import pathlib
import subprocess
import threading
import time
import unittest
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = pathlib.Path(__file__).resolve().parent.parent
FIXTURES = ROOT / "tests" / "fixtures"

import sys
sys.path.insert(0, str(ROOT / "src"))

from quest_board.cli import main as cli_main  # noqa: E402
from quest_board.server import make_server  # noqa: E402
from quest_service.http_api import make_server as make_fake_server  # noqa: E402
from quest_service.repository import InMemoryRepository  # noqa: E402

ACTION_CMD = f"bash {FIXTURES / 'action-cmd.sh'}"
READ_SECRET = "qs-fixture-mara-read"
LEADER = "mara"

TOKEN = {
    "id": "tok-mara-read", "secret": READ_SECRET, "leader": LEADER,
    "label": "mara fixture reader", "scopes": ["read:mara"],
    "session": None, "run": None, "revoked": False, "version": 1,
}


def goal_record(n):
    return {
        "id": f"{LEADER}/G{n}", "leader": LEADER,
        "title": f"Fixture goal {n}", "why": f"Why fixture goal {n}",
        "priority": n, "review_date": None, "state": "active",
        "banner": None, "color": None, "version": 1,
    }


def quest_record(goal_n, qn):
    return {
        "id": f"{LEADER}/G{goal_n}/Q{qn}", "leader": LEADER,
        "goal_id": f"{LEADER}/G{goal_n}", "title": f"Fixture quest {goal_n}.{qn}",
        "summary": None, "state": "active", "done_when": None,
        "by": None, "done": None, "version": 1,
    }


def objective_record(goal_n, quest_n, n):
    statuses = ["active", "waiting", "hold", "review", "done", "canceled"]
    waiting = ["none", "owner", "run", "other"]
    return {
        "id": f"{LEADER}/O{n}", "leader": LEADER,
        "title": f"SeedObjective-{n:03d} fixture work item {n}",
        "label": None, "owner": f"leader:{LEADER}",
        "session": "claude:session-mara-1", "raised_in": "claude:session-mara-1",
        "status": statuses[n % len(statuses)],
        "waiting_on": waiting[n % len(waiting)],
        "check_by": "2026-02-01", "goal_id": f"{LEADER}/G{goal_n}",
        "quest": f"{LEADER}/G{goal_n}/Q{quest_n}", "no_goal_reason": None,
        "parent": None, "depends_on": [], "keys": [], "skip": False,
        "action_class": "internal", "done_tier": "file",
        "done_check": f"Seed record check {n}" if n % 15 == 0 else None,
        "client": None, "wake": False, "handed_over": False, "reported": False,
        "ask": f"Seed ask {n}?" if n % 10 == 0 else None,
        "asked_at": "2026-01-15T12:00:00-08:00" if n % 10 == 0 else None,
        "proposal_ids": [], "recommendations": None, "dealer_issue": None,
        "routine_id": None, "routine_firing_id": None, "version": 1,
    }


def seeded_state(count=150):
    """State with >=count mixed objectives across five active goals."""
    goals, quests, objectives = [], [], []
    per_goal = count // 5
    n = 0
    for g in range(1, 6):
        goals.append(goal_record(g))
        for qn in (1, 2):
            quests.append(quest_record(g, qn))
        for _ in range(per_goal):
            n += 1
            objectives.append(objective_record(g, 1 + (n % 2), n))
    return {"tokens": [TOKEN], "goals": goals, "quests": quests,
            "objectives": objectives}


def board_override(answer, record, group="needs-you"):
    """A board standing for one record and one answer.

    The records carry every field the fake's Board response schema
    requires, plus the snapshot fields (group, ask, latest_answer,
    evidence, detail) the page renders.
    """
    objective = objective_record(1, 1, 1)
    objective["title"] = "Calibrate the fixture arm"
    objective["detail"] = "Bench calibration only"
    objective["done_check"] = None
    objective["ask"] = None
    objective["asked_at"] = None
    quest = quest_record(1, 1)
    quest["title"] = "Assemble the fixture chassis"
    quest.update({
        "status": "active",
        "group": group,
        "waiting_on": "human",
        "ask": "Which fixture colour should the demo use?",
        "latest_answer": answer,
        "next": "Apply the saved answer",
        "updated": "2026-01-14",
        "check_by": "2026-01-20",
        "evidence": [record],
    })
    return {
        "mara": {
            "schema": "quest-board-snapshot/1",
            "generated_at": "2026-01-15T12:00:00Z",
            "title": "Live fixture board",
            "leader": LEADER,
            "goals": [{
                "id": f"{LEADER}/G1",
                "title": "Ship the fixture robot",
                "state": "active",
                "why": "Prove the invented fixture workflow",
                "done_when": "The fixture robot completes the course",
                "objectives": [objective],
                "quests": [quest],
                "done": [],
            }],
        }
    }


def http_json(method, url, body=None, token=None):
    data = json.dumps(body).encode() if body is not None else None
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=10) as resp:
        return resp.status, resp.headers, json.loads(resp.read().decode())


def get_page(url):
    started = time.perf_counter()
    try:
        with urllib.request.urlopen(url, timeout=10) as resp:
            body = resp.read().decode("utf-8")
            return resp.status, resp.headers, body, time.perf_counter() - started
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", "replace")
        return exc.code, exc.headers, body, time.perf_counter() - started


class LiveBoardBase(unittest.TestCase):
    def setUp(self):
        self.fake = make_fake_server("127.0.0.1", 0, InMemoryRepository(), mode="fake")
        self.fake_port = self.fake.server_address[1]
        self.fake_thread = threading.Thread(target=self.fake.serve_forever, daemon=True)
        self.fake_thread.start()
        self.fake_url = f"http://127.0.0.1:{self.fake_port}"
        self.page = None
        self.page_thread = None

    def tearDown(self):
        if self.page is not None:
            self.page.shutdown()
            self.page.server_close()
        self.fake.shutdown()
        self.fake.server_close()

    def put_state(self, state):
        status, _, _ = http_json("PUT", f"{self.fake_url}/__fake/state", state)
        self.assertEqual(status, 200)

    def start_page(self, **kw):
        kw.setdefault("quest_timeout", 3)
        self.page = make_server(
            "", ACTION_CMD, "127.0.0.1", 0,
            quest_url=self.fake_url, leader=LEADER, quest_token=READ_SECRET, **kw)
        self.page_thread = threading.Thread(target=self.page.serve_forever, daemon=True)
        self.page_thread.start()
        return f"http://127.0.0.1:{self.page.server_address[1]}"

    def fake_board(self):
        _, _, body = http_json(
            "GET", f"{self.fake_url}/v1/leaders/{LEADER}/board", token=READ_SECRET)
        return body


class LiveBoardPerfTest(LiveBoardBase):
    def test_150_objectives_ten_timed_loads_and_revision_agreement(self):
        self.put_state(seeded_state(150))
        board = self.fake_board()
        upstream_revision = board["revision"]
        total = sum(len(g.get("objectives") or []) for g in board["goals"])
        self.assertGreaterEqual(total, 150)

        base = self.start_page()
        self.assertEqual(self.page.RequestHandlerClass.snapshot_cmd, "")

        calls = []
        real_run = subprocess.run

        def counting_run(*a, **kw):
            calls.append(a[0] if a else None)
            return real_run(*a, **kw)

        times = []
        try:
            subprocess.run = counting_run
            for i in range(10):
                status, headers, body, elapsed = get_page(f"{base}/")
                ms = elapsed * 1000
                times.append(ms)
                print(f"live-board GET / #{i}: {ms:.1f} ms status={status} bytes={len(body)}")
                self.assertEqual(status, 200)
                self.assertLess(ms, 1000, f"GET / #{i} took {ms:.1f} ms")
                self.assertIn("SeedObjective-001", body)
                self.assertIn("SeedObjective-150", body)
                self.assertEqual(headers.get("ETag"), f'"{upstream_revision}"')
            status, headers, body, _ = get_page(f"{base}/snapshot.json")
        finally:
            subprocess.run = real_run
        print("live-board times ms:", " ".join(f"{t:.1f}" for t in times))
        self.assertEqual(calls, [], f"live GET ran subprocesses: {calls}")
        self.assertEqual(status, 200)
        data = json.loads(body)
        self.assertEqual(data["revision"], upstream_revision)
        self.assertEqual(headers.get("ETag"), f'"{upstream_revision}"')
        self.assertEqual(
            sum(len(g.get("objectives") or []) for g in data["goals"]), total)

        # Every upstream call was the scoped board read -- nothing else.
        _, _, recorded = http_json("GET", f"{self.fake_url}/__fake/requests")
        v1 = [r for r in recorded["requests"] if r["path"].startswith("/v1/")]
        self.assertTrue(v1)
        for r in v1:
            self.assertEqual(r["method"], "GET")
            self.assertEqual(r["path"], f"/v1/leaders/{LEADER}/board")

    def test_live_mode_action_envelope_preserved(self):
        self.put_state(seeded_state(150))
        base = self.start_page()
        req = urllib.request.Request(
            f"{base}/actions/hold",
            data=json.dumps({"goal_id": "mara/G1", "quest_id": "mara/G1/Q1"}).encode(),
            headers={"Content-Type": "application/json"}, method="POST")
        with urllib.request.urlopen(req, timeout=10) as resp:
            payload = json.loads(resp.read().decode())
        self.assertTrue(payload["ok"])
        self.assertTrue(payload["stub"])
        self.assertEqual(payload["echo"]["payload"]["quest_id"], "mara/G1/Q1")


class LiveBoardChangeTest(LiveBoardBase):
    def test_record_and_answer_move_revision_and_next_load_shows_them(self):
        # The fake stamps its own monotonic revision when state loads,
        # so expect agreement with the upstream revision rather than
        # any literal number. The second state loads extra objective
        # records so the stamped revision moves.
        self.put_state({"tokens": [TOKEN], "boards": board_override(
            "Answer version one", "Record version one")})
        base = self.start_page()
        revision_one = self.fake_board()["revision"]

        status, headers, body, _ = get_page(f"{base}/")
        self.assertEqual(status, 200)
        self.assertIn("Answer version one", body)
        self.assertIn("Record version one", body)
        self.assertEqual(headers.get("ETag"), f'"{revision_one}"')
        status, _, raw, _ = get_page(f"{base}/snapshot.json")
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(raw)["revision"], revision_one)

        self.put_state({"tokens": [TOKEN],
                        "objectives": [objective_record(2, 1, 900 + i)
                                       for i in range(3)],
                        "boards": board_override(
                            "Answer version two", "Record version two")})
        revision_two = self.fake_board()["revision"]
        self.assertNotEqual(revision_two, revision_one)
        status, headers, body, _ = get_page(f"{base}/")
        self.assertEqual(status, 200)
        self.assertIn("Answer version two", body)
        self.assertIn("Record version two", body)
        self.assertNotIn("Answer version one", body)
        self.assertNotIn("Record version one", body)
        self.assertEqual(headers.get("ETag"), f'"{revision_two}"')

        status, headers, raw, _ = get_page(f"{base}/snapshot.json")
        self.assertEqual(status, 200)
        data = json.loads(raw)
        self.assertEqual(data["revision"], revision_two)
        self.assertEqual(headers.get("ETag"), f'"{revision_two}"')
        quest = data["goals"][0]["quests"][0]
        self.assertEqual(quest["latest_answer"], "Answer version two")
        self.assertEqual(quest["evidence"], ["Record version two"])
        self.assertIn(quest["latest_answer"], body)
        self.assertIn(quest["evidence"][0], body)


class LiveBoardUnavailableTest(LiveBoardBase):
    def test_scripted_503_gives_502_then_next_healthy_load_recovers(self):
        self.put_state({"tokens": [TOKEN], "boards": board_override(
            "Answer version one", "Record version one")})
        base = self.start_page()
        status, _, _, _ = get_page(f"{base}/")
        self.assertEqual(status, 200)

        status, _, _ = http_json("POST", f"{self.fake_url}/__fake/script", {
            "method": "GET", "path": f"/v1/leaders/{LEADER}/board",
            "respond": {"status": 503,
                        "body": {"code": "store_unavailable",
                                 "message": "down", "field": None}}})
        self.assertEqual(status, 200)
        status, _, body, _ = get_page(f"{base}/")
        self.assertIn(status, (502, 503))
        self.assertIn("unavailable", body)
        self.assertNotIn("Answer version one", body)

        status, _, body, _ = get_page(f"{base}/")
        self.assertEqual(status, 200)
        self.assertIn("Answer version one", body)

    def test_malformed_board_gives_502_then_recovers(self):
        self.put_state({"tokens": [TOKEN], "boards": board_override(
            "Answer version one", "Record version one", group="bogus")})
        base = self.start_page()
        status, _, body, _ = get_page(f"{base}/")
        self.assertIn(status, (502, 503))
        self.assertIn("unavailable", body)
        self.assertNotIn("Assemble the fixture chassis", body)

        self.put_state({"tokens": [TOKEN], "boards": board_override(
            "Answer version two", "Record version two")})
        status, _, body, _ = get_page(f"{base}/")
        self.assertEqual(status, 200)
        self.assertIn("Answer version two", body)

    def test_partial_board_gives_502_never_empty_success(self):
        boards = board_override("Answer version one", "Record version one")
        del boards["mara"]["goals"]
        self.put_state({"tokens": [TOKEN], "boards": boards})
        base = self.start_page()
        status, _, body, _ = get_page(f"{base}/")
        self.assertIn(status, (502, 503))
        self.assertIn("unavailable", body)

    def test_unreachable_upstream_gives_502(self):
        page = make_server("", "", "127.0.0.1", 0,
                           quest_url="http://127.0.0.1:1", leader=LEADER,
                           quest_token=READ_SECRET, quest_timeout=1)
        thread = threading.Thread(target=page.serve_forever, daemon=True)
        thread.start()
        try:
            status, _, body, _ = get_page(
                f"http://127.0.0.1:{page.server_address[1]}/")
            self.assertIn(status, (502, 503))
            self.assertIn("unavailable", body)
        finally:
            page.shutdown()
            page.server_close()

    def test_timeout_then_recovery_without_stale_copy(self):
        stub = _StubUpstream(("127.0.0.1", 0), _StubHandler)
        stub_thread = threading.Thread(target=stub.serve_forever, daemon=True)
        stub_thread.start()
        page = make_server("", "", "127.0.0.1", 0,
                           quest_url=f"http://127.0.0.1:{stub.server_address[1]}",
                           leader=LEADER, quest_token=None, quest_timeout=0.25)
        page_thread = threading.Thread(target=page.serve_forever, daemon=True)
        page_thread.start()
        base = f"http://127.0.0.1:{page.server_address[1]}"
        try:
            stub.mode = "slow"
            status, _, body, elapsed = get_page(f"{base}/")
            print(f"live-board timeout case: status={status} in {elapsed * 1000:.0f} ms")
            self.assertIn(status, (502, 503))
            self.assertIn("unavailable", body)
            self.assertLess(elapsed, 5)

            stub.mode = "healthy"
            status, _, body, _ = get_page(f"{base}/")
            self.assertEqual(status, 200)
            self.assertIn("StubHealthyMarker", body)

            stub.mode = "badjson"
            status, _, body, _ = get_page(f"{base}/")
            self.assertIn(status, (502, 503))
            self.assertNotIn("StubHealthyMarker", body)
            self.assertIn("unavailable", body)
        finally:
            page.shutdown()
            page.server_close()
            stub.shutdown()
            stub.server_close()


STUB_BOARD = {
    "schema": "quest-board-snapshot/1",
    "generated_at": "2026-01-15T12:00:00Z",
    "title": "StubHealthyMarker board",
    "leader": LEADER,
    "revision": 7,
    "goals": [{
        "id": f"{LEADER}/G1", "title": "Stub goal", "state": "active",
        "objectives": [{"id": f"{LEADER}/O1", "title": "StubHealthyMarker objective"}],
        "quests": [], "done": [],
    }],
}


class _StubHandler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        mode = self.server.mode
        if mode == "slow":
            time.sleep(1.5)
            body = json.dumps(STUB_BOARD).encode()
        elif mode == "badjson":
            body = b"{not json"
        else:
            body = json.dumps(STUB_BOARD).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


class _StubUpstream(ThreadingHTTPServer):
    daemon_threads = True
    mode = "healthy"


class LiveBoardCliTest(unittest.TestCase):
    def test_serve_requires_exactly_one_source(self):
        self.assertEqual(
            cli_main(["serve", "--snapshot-cmd", "x",
                      "--quest-url", "http://127.0.0.1:9", "--leader", LEADER]), 2)
        self.assertEqual(
            cli_main(["serve", "--quest-url", "http://127.0.0.1:9"]), 2)
        self.assertEqual(cli_main(["serve"]), 2)
        self.assertEqual(
            cli_main(["serve", "--snapshot-cmd", "x", "--leader", LEADER]), 2)


if __name__ == "__main__":
    unittest.main()

"""Quest-service contract tests (NOT-1600)."""
import copy
import http.client
import json
import os
import socket
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "src"))

from quest_service.http_api import make_server  # noqa: E402
from quest_service.repository import InMemoryRepository  # noqa: E402
from quest_service.conformance import run_repository_conformance  # noqa: E402
from quest_service.client import QuestClient, QuestApiError  # noqa: E402

FIXTURES = ROOT / "tests" / "fixtures" / "quest-service" / "two-leaders.json"
OPENAPI = ROOT / "openapi" / "quest-service.openapi.json"
RESULT_SCHEMA = ROOT / "schema" / "agent-result-1.schema.json"

WRITE = "qs-fixture-mara-write"
WRITE_NOSESSION = "qs-fixture-mara-write-nosession"
READ = "qs-fixture-mara-read"
REQUEST = "qs-fixture-mara-request"
ROUTINE = "qs-fixture-mara-routine"
ADMIN = "qs-fixture-jin-admin"
RUNTOK = "qs-fixture-run-1"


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


def write_headers(key="k1", version=None):
    h = {"Idempotency-Key": key}
    if version is not None:
        h["If-Match"] = str(version)
    return h


class ServerCase(unittest.TestCase):
    mode = "fake"

    @classmethod
    def setUpClass(cls):
        cls.repo = InMemoryRepository()
        cls.server = make_server("127.0.0.1", 0, cls.repo, mode=cls.mode)
        cls.port = cls.server.server_address[1]
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        if cls.mode == "fake":
            state = json.loads(FIXTURES.read_text())
            status, body, _ = req(cls.port, "PUT", "/__fake/state", state)
            assert status == 200, body

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()

    def client(self, token=WRITE):
        return QuestClient(f"http://127.0.0.1:{self.port}", token)


class TestServerBindNoReverseDns(unittest.TestCase):
    def test_make_server_does_not_block_on_reverse_dns(self):
        # http.server.HTTPServer.server_bind calls socket.getfqdn(host);
        # binding must not depend on a reverse-DNS lookup (slow or
        # hanging resolvers stall startup before any listening line).
        def forbidden(host):
            raise AssertionError("reverse DNS lookup during server_bind")

        with patch.object(socket, "getfqdn", forbidden):
            server = make_server("127.0.0.1", 0, InMemoryRepository(), mode="fake")
        try:
            self.assertEqual(server.server_name, "127.0.0.1")
            self.assertEqual(server.server_port, server.server_address[1])
        finally:
            server.server_close()


class TestOpenAPIWalk(ServerCase):
    mode = "serve"

    def test_document_covers_endpoints_scopes_and_error_codes(self):
        doc = json.loads(OPENAPI.read_text())
        ops = []
        required_codes = [
            "title_required", "invalid_quest", "closed_quest", "invalid_parent",
            "canceled_anchor", "session_required", "direct_close", "immutable_field",
            "check_by_required", "ask_required", "proposal_ids_invalid",
            "merged_check_unresolvable", "owner_quote_required", "not_handed_over",
            "payload_conflict", "key_conflict", "blocked_dependency", "on_hold",
            "other_session", "attempt_unresolved", "attempt_expired",
            "auto_start_stopped", "not_auto_startable", "result_invalid",
            "result_missing", "result_locked", "not_latest_run",
            "done_when_missing", "not_implemented",
        ]
        for code in required_codes:
            self.assertIn(code, doc["info"]["x-error-codes"], code)
        # NOT-1932 repair: open_objectives is gone — a done quest
        # close is never refused for its open objectives.
        self.assertNotIn("open_objectives", doc["info"]["x-error-codes"])
        enum_codes = doc["components"]["schemas"]["Error"]["properties"]["code"]["enum"]
        for code in required_codes:
            self.assertIn(code, enum_codes, code)
        for scope in ["read:<leader>", "write:<leader>", "request:<leader>",
                      "routine:<leader>", "result:<run>", "signals", "admin"]:
            self.assertIn(scope, doc["info"]["x-scopes"], scope)
        for path, methods in sorted(doc["paths"].items()):
            for method, operation in methods.items():
                ops.append((method.upper(), path, operation))
                self.assertIn("operationId", operation, path)
                self.assertTrue(any(c in operation["responses"] for c in ("200", "201", "204")),
                                f"{path} has no success response")
                self.assertTrue(operation.get("x-scopes"), path)
                for code in ("401", "403"):
                    self.assertIn(code, operation["responses"], f"{method} {path}")
        # no generic PATCH or PUT on objectives, quests or goals; no release route
        for method, path, _ in ops:
            self.assertNotEqual("PATCH", method, path)
            self.assertNotIn("release", path)
            if method == "PUT":
                self.assertNotRegex(path, r"/objectives(/\{id\})?$", path)
                self.assertNotRegex(path, r"/(quests|goals)(/\{id\})?$", path)
        self.assertGreaterEqual(len(ops), 40)

    def test_all_serve_routes_have_handlers(self):
        # seed a serve repository token + fixture entities directly
        from quest_service.http_api import seed_token
        seed_token(self.repo, secret="qs-serve-write", leader="mara",
                   scopes=["write:mara", "read:mara"], session="claude:session-mara-1")
        seed_token(self.repo, secret="qs-serve-admin", leader=None,
                   scopes=["admin", "signals"], session=None)
        doc = json.loads(OPENAPI.read_text())
        # minimal valid bodies keyed by operationId suffix
        def body_for(opid):
            if opid == "createObjective":
                return {"form": "new", "title": "Serve probe"}
            if opid == "createGoal":
                return {"title": "Serve goal"}
            if opid == "createQuest":
                return {"goal_id": "mara/G1", "title": "Serve quest"}
            if opid == "submitResult":
                return {"schema": "agent-result/1", "run": "run-x", "status": "complete", "summary": "s"}
            if opid == "putSignal":
                return {"body": {"state": "running"}}
            if opid == "putAutoStart":
                return {"leader": "mara", "enabled": True}
            if opid == "setFocus":
                return {"focus": []}
            if opid == "createToken":
                return {"label": "probe", "scopes": ["read:mara"]}
            if opid == "createImport":
                return {"leader": "mara", "payload": {}}
            if opid == "runEnd":
                return {"run": "run-x", "state": "complete"}
            if opid == "recordObjective":
                return {"source": "probe"}
            if opid in ("askObjective",):
                return {"ask": "probe?"}
            if opid in ("addEvidence", "answerObjective"):
                return {"body": "probe"}
            if opid == "handoverObjective":
                return {"to": "leader:mara"}
            return {}
        failures = []
        for path, methods in sorted(doc["paths"].items()):
            for method, operation in methods.items():
                opid = operation["operationId"]
                self.assertTrue(callable(self.server.serve_handler(opid)), opid)
                concrete = (path.replace("{l}", "mara").replace("{id}", "mara/O1")
                            .replace("{aid}", "mara/O1/A1").replace("{run}", "run-x")
                            .replace("{kind}", "run").replace("{key}", "run-x"))
                token = "qs-serve-admin" if "admin" in operation.get("x-scopes", []) else "qs-serve-write"
                headers = {}
                if method.upper() not in ("GET",):
                    headers["Idempotency-Key"] = f"serve-{opid}"
                    headers["If-Match"] = "1"
                status, body, _ = req(self.port, method.upper(), concrete,
                                      body_for(opid) if method.upper() != "GET" else None,
                                      token=token, headers=headers)
                if status == 501:
                    failures.append(f"{method.upper()} {path} ({opid}) unexpectedly 501 {body}")
        self.assertEqual([], failures)


class TestFakeServer(ServerCase):
    def test_state_loads_two_leaders_and_reads(self):
        c = self.client(READ)
        goals = c.list_goals("mara")
        self.assertEqual(2, len(goals["items"]))
        board = c.get_board("mara")
        self.assertEqual("quest-board-snapshot/1", board["schema"])
        self.assertIn("revision", board)
        objs = c.list_objectives("mara", status="waiting")
        self.assertEqual(["mara/O2"], [o["id"] for o in objs["items"]])
        ctx = c.get_objective_context("mara", "mara/O1")
        self.assertEqual("mara/O1", ctx["objective"]["id"])

    def test_script_success_and_errors_three_route_kinds(self):
        c = self.client()
        # 1) create objective: success then scripted 422
        created = c.create_objective("mara", {"form": "new", "title": "Scripted create"},
                                     idempotency_key="script-create-1")
        self.assertEqual("new", created.get("form"))
        st, body, _ = req(self.port, "POST", "/__fake/script", {
            "route": "POST /v1/leaders/{l}/objectives",
            "respond": {"status": 422, "body": {"code": "title_required", "message": "title required", "field": "title"}}})
        self.assertEqual(200, st, body)
        with self.assertRaises(QuestApiError) as cm:
            c.create_objective("mara", {"form": "new", "title": "Second"}, idempotency_key="script-create-2")
        self.assertEqual(422, cm.exception.status)
        self.assertEqual("title_required", cm.exception.code)
        # 2) board GET: scripted 503
        st, body, _ = req(self.port, "POST", "/__fake/script", {
            "method": "GET", "path": "/v1/leaders/mara/board",
            "respond": {"status": 503, "body": {"code": "store_unavailable", "message": "down", "field": None}}})
        self.assertEqual(200, st, body)
        with self.assertRaises(QuestApiError) as cm:
            self.client(READ).get_board("mara")
        self.assertEqual(503, cm.exception.status)
        # 3) result POST: scripted 409
        st, body, _ = req(self.port, "POST", "/__fake/script", {
            "route": "POST /v1/runs/{run}/result",
            "respond": {"status": 409, "body": {"code": "result_locked", "message": "locked", "field": "run"}}})
        self.assertEqual(200, st, body)
        result = {"schema": "agent-result/1", "run": "run-scripted", "status": "complete", "summary": "done"}
        st, body, _ = req(self.port, "POST", "/v1/runs/run-scripted/result", result,
                          token=RUNTOK, headers={"Idempotency-Key": "script-result-1"})
        # scope result:run-fixture-1 does not cover run-scripted; signals scope does
        self.assertEqual(409, st, body)
        self.assertEqual("result_locked", body["code"])
        # recorded requests read back
        st, body, _ = req(self.port, "GET", "/__fake/requests")
        self.assertEqual(200, st)
        seen = {(r["method"], r["path"]) for r in body["requests"]}
        self.assertIn(("POST", "/v1/leaders/mara/objectives"), seen)
        self.assertIn(("POST", "/v1/runs/run-scripted/result"), seen)

    def test_script_invalid_response_rejected_with_schema_path(self):
        st, body, _ = req(self.port, "POST", "/__fake/script", {
            "route": "POST /v1/leaders/{l}/objectives",
            "respond": {"status": 201, "body": {"id": 42}}})
        self.assertEqual(400, st, body)
        self.assertIn("at /", str(body))

    def test_invalid_request_rejected_with_schema_path(self):
        st, body, _ = req(self.port, "POST", "/v1/leaders/mara/objectives",
                          {"form": "new"}, token=WRITE,
                          headers=write_headers("bad-create-1"))
        self.assertEqual(422, st, body)
        self.assertIn("/title", str(body))

    def test_quest_command_against_fake(self):
        env = dict(os.environ)
        env["PYTHONPATH"] = str(ROOT / "src")
        st, body, _ = req(self.port, "POST", "/__fake/script", {
            "route": "POST /v1/leaders/{l}/objectives/{id}/accept",
            "respond": {"status": 422, "body": {"code": "not_handed_over", "message": "no", "field": "handed_over"}}})
        self.assertEqual(200, st, body)
        proc = subprocess.run(
            [sys.executable, "-m", "quest_service.cli", "quest",
             "--base-url", f"http://127.0.0.1:{self.port}", "--token", WRITE, "--json",
             "objectives", "accept", "--leader", "mara", "--id", "mara/O1",
             "--if-match", "1", "--idempotency-key", "cli-accept-1"],
            capture_output=True, text=True, env=env, cwd=str(ROOT))
        self.assertEqual(1, proc.returncode, proc.stdout + proc.stderr)
        self.assertIn("not_handed_over", proc.stdout + proc.stderr)


class TestHttpLayer(ServerCase):
    def test_missing_token_401(self):
        st, body, _ = req(self.port, "GET", "/v1/leaders/mara/goals")
        self.assertEqual(401, st)

    def test_wrong_scope_403(self):
        st, _, _ = req(self.port, "POST", "/v1/leaders/mara/objectives",
                       {"form": "new", "title": "x"}, token=READ, headers=write_headers("ws-1"))
        self.assertEqual(403, st)

    def test_request_and_routine_tokens_limited_to_form(self):
        st, body, _ = req(self.port, "POST", "/v1/leaders/mara/objectives",
                          {"form": "new", "title": "x"}, token=REQUEST, headers=write_headers("req-1"))
        self.assertEqual(403, st, body)
        self.assertEqual("request tokens may not create objectives", body.get("message"))
        # NOT-1928: form=request is retired for every caller.
        st, body, _ = req(self.port, "POST", "/v1/leaders/mara/objectives",
                          {"form": "request", "title": "Please do x"}, token=REQUEST, headers=write_headers("req-2"))
        self.assertEqual(422, st, body)
        self.assertEqual("unsupported_form", body.get("code"))
        self.assertEqual("form", body.get("field"))
        st, body, _ = req(self.port, "POST", "/v1/leaders/mara/objectives",
                          {"form": "request", "title": "Please do x"}, token=REQUEST, headers=write_headers("req-2"))
        self.assertEqual(422, st, body)
        self.assertEqual("unsupported_form", body.get("code"))
        st, _, _ = req(self.port, "POST", "/v1/leaders/mara/objectives",
                       {"form": "request", "title": "x"}, token=ROUTINE, headers=write_headers("rou-1"))
        self.assertEqual(422, st)
        st, body, _ = req(self.port, "POST", "/v1/leaders/mara/objectives",
                          {"form": "routine", "title": "Nightly fixture"}, token=ROUTINE, headers=write_headers("rou-2"))
        self.assertEqual(201, st, body)

    def test_write_without_session_422(self):
        st, body, _ = req(self.port, "POST", "/v1/leaders/mara/objectives/mara/O1/accept",
                          {}, token=WRITE_NOSESSION, headers=write_headers("sess-1", 1))
        self.assertEqual(422, st, body)
        self.assertEqual("session_required", body.get("code"))
        self.assertEqual("session", body.get("field"))

    def test_body_session_field_rejected(self):
        st, body, _ = req(self.port, "POST", "/v1/leaders/mara/objectives/mara/O1/update",
                          {"session": "claude:evil", "title": "Hijack"}, token=WRITE,
                          headers=write_headers("bodysess-1", 1))
        self.assertEqual(422, st, body)
        self.assertEqual("immutable_field", body.get("code"))
        self.assertEqual("session", body.get("field"))

    def test_stale_version_412(self):
        st, body, _ = req(self.port, "POST", "/v1/leaders/mara/objectives/mara/O1/update",
                          {"title": "Stale"}, token=WRITE, headers=write_headers("stale-1", 99))
        self.assertEqual(412, st, body)

    def test_idempotency_replay_and_conflict(self):
        payload = {"form": "new", "title": "Idempotent once"}
        st1, b1, _ = req(self.port, "POST", "/v1/leaders/mara/objectives", payload,
                         token=WRITE, headers=write_headers("idem-1"))
        st2, b2, _ = req(self.port, "POST", "/v1/leaders/mara/objectives", payload,
                         token=WRITE, headers=write_headers("idem-1"))
        self.assertEqual(201, st1, b1)
        self.assertEqual(st1, st2)
        self.assertEqual(b1["id"], b2["id"])
        st3, b3, _ = req(self.port, "POST", "/v1/leaders/mara/objectives",
                         {"form": "new", "title": "Different"}, token=WRITE, headers=write_headers("idem-1"))
        self.assertEqual(409, st3, b3)
        self.assertEqual("payload_conflict", b3.get("code"))
        st4, b4, _ = req(self.port, "POST", "/v1/leaders/mara/objectives", payload, token=WRITE)
        self.assertEqual(422, st4, b4)

    def test_two_writers_different_objectives_both_succeed(self):
        c = self.client()
        o1 = c.update_objective("mara", "mara/O1", {"title": "Writer one O1"},
                                expected_version=1, idempotency_key="two-1")
        # second objective untouched version still 1; update via raw to be version-explicit
        o2 = c.update_objective("mara", "mara/O2", {"title": "Writer two O2"},
                                expected_version=1, idempotency_key="two-2")
        self.assertEqual(2, o1["version"])
        self.assertEqual(2, o2["version"])

    def test_revoked_token_401(self):
        st, body, _ = req(self.port, "POST", "/v1/tokens",
                          {"leader": "mara", "label": "ephemeral", "scopes": ["read:mara"]},
                          token=ADMIN, headers=write_headers("tok-create-1"))
        self.assertEqual(201, st, body)
        secret = body["secret"]
        tid = body["token"]["id"]
        st, _, _ = req(self.port, "GET", "/v1/leaders/mara/goals", token=secret)
        self.assertEqual(200, st)
        st, body, _ = req(self.port, "DELETE", f"/v1/tokens/{tid}", token=ADMIN,
                          headers=write_headers("tok-del-1"))
        self.assertEqual(200, st, body)
        st, _, _ = req(self.port, "GET", "/v1/leaders/mara/goals", token=secret)
        self.assertEqual(401, st)


class TestRepository(unittest.TestCase):
    def test_conformance_in_memory(self):
        run_repository_conformance(self, InMemoryRepository)


class TestResultCheckOffline(unittest.TestCase):
    def run_check(self, payload):
        env = dict(os.environ)
        env["PYTHONPATH"] = str(ROOT / "src")
        env.pop("QUEST_SERVICE_URL", None)
        return subprocess.run(
            [sys.executable, "-m", "quest_service.cli", "quest", "result", "submit", "--check"],
            input=json.dumps(payload), capture_output=True, text=True, env=env, cwd=str(ROOT))

    def test_valid_exits_zero(self):
        p = self.run_check({"schema": "agent-result/1", "run": "r1", "status": "complete", "summary": "ok"})
        self.assertEqual(0, p.returncode, p.stdout + p.stderr)

    def test_three_malformed_name_the_field(self):
        cases = [
            ({"schema": "agent-result/1", "status": "complete", "summary": "ok"}, "/run"),
            ({"schema": "agent-result/1", "run": "r1", "status": "banana", "summary": "ok"}, "/status"),
            ({"schema": "agent-result/9", "run": "r1", "status": "complete", "summary": "ok"}, "/schema"),
        ]
        for payload, field in cases:
            p = self.run_check(payload)
            self.assertNotEqual(0, p.returncode, payload)
            self.assertIn(field, p.stdout + p.stderr, payload)

    def test_cli_error_exit_2(self):
        env = dict(os.environ)
        env["PYTHONPATH"] = str(ROOT / "src")
        p = subprocess.run(
            [sys.executable, "-m", "quest_service.cli", "quest",
             "--base-url", "http://127.0.0.1:1", "--token", "qs-nope", "goals", "list", "--leader", "mara"],
            capture_output=True, text=True, env=env, cwd=str(ROOT), timeout=30)
        self.assertEqual(2, p.returncode, p.stdout + p.stderr)


class TestDrift(unittest.TestCase):
    def test_domain_fields_match_openapi_schemas(self):
        from quest_service import domain
        doc = json.loads(OPENAPI.read_text())
        schemas = doc["components"]["schemas"]
        mapping = {
            "Goal": domain.Goal, "Quest": domain.Quest, "Objective": domain.Objective,
            "Attempt": domain.Attempt, "Claim": domain.Claim, "Signal": domain.Signal,
            "Token": domain.Token, "Import": domain.ImportRow, "Event": domain.Event,
            "ObjectiveEvent": domain.ObjectiveEvent, "StoredResult": domain.StoredResult,
        }
        for name, cls in mapping.items():
            schema_fields = set(schemas[name]["properties"].keys())
            type_fields = {f for f in cls.__dataclass_fields__ if not f.startswith("_")}
            self.assertEqual(schema_fields, type_fields, f"{name}: schema-only={schema_fields-type_fields} type-only={type_fields-schema_fields}")

    def test_client_has_method_per_operation(self):
        doc = json.loads(OPENAPI.read_text())
        ops = [op["operationId"] for methods in doc["paths"].values() for op in methods.values()]
        missing = [o for o in ops if not hasattr(QuestClient, o)]
        self.assertEqual([], missing)

    def test_packaged_copies_match_canonical(self):
        pkg_openapi = ROOT / "src" / "quest_service" / "data" / "quest-service.openapi.json"
        pkg_schema = ROOT / "src" / "quest_service" / "data" / "agent-result-1.schema.json"
        pkg_fixture = ROOT / "src" / "quest_service" / "data" / "fake-fixtures" / "two-leaders.json"
        self.assertEqual(OPENAPI.read_bytes(), pkg_openapi.read_bytes())
        self.assertEqual(RESULT_SCHEMA.read_bytes(), pkg_schema.read_bytes())
        self.assertEqual(FIXTURES.read_bytes(), pkg_fixture.read_bytes())

    def test_agent_result_schema_matches_openapi_component(self):
        doc = json.loads(OPENAPI.read_text())
        comp = doc["components"]["schemas"]["AgentResult"]
        canon = json.loads(RESULT_SCHEMA.read_text())
        self.assertEqual(set(canon["required"]), set(comp["required"]))
        self.assertEqual(set(canon["properties"]), set(comp["properties"]))


class TestBoardQuestLeadFreshness(unittest.TestCase):
    """NOT-1924: the Python board's Quest lead_state is
    freshness-aware like work.mjs -- a stale or unobserved live
    session signal reads unknown, never running; a stale
    confirmed-ended signal still reads ended."""

    def test_stale_live_session_is_unknown_not_running(self):
        from quest_service.clock import FixedClock
        from quest_service.service import ServiceHandlers

        now = "2026-01-20T12:00:00-08:00"
        repo = InMemoryRepository()
        repo.upsert_goal({
            "id": "mara/G1", "leader": "mara", "title": "Fixture goal",
            "state": "active", "version": 1, "extra": {},
        })

        def quest(n, lead):
            repo.upsert_quest({
                "id": f"mara/G1/Q{n}", "leader": "mara", "goal_id": "mara/G1",
                "title": f"Quest {n}", "state": "active", "lead": lead,
                "version": 1, "extra": {},
            })

        def session(key, state, observed_at):
            record = {
                "kind": "session", "key": key, "leader": "mara",
                "body": {"state": state}, "version": 1, "extra": {},
            }
            if observed_at is not None:
                record["observed_at"] = observed_at
            repo.put_signal(record)

        quest(1, "claude:stale-live")     # live 3h ago -> unknown
        quest(2, "claude:fresh-live")     # live 30m ago -> running
        quest(3, "claude:stale-ended")    # ended 3h ago -> ended
        quest(4, "claude:unobserved")     # live, no observed_at -> unknown
        quest(5, None)                    # unowned -> both null
        session("claude:stale-live", "live", "2026-01-20T09:00:00-08:00")
        session("claude:fresh-live", "live", "2026-01-20T11:30:00-08:00")
        session("claude:stale-ended", "ended", "2026-01-20T09:00:00-08:00")
        session("claude:unobserved", "live", None)

        handlers = ServiceHandlers(repo, FixedClock(now))
        status, board, _ = handlers.getBoard(
            {"params": {"l": "mara"}, "headers": {}})
        self.assertEqual(200, status)
        by_id = {q["id"]: q for q in board["goals"][0]["quests"]}
        self.assertEqual("unknown", by_id["mara/G1/Q1"]["lead_state"])
        self.assertEqual("running", by_id["mara/G1/Q2"]["lead_state"])
        self.assertEqual("ended", by_id["mara/G1/Q3"]["lead_state"])
        self.assertEqual("unknown", by_id["mara/G1/Q4"]["lead_state"])
        self.assertIsNone(by_id["mara/G1/Q5"]["lead"])
        self.assertIsNone(by_id["mara/G1/Q5"]["lead_state"])

    def _board_repo(self):
        repo = InMemoryRepository()
        repo.upsert_goal({
            "id": "mara/G1", "leader": "mara", "title": "Fixture goal",
            "state": "active", "version": 1, "extra": {},
        })
        repo.put_signal({
            "kind": "session", "key": "claude:fresh-live", "leader": "mara",
            "body": {"state": "live"}, "version": 1, "extra": {},
            "observed_at": "2026-01-20T11:30:00-08:00",
        })
        return repo

    def test_explicit_null_lead_ignores_extra_lead(self):
        # NOT-1924 repair: a top-level lead that is present -- even
        # explicitly null or empty -- is authoritative (mirrors the
        # Node questLeadOf presence rule). Only a quest with no
        # top-level lead falls back to a legacy extra.lead.
        from quest_service.clock import FixedClock
        from quest_service.service import ServiceHandlers

        repo = self._board_repo()

        def quest(n, fields, extra):
            rec = {
                "id": f"mara/G1/Q{n}", "leader": "mara", "goal_id": "mara/G1",
                "title": f"Quest {n}", "state": "active",
                "version": 1, "extra": extra,
            }
            rec.update(fields)
            repo.upsert_quest(rec)

        quest(1, {"lead": None}, {"lead": "claude:fresh-live"})   # unowned
        quest(2, {}, {"lead": "claude:fresh-live"})                # legacy extra.lead
        quest(3, {"lead": ""}, {"lead": "claude:fresh-live"})     # unowned

        handlers = ServiceHandlers(repo, FixedClock("2026-01-20T12:00:00-08:00"))
        status, board, _ = handlers.getBoard(
            {"params": {"l": "mara"}, "headers": {}})
        self.assertEqual(200, status)
        by_id = {q["id"]: q for q in board["goals"][0]["quests"]}
        self.assertIsNone(by_id["mara/G1/Q1"]["lead"])
        self.assertIsNone(by_id["mara/G1/Q1"]["lead_state"])
        self.assertEqual("claude:fresh-live", by_id["mara/G1/Q2"]["lead"])
        self.assertEqual("running", by_id["mara/G1/Q2"]["lead_state"])
        self.assertIsNone(by_id["mara/G1/Q3"]["lead"])
        self.assertIsNone(by_id["mara/G1/Q3"]["lead_state"])

    def test_conditional_board_expires_when_live_lead_ages_out(self):
        # NOT-1924 repair: getBoard must not answer 304 from the
        # revision alone once a cached fresh running lead has aged
        # past the signal TTL, even though nothing was written.
        from quest_service.clock import FixedClock
        from quest_service.service import ServiceHandlers

        repo = self._board_repo()
        repo.upsert_quest({
            "id": "mara/G1/Q1", "leader": "mara", "goal_id": "mara/G1",
            "title": "Quest 1", "state": "active", "lead": "claude:fresh-live",
            "version": 1, "extra": {},
        })

        fresh = ServiceHandlers(repo, FixedClock("2026-01-20T12:00:00-08:00"))
        status, board, headers = fresh.getBoard(
            {"params": {"l": "mara"}, "headers": {}})
        self.assertEqual(200, status)
        quest = board["goals"][0]["quests"][0]
        self.assertEqual("running", quest["lead_state"])
        etag = headers["ETag"]
        revision = board["revision"]

        # Immediate conditional revalidation still answers 304.
        status, _, _ = fresh.getBoard(
            {"params": {"l": "mara"}, "headers": {"if-none-match": etag}})
        self.assertEqual(304, status)

        # Advance the clock past the 3600s TTL with no write: the
        # conditional read must revalidate in full and report the
        # lead unknown instead of reusing the cached running board.
        aged = ServiceHandlers(repo, FixedClock("2026-01-20T14:00:00-08:00"))
        status, board, headers = aged.getBoard(
            {"params": {"l": "mara"}, "headers": {"if-none-match": etag}})
        self.assertEqual(200, status)
        self.assertEqual(revision, board["revision"])
        self.assertEqual(etag, headers["ETag"])
        quest = board["goals"][0]["quests"][0]
        self.assertEqual("claude:fresh-live", quest["lead"])
        self.assertEqual("unknown", quest["lead_state"])


if __name__ == "__main__":
    unittest.main()

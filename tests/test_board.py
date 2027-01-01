"""Board tests on the invented-owner fixture snapshot. No network beyond loopback."""
import hashlib
import json
import os
import pathlib
import socket
import threading
import unittest
import urllib.error
import urllib.request
from unittest.mock import patch

ROOT = pathlib.Path(__file__).resolve().parent.parent
FIXTURES = ROOT / "tests" / "fixtures"

import sys
sys.path.insert(0, str(ROOT / "src"))

from quest_board import __version__  # noqa: E402
from quest_board.cli import main as cli_main  # noqa: E402
from quest_board.render import render_page  # noqa: E402
from quest_board.server import make_server  # noqa: E402
from quest_board.snapshot import SnapshotError, validate_snapshot  # noqa: E402

SNAPSHOT_CMD = f"bash {FIXTURES / 'snapshot-cmd.sh'}"
ACTION_CMD = f"bash {FIXTURES / 'action-cmd.sh'}"


def load_fixture():
    return json.loads((FIXTURES / "snapshot.json").read_text(encoding="utf-8"))


class SnapshotValidationTest(unittest.TestCase):
    def test_fixture_validates_and_schema_file_matches(self):
        data = load_fixture()
        validate_snapshot(data)
        schema = json.loads(
            (ROOT / "schema" / "quest-board-snapshot-1.schema.json").read_text(encoding="utf-8")
        )
        self.assertEqual(schema["properties"]["schema"]["const"], "quest-board-snapshot/1")
        self.assertEqual(sorted(schema["required"]), ["generated_at", "goals", "schema"])

    def test_wrong_schema_version_rejected(self):
        data = load_fixture()
        data["schema"] = "quest-board-snapshot/2"
        with self.assertRaises(SnapshotError):
            validate_snapshot(data)

    def test_missing_goal_title_rejected(self):
        data = load_fixture()
        del data["goals"][0]["title"]
        with self.assertRaises(SnapshotError):
            validate_snapshot(data)

    def test_unknown_group_rejected(self):
        data = load_fixture()
        data["goals"][0]["quests"][0]["group"] = "bogus"
        with self.assertRaises(SnapshotError):
            validate_snapshot(data)


class RenderTest(unittest.TestCase):
    def test_page_shows_goals_quests_and_groups(self):
        page = render_page(load_fixture())
        for phrase in [
            "Ship the demo robot",
            "Assemble the fixture chassis",
            "Choose the fixture paint colour",
            "Label the first fixture page",
            "Order fixture parts",
            load_fixture()["owner"]["name"],
            "Needs you",
            "Left to do",
            "In flight",
        ]:
            self.assertIn(phrase, page)

    def test_page_escapes_html(self):
        data = load_fixture()
        data["goals"][0]["quests"][0]["title"] = '<script>alert(1)</script>'
        page = render_page(data)
        self.assertNotIn("<script>alert(1)</script>", page)
        self.assertIn("&lt;script&gt;", page)


class ServerTest(unittest.TestCase):
    def setUp(self):
        self.server = make_server(SNAPSHOT_CMD, ACTION_CMD, "127.0.0.1", 0)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()

    def url(self, path):
        return f"http://127.0.0.1:{self.port}{path}"

    def test_fixture_page_answers(self):
        with urllib.request.urlopen(self.url("/"), timeout=5) as resp:
            self.assertEqual(resp.status, 200)
            body = resp.read().decode("utf-8")
        self.assertIn("Assemble the fixture chassis", body)
        self.assertIn("/assets/board.css", body)
        self.assertIn('rel="icon" href="/assets/favicon.svg"', body)

    def test_assets_and_health(self):
        with urllib.request.urlopen(self.url("/assets/favicon.svg"), timeout=5) as resp:
            # Original board favicon from agent-box PR #183.
            self.assertEqual(
                hashlib.sha256(resp.read()).hexdigest(),
                "8ff370e0416fa721a8886d5ce56139aa02bf7a242f9e07866dbaf50345e59c62",
            )
        with urllib.request.urlopen(self.url("/assets/board.css"), timeout=5) as resp:
            self.assertEqual(resp.status, 200)
            self.assertIn(b".quest", resp.read())
        with urllib.request.urlopen(self.url("/healthz"), timeout=5) as resp:
            payload = json.loads(resp.read().decode("utf-8"))
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["version"], __version__)

    def test_snapshot_json_endpoint(self):
        with urllib.request.urlopen(self.url("/snapshot.json"), timeout=5) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        self.assertEqual(data["schema"], "quest-board-snapshot/1")
        self.assertEqual(data["owner"]["name"], load_fixture()["owner"]["name"])

    def test_action_stub_roundtrip(self):
        req = urllib.request.Request(
            self.url("/actions/hold"),
            data=json.dumps({"goal_id": "G1", "quest_id": "G1/Q1"}).encode(),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=5) as resp:
            payload = json.loads(resp.read().decode("utf-8"))
        self.assertTrue(payload["ok"])
        self.assertTrue(payload["stub"])
        self.assertEqual(payload["action"], "hold")
        self.assertEqual(payload["echo"]["payload"]["quest_id"], "G1/Q1")

    def test_bad_action_name_rejected(self):
        req = urllib.request.Request(
            self.url("/actions/Hold/../x"),
            data=b"{}",
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            urllib.request.urlopen(req, timeout=5)
        self.assertEqual(ctx.exception.code, 404)


class ServerBindTest(unittest.TestCase):
    def test_make_server_does_not_block_on_reverse_dns(self):
        # http.server.HTTPServer.server_bind calls socket.getfqdn(host),
        # a reverse-DNS lookup that can stall startup for tens of
        # seconds on hosts with slow resolvers (observed on the macOS
        # CI runner: no listening line within 30s). Binding must not
        # depend on it.
        def forbidden(host):
            raise AssertionError("reverse DNS lookup during server_bind")

        with patch.object(socket, "getfqdn", forbidden):
            server = make_server(SNAPSHOT_CMD, ACTION_CMD, "127.0.0.1", 0)
        try:
            self.assertEqual(server.server_name, "127.0.0.1")
            self.assertEqual(server.server_port, server.server_address[1])
        finally:
            server.server_close()


class BrokenSnapshotServerTest(unittest.TestCase):
    def test_broken_snapshot_cmd_gives_502_not_traceback(self):
        server = make_server("false", ACTION_CMD, "127.0.0.1", 0)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            port = server.server_address[1]
            with self.assertRaises(urllib.error.HTTPError) as ctx:
                urllib.request.urlopen(f"http://127.0.0.1:{port}/", timeout=5)
            self.assertEqual(ctx.exception.code, 502)
            body = ctx.exception.read().decode("utf-8", "replace")
            self.assertNotIn("Traceback", body)
        finally:
            server.shutdown()
            server.server_close()


class CliTest(unittest.TestCase):
    def test_version_flag_prints_version(self):
        import io
        from contextlib import redirect_stdout

        out = io.StringIO()
        with redirect_stdout(out):
            rc = cli_main(["--version"])
        self.assertEqual(rc, 0)
        self.assertEqual(out.getvalue().strip(), __version__)
        self.assertTrue(__version__)


if __name__ == "__main__":
    unittest.main()

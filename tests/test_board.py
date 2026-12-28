"""Board tests on the invented-owner fixture snapshot. No network beyond loopback."""
import copy
import json
import os
import pathlib
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone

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


BASE_EPOCH = datetime(2026, 6, 1, 12, 0, 0, tzinfo=timezone.utc).timestamp()


def iso(epoch):
    return datetime.fromtimestamp(epoch, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def snapshot_variant(quest_title, generated_epoch):
    data = copy.deepcopy(load_fixture())
    data["generated_at"] = iso(generated_epoch)
    data["goals"][0]["quests"][0]["title"] = quest_title
    return data


class FakeClock:
    def __init__(self, start):
        self.t = float(start)

    def __call__(self):
        return self.t

    def advance(self, seconds):
        self.t += seconds


def start_server(server):
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return thread


def fetch(url, timeout=5):
    with urllib.request.urlopen(url, timeout=timeout) as resp:
        return resp.status, resp.headers, resp.read().decode("utf-8")


def fetch_error(url, timeout=5):
    try:
        fetch(url, timeout=timeout)
    except urllib.error.HTTPError as exc:
        return exc.code, exc.headers, exc.read().decode("utf-8", "replace")
    raise AssertionError(f"expected HTTP error for {url}")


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

    def test_metadata_line_shows_elapsed_generation_age(self):
        data = load_fixture()
        gen = datetime(2026, 1, 15, 12, 0, 0, tzinfo=timezone.utc).timestamp()
        page = render_page(data, now=gen + 120)
        self.assertIn(
            "Snapshot generated 2026-01-15T12:00:00Z · 2 min ago · refreshes every 300 seconds",
            page,
        )
        page2 = render_page(data, now=gen + 180)
        self.assertIn("3 min ago", page2)

    def test_metadata_line_labels_cache_age_when_generation_unparseable(self):
        data = load_fixture()
        data["generated_at"] = "not-a-date"
        page = render_page(data, fetched_at=BASE_EPOCH, now=BASE_EPOCH + 120)
        self.assertIn("Cached 2 min ago", page)
        self.assertIn("refreshes every 300 seconds", page)
        self.assertNotIn("Snapshot generated", page)


class ServerTest(unittest.TestCase):
    def setUp(self):
        self.server = make_server(SNAPSHOT_CMD, ACTION_CMD, "127.0.0.1", 0)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.assertTrue(self.server.snapshot_store.wait_for_snapshot(timeout=5))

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

    def test_assets_and_health(self):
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


class BrokenSnapshotServerTest(unittest.TestCase):
    def test_broken_snapshot_cmd_gives_retryable_503_not_traceback(self):
        server = make_server("false", ACTION_CMD, "127.0.0.1", 0)
        start_server(server)
        try:
            self.assertTrue(server.snapshot_store.wait_idle(timeout=5))
            port = server.server_address[1]
            code, headers, body = fetch_error(f"http://127.0.0.1:{port}/", timeout=5)
            self.assertEqual(code, 503)
            self.assertEqual(headers.get("Retry-After"), "5")
            self.assertNotIn("Traceback", body)
            code, headers, _ = fetch_error(f"http://127.0.0.1:{port}/snapshot.json", timeout=5)
            self.assertEqual(code, 503)
            self.assertEqual(headers.get("Retry-After"), "5")
        finally:
            server.shutdown()
            server.server_close()


class SlowRefreshTest(unittest.TestCase):
    def _make(self, runner, clock, **kwargs):
        defaults = dict(
            refresh_interval=3600, retry_delay=3600, clock=clock, snapshot_runner=runner
        )
        defaults.update(kwargs)
        server = make_server("ignored-by-runner", ACTION_CMD, "127.0.0.1", 0, **defaults)
        start_server(server)
        self.addCleanup(lambda: (server.shutdown(), server.server_close()))
        return server, f"http://127.0.0.1:{server.server_address[1]}"

    def test_slow_refresh_serves_last_good_then_switches(self):
        clock = FakeClock(BASE_EPOCH)
        snap_a = snapshot_variant("Fixture chassis A", BASE_EPOCH - 120)
        snap_b = snapshot_variant("Fixture chassis B", BASE_EPOCH + 76)
        calls = []
        started = threading.Event()
        release = threading.Event()

        def runner(cmd, timeout=None):
            calls.append(timeout)
            if len(calls) == 1:
                return copy.deepcopy(snap_a)
            started.set()
            release.wait(timeout=10)
            return copy.deepcopy(snap_b)

        server, base = self._make(runner, clock)
        store = server.snapshot_store
        self.assertTrue(store.wait_for_snapshot(timeout=5))
        status, _, body = fetch(f"{base}/")
        self.assertEqual(status, 200)
        self.assertIn("Fixture chassis A", body)
        self.assertIn("Snapshot generated", body)
        self.assertIn("2 min ago", body)

        # Age grows with the controlled clock while A is served.
        clock.advance(60)
        _, _, body = fetch(f"{base}/")
        self.assertIn("3 min ago", body)

        # Second refresh: held behind a barrier. Advance past the old 10s
        # deadline (16s simulated build) without sleeping.
        store.request_refresh()
        self.assertTrue(started.wait(timeout=5))
        clock.advance(16)

        def hit(path):
            try:
                status, headers, text = fetch(f"{base}{path}", timeout=2)
                return status, text
            except urllib.error.HTTPError as exc:
                return exc.code, exc.read().decode("utf-8", "replace")

        with ThreadPoolExecutor(max_workers=8) as pool:
            results = list(pool.map(hit, ["/", "/snapshot.json"] * 6))
        for path, (status, text) in zip(["/", "/snapshot.json"] * 6, results):
            self.assertEqual(status, 200, path)
            if path == "/":
                self.assertIn("Fixture chassis A", text)
            else:
                self.assertEqual(json.loads(text), snap_a)
        self.assertEqual(len(calls), 2, "exactly one background refresh must run")
        self.assertTrue(all(t is not None and t >= 16 for t in calls), calls)

        release.set()
        self.assertTrue(store.wait_idle(timeout=5))
        _, _, body = fetch(f"{base}/")
        self.assertIn("Fixture chassis B", body)
        self.assertNotIn("Fixture chassis A", body)
        self.assertIn("just now", body)
        _, _, text = fetch(f"{base}/snapshot.json")
        self.assertEqual(json.loads(text), snap_b)
        self.assertEqual(len(calls), 2)

        # Age resets on replacement, then grows again from B's generation.
        clock.advance(120)
        _, _, body = fetch(f"{base}/")
        self.assertIn("2 min ago", body)

    def test_empty_cache_slow_startup_is_503_never_502(self):
        clock = FakeClock(BASE_EPOCH)
        snap_a = snapshot_variant("Fixture chassis A", BASE_EPOCH - 120)
        started = threading.Event()
        release = threading.Event()

        def runner(cmd, timeout=None):
            started.set()
            release.wait(timeout=10)
            return copy.deepcopy(snap_a)

        server, base = self._make(runner, clock)
        self.assertTrue(started.wait(timeout=5))
        for path in ("/", "/snapshot.json"):
            code, headers, body = fetch_error(f"{base}{path}", timeout=2)
            self.assertEqual(code, 503, path)
            self.assertEqual(headers.get("Retry-After"), "5", path)
            self.assertNotIn("Traceback", body)
        release.set()
        self.assertTrue(server.snapshot_store.wait_for_snapshot(timeout=5))
        status, _, _ = fetch(f"{base}/")
        self.assertEqual(status, 200)

    def test_real_command_failures_preserve_last_good_then_recover(self):
        clock = FakeClock(BASE_EPOCH)
        snap_a = snapshot_variant("Fixture chassis A", BASE_EPOCH - 120)
        snap_b = snapshot_variant("Fixture chassis B", BASE_EPOCH + 360)
        invalid = snapshot_variant("bad", BASE_EPOCH)
        invalid["schema"] = "quest-board-snapshot/2"
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = pathlib.Path(tmp)
            (tmp_path / "a.json").write_text(json.dumps(snap_a), encoding="utf-8")
            (tmp_path / "b.json").write_text(json.dumps(snap_b), encoding="utf-8")
            (tmp_path / "invalid.json").write_text(json.dumps(invalid), encoding="utf-8")
            mode_file = tmp_path / "mode"
            mode_file.write_text("a", encoding="utf-8")
            script = tmp_path / "cmd.sh"
            script.write_text(
                "#!/usr/bin/env bash\n"
                'mode="$(cat "$1")"\n'
                'case "$mode" in\n'
                '  a) cat "$2" ;;\n'
                '  b) cat "$3" ;;\n'
                '  invalid) cat "$4" ;;\n'
                "  nonzero) echo boom >&2; exit 3 ;;\n"
                "  partial) printf '{\"schema\":' ;;\n"
                "  timeout) sleep 5 ;;\n"
                "  *) exit 9 ;;\n"
                "esac\n",
                encoding="utf-8",
            )
            cmd = (
                f"bash {script} {mode_file} {tmp_path / 'a.json'} "
                f"{tmp_path / 'b.json'} {tmp_path / 'invalid.json'}"
            )
            # Small worker timeout so the real timeout mode is killed fast;
            # other modes complete well within it.
            server = make_server(
                cmd, ACTION_CMD, "127.0.0.1", 0,
                refresh_interval=3600, retry_delay=3600, snapshot_timeout=0.5,
                clock=clock,
            )
            start_server(server)
            try:
                base = f"http://127.0.0.1:{server.server_address[1]}"
                store = server.snapshot_store
                self.assertTrue(store.wait_for_snapshot(timeout=5))
                expected_ages = ["3 min ago", "4 min ago", "5 min ago",
                                 "6 min ago", "7 min ago", "8 min ago"]
                modes = ["nonzero", "partial", "invalid", "timeout", "unavailable", "nonzero"]
                for mode, age_text in zip(modes, expected_ages):
                    clock.advance(60)
                    if mode == "unavailable":
                        store.snapshot_cmd = "/definitely/missing/quest-snapshot-cmd"
                    else:
                        store.snapshot_cmd = cmd
                        mode_file.write_text(mode, encoding="utf-8")
                    with self.subTest(mode=mode):
                        store.refresh_now()
                        self.assertIsNotNone(store.last_error)
                        status, _, body = fetch(f"{base}/", timeout=2)
                        self.assertEqual(status, 200)
                        self.assertIn("Fixture chassis A", body)
                        self.assertIn(age_text, body)
                        status, _, text = fetch(f"{base}/snapshot.json", timeout=2)
                        self.assertEqual(status, 200)
                        self.assertEqual(json.loads(text), snap_a)
                # Recovery on next valid refresh.
                store.snapshot_cmd = cmd
                mode_file.write_text("b", encoding="utf-8")
                store.refresh_now()
                self.assertIsNone(store.last_error)
                _, _, body = fetch(f"{base}/")
                self.assertIn("Fixture chassis B", body)
                self.assertIn("just now", body)
                _, _, text = fetch(f"{base}/snapshot.json")
                self.assertEqual(json.loads(text), snap_b)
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

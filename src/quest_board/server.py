"""HTTP server: serves the board page, its assets, and action proxying.

The server renders whatever its snapshot command prints. Actions are
proxied to an action command: POST /actions/<name> with a JSON body
runs `<action-cmd> <name>` with that JSON on stdin and returns the
command's JSON stdout. Commands are split with shlex and run without
a shell. The server binds loopback by default.

Snapshot serving is cache-first: ``make_server`` starts one shared
background refresh thread that warms the cache on launch and refreshes
it periodically (and retries after failures). Requests never wait on a
slow snapshot build: while a refresh runs, ``/`` and ``/snapshot.json``
promptly serve the last validated snapshot. The cached snapshot is
replaced atomically, and only on a valid success; timeouts, unavailable
commands, nonzero exits and invalid output preserve the previous
snapshot. With no cached snapshot yet, board routes answer 503 with
``Retry-After`` (a retryable loading response) instead of 502.
"""
import json
import re
import shlex
import subprocess
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from importlib.resources import files

from . import __version__
from .render import render_page
from .snapshot import SNAPSHOT_SCHEMA, run_snapshot_cmd, validate_snapshot

ACTION_NAME_RE = re.compile(r"^[a-z][a-z0-9-]*$")
ASSETS = {"board.css": "text/css; charset=utf-8", "board.js": "text/javascript; charset=utf-8"}

# Bounded deadline for the background snapshot worker, independent of any
# HTTP request latency. Deliberately far above the old synchronous 10s
# request deadline so a slow-but-valid build (e.g. ~16s) can complete.
DEFAULT_SNAPSHOT_TIMEOUT = 120
DEFAULT_REFRESH_INTERVAL = 300
DEFAULT_RETRY_DELAY = 5
RETRY_AFTER = "5"


def _default_runner(cmd, timeout=None):
    return run_snapshot_cmd(cmd, timeout=DEFAULT_SNAPSHOT_TIMEOUT if timeout is None else timeout)


class SnapshotStore:
    """Per-server last-validated-snapshot cache with one background refresher.

    A single daemon thread performs every refresh, so concurrent requests
    can never start a second build: ``request_refresh`` while a refresh is
    running is a no-op. Only validated successes replace the cache.
    """

    def __init__(
        self,
        snapshot_cmd,
        *,
        timeout=DEFAULT_SNAPSHOT_TIMEOUT,
        refresh_interval=DEFAULT_REFRESH_INTERVAL,
        retry_delay=DEFAULT_RETRY_DELAY,
        clock=None,
        runner=None,
    ):
        self.snapshot_cmd = snapshot_cmd
        self.timeout = timeout
        self.refresh_interval = refresh_interval
        self.retry_delay = retry_delay
        self._clock = clock or time.time
        self._runner = runner or _default_runner
        self._cond = threading.Condition()
        self._snapshot = None
        self._fetched_at = None
        self._last_error = None
        self._last_attempt_at = None
        self._refreshing = False
        self._attempts = 0
        self._wake = False
        self._stopped = False
        self._thread = None

    # -- introspection -------------------------------------------------
    def get(self):
        with self._cond:
            return self._snapshot, self._fetched_at

    @property
    def current(self):
        return self.get()[0]

    @property
    def last_error(self):
        with self._cond:
            return self._last_error

    @property
    def is_refreshing(self):
        with self._cond:
            return self._refreshing

    # -- lifecycle -----------------------------------------------------
    def start(self):
        with self._cond:
            if self._thread is not None:
                return
            self._thread = threading.Thread(
                target=self._loop, name="quest-board-snapshot-refresh", daemon=True
            )
            self._thread.start()

    def stop(self):
        with self._cond:
            self._stopped = True
            self._wake = True
            self._cond.notify_all()

    # -- refresh triggers ---------------------------------------------
    def request_refresh(self):
        """Wake the background thread to refresh now (single-flight)."""
        with self._cond:
            if self._stopped or self._refreshing:
                return False
            self._wake = True
            self._cond.notify_all()
            return True

    def ensure_refresh(self):
        """Non-blocking: queue a refresh only if empty, stale, or retry due."""
        now = self._clock()
        with self._cond:
            if self._stopped or self._refreshing:
                return
            if self._snapshot is None:
                due = True
            elif (
                self._last_error is not None
                and self._last_attempt_at is not None
                and now - self._last_attempt_at >= self.retry_delay
            ):
                due = True
            elif self._fetched_at is not None and now - self._fetched_at >= self.refresh_interval:
                due = True
            else:
                due = False
            if due:
                self._wake = True
                self._cond.notify_all()

    def now(self):
        return self._clock()

    def refresh_now(self, timeout=None):
        """Request a refresh and wait for that attempt to finish."""
        with self._cond:
            if self._refreshing:
                return self._cond.wait_for(lambda: not self._refreshing, timeout=timeout)
            attempts_before = self._attempts
        self.request_refresh()
        with self._cond:
            return self._cond.wait_for(
                lambda: self._attempts > attempts_before and not self._refreshing,
                timeout=timeout,
            )

    # -- waiting (tests / callers that must wait, never request paths) -
    def wait_idle(self, timeout=None):
        with self._cond:
            return self._cond.wait_for(lambda: not self._refreshing, timeout=timeout)

    def wait_for_snapshot(self, timeout=None):
        with self._cond:
            return self._cond.wait_for(lambda: self._snapshot is not None, timeout=timeout)

    # -- background loop ------------------------------------------------
    def _loop(self):
        need_refresh = True  # warm the cache on launch
        while True:
            wait_seconds = self._refresh_once() if need_refresh else self.refresh_interval
            need_refresh = False
            with self._cond:
                if self._stopped:
                    return
                self._wake = False
                self._cond.wait_for(
                    lambda: self._wake or self._stopped, timeout=wait_seconds
                )
                if self._stopped:
                    return
                need_refresh = True

    def _refresh_once(self):
        with self._cond:
            if self._stopped:
                return self.retry_delay
            self._refreshing = True
            self._attempts += 1
            cmd = self.snapshot_cmd
            timeout = self.timeout
            self._cond.notify_all()
        error = None
        data = None
        try:
            data = validate_snapshot(self._runner(cmd, timeout=timeout))
        except Exception as exc:  # SnapshotError or runner failure: preserve cache
            error = exc
        with self._cond:
            self._refreshing = False
            self._last_attempt_at = self._clock()
            if error is None:
                self._snapshot = data
                self._fetched_at = self._clock()
                self._last_error = None
                wait_seconds = self.refresh_interval
            else:
                self._last_error = str(error)
                wait_seconds = self.retry_delay
            self._cond.notify_all()
        return wait_seconds


class _BoardServer(ThreadingHTTPServer):
    daemon_threads = True

    def server_close(self):
        store = getattr(self, "snapshot_store", None)
        if store is not None:
            store.stop()
        super().server_close()


class BoardHandler(BaseHTTPRequestHandler):
    server_version = f"quest-board/{__version__}"
    snapshot_cmd = ""
    action_cmd = ""
    quiet = True

    def log_message(self, fmt, *args):
        if not self.quiet:
            super().log_message(fmt, *args)

    def _send(self, status, body, content_type="text/plain; charset=utf-8", headers=None):
        if isinstance(body, str):
            body = body.encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        for name, value in (headers or {}).items():
            self.send_header(name, value)
        self.end_headers()
        self.wfile.write(body)

    def _store(self):
        store = getattr(self.server, "snapshot_store", None)
        if store is None:  # a handler used without make_server: build a one-shot store
            store = SnapshotStore(self.snapshot_cmd)
            self.server.snapshot_store = store
            store.start()
        return store

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path == "/healthz":
            self._send(200, json.dumps({"ok": True, "version": __version__}), "application/json")
            return
        if path.startswith("/assets/"):
            name = path[len("/assets/"):]
            if name in ASSETS:
                data = (files("quest_board.assets") / name).read_bytes()
                self._send(200, data, ASSETS[name])
            else:
                self._send(404, "not found")
            return
        if path in ("/", "/snapshot.json"):
            store = self._store()
            store.ensure_refresh()
            snapshot, fetched_at = store.get()
            if snapshot is None:
                self._send(
                    503,
                    "snapshot loading; retry shortly",
                    headers={"Retry-After": RETRY_AFTER},
                )
                return
            if path == "/snapshot.json":
                self._send(200, json.dumps(snapshot), "application/json")
            else:
                self._send(
                    200,
                    render_page(snapshot, fetched_at=fetched_at, now=store.now()),
                    "text/html; charset=utf-8",
                )
            return
        self._send(404, "not found")

    def do_POST(self):
        path = self.path.split("?", 1)[0]
        match = re.fullmatch(r"/actions/([^/]+)", path)
        if not match or not ACTION_NAME_RE.match(match.group(1)):
            self._send(404, "not found")
            return
        action = match.group(1)
        if not self.action_cmd:
            self._send(501, "no action command configured")
            return
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        raw = self.rfile.read(length) if length > 0 else b"{}"
        try:
            payload = json.loads(raw.decode("utf-8") or "{}")
            if not isinstance(payload, dict):
                raise ValueError("body must be a JSON object")
        except (ValueError, UnicodeDecodeError) as exc:
            self._send(400, f"bad action body: {exc}")
            return
        envelope = {"action": action, "snapshot_schema": SNAPSHOT_SCHEMA, "payload": payload}
        argv = shlex.split(self.action_cmd) + [action]
        try:
            proc = subprocess.run(
                argv,
                input=json.dumps(envelope),
                capture_output=True,
                text=True,
                timeout=10,
                check=False,
            )
        except (OSError, subprocess.TimeoutExpired) as exc:
            self._send(502, f"action command failed: {exc}")
            return
        if proc.returncode != 0:
            detail = (proc.stderr or "").strip().splitlines()
            self._send(
                502,
                "action command exited %d%s"
                % (proc.returncode, f": {detail[-1][:200]}" if detail else ""),
            )
            return
        try:
            result = json.loads(proc.stdout)
        except json.JSONDecodeError:
            self._send(502, "action command did not print JSON")
            return
        self._send(200, json.dumps(result), "application/json")


def make_server(
    snapshot_cmd,
    action_cmd="",
    host="127.0.0.1",
    port=8765,
    *,
    refresh_interval=DEFAULT_REFRESH_INTERVAL,
    snapshot_timeout=DEFAULT_SNAPSHOT_TIMEOUT,
    retry_delay=DEFAULT_RETRY_DELAY,
    clock=None,
    snapshot_runner=None,
):
    class Handler(BoardHandler):
        pass

    Handler.snapshot_cmd = snapshot_cmd
    Handler.action_cmd = action_cmd or ""
    store = SnapshotStore(
        snapshot_cmd,
        timeout=snapshot_timeout,
        refresh_interval=refresh_interval,
        retry_delay=retry_delay,
        clock=clock,
        runner=snapshot_runner,
    )
    server = _BoardServer((host, port), Handler)
    server.snapshot_store = store
    store.start()  # start warming on launch
    return server

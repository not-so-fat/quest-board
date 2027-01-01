"""HTTP server: serves the board page, its assets, and action proxying.

Two snapshot sources, exactly one per server:

- live: ``quest_url`` + ``leader`` -- every page request performs one
  scoped ``GET /v1/leaders/<leader>/board`` against the quest service
  (see ``snapshot.fetch_board_snapshot``). Nothing is cached and no
  fallback copy is kept, so the first load after a service commit
  already shows it, and an unavailable service answers an explicit
  502 instead of a stale page.
- pre-cutover: ``snapshot_cmd`` -- a command (no shell) whose stdout
  is the snapshot document, run on every page request.

Actions are proxied to an action command in both modes:
POST /actions/<name> with a JSON body runs `<action-cmd> <name>` with
that JSON on stdin and returns the command's JSON stdout. Commands
are split with shlex and run without a shell. The server binds
loopback by default.
"""
import json
import re
import shlex
import socketserver
import subprocess
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from importlib.resources import files

from . import __version__
from .render import render_page
from .snapshot import (
    SNAPSHOT_SCHEMA,
    SnapshotError,
    fetch_board_snapshot,
    run_snapshot_cmd,
)

ACTION_NAME_RE = re.compile(r"^[a-z][a-z0-9-]*$")
ASSETS = {
    "board.css": "text/css; charset=utf-8",
    "board.js": "text/javascript; charset=utf-8",
    "favicon.svg": "image/svg+xml",
}


class BoardHandler(BaseHTTPRequestHandler):
    server_version = f"quest-board/{__version__}"
    snapshot_cmd = ""
    quest_url = ""
    leader = ""
    quest_token = None
    quest_timeout = 5
    action_cmd = ""
    quiet = True

    def log_message(self, fmt, *args):
        if not self.quiet:
            super().log_message(fmt, *args)

    def _send(self, status, body, content_type="text/plain; charset=utf-8",
              extra_headers=None):
        if isinstance(body, str):
            body = body.encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        for name, value in (extra_headers or {}).items():
            self.send_header(name, value)
        self.end_headers()
        self.wfile.write(body)

    def _snapshot(self):
        if self.quest_url:
            return fetch_board_snapshot(
                self.quest_url, self.leader,
                token=self.quest_token, timeout=self.quest_timeout)
        return run_snapshot_cmd(self.snapshot_cmd)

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
            try:
                snapshot = self._snapshot()
            except SnapshotError as exc:
                label = "quest board unavailable" if self.quest_url \
                    else "snapshot unavailable"
                self._send(502, f"{label}: {exc}")
                return
            headers = {}
            revision = snapshot.get("revision")
            if isinstance(revision, int) and not isinstance(revision, bool):
                headers["ETag"] = f'"{revision}"'
            if self.quest_url:
                headers["Cache-Control"] = "no-store"
            if path == "/snapshot.json":
                self._send(200, json.dumps(snapshot), "application/json", headers)
            else:
                self._send(200, render_page(snapshot),
                           "text/html; charset=utf-8", headers)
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


class BoardServer(ThreadingHTTPServer):
    # socketserver's default listen backlog (5) resets burst clients
    # before the accept loop drains the queue.
    request_queue_size = 128

    def server_bind(self):
        # Skip http.server.HTTPServer.server_bind's socket.getfqdn()
        # call: a reverse-DNS lookup that can stall startup for tens
        # of seconds on hosts with slow resolvers (observed on the
        # macOS CI runner, where no listening line appeared within
        # 30s). server_name is informational only; the bound host
        # address is the honest value.
        socketserver.TCPServer.server_bind(self)
        host, port = self.server_address[:2]
        self.server_name = host
        self.server_port = port


def make_server(snapshot_cmd="", action_cmd="", host="127.0.0.1", port=8765, *,
                quest_url="", leader="", quest_token=None, quest_timeout=5):
    if quest_url and snapshot_cmd:
        raise ValueError("pass only one of snapshot_cmd and quest_url")
    if quest_url and not leader:
        raise ValueError("leader is required when quest_url is given")
    if leader and not quest_url:
        raise ValueError("leader requires quest_url")
    if not quest_url and not snapshot_cmd:
        raise ValueError("one of snapshot_cmd and quest_url is required")
    if quest_timeout is None or quest_timeout <= 0:
        raise ValueError("quest_timeout must be positive")

    class Handler(BoardHandler):
        pass

    Handler.snapshot_cmd = snapshot_cmd or ""
    Handler.quest_url = quest_url or ""
    Handler.leader = leader or ""
    Handler.quest_token = quest_token
    Handler.quest_timeout = quest_timeout
    Handler.action_cmd = action_cmd or ""
    return BoardServer((host, port), Handler)

"""HTTP server: serves the board page, its assets, and action proxying.

The server renders whatever its snapshot command prints. Actions are
proxied to an action command: POST /actions/<name> with a JSON body
runs `<action-cmd> <name>` with that JSON on stdin and returns the
command's JSON stdout. Commands are split with shlex and run without
a shell. The server binds loopback by default.
"""
import json
import re
import shlex
import subprocess
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from importlib.resources import files

from . import __version__
from .render import render_page
from .snapshot import SNAPSHOT_SCHEMA, SnapshotError, run_snapshot_cmd

ACTION_NAME_RE = re.compile(r"^[a-z][a-z0-9-]*$")
ASSETS = {"board.css": "text/css; charset=utf-8", "board.js": "text/javascript; charset=utf-8"}


class BoardHandler(BaseHTTPRequestHandler):
    server_version = f"quest-board/{__version__}"
    snapshot_cmd = ""
    action_cmd = ""
    quiet = True

    def log_message(self, fmt, *args):
        if not self.quiet:
            super().log_message(fmt, *args)

    def _send(self, status, body, content_type="text/plain; charset=utf-8"):
        if isinstance(body, str):
            body = body.encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _snapshot(self):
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
                self._send(502, f"snapshot unavailable: {exc}")
                return
            if path == "/snapshot.json":
                self._send(200, json.dumps(snapshot), "application/json")
            else:
                self._send(200, render_page(snapshot), "text/html; charset=utf-8")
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


def make_server(snapshot_cmd, action_cmd="", host="127.0.0.1", port=8765):
    class Handler(BoardHandler):
        pass

    Handler.snapshot_cmd = snapshot_cmd
    Handler.action_cmd = action_cmd or ""
    return ThreadingHTTPServer((host, port), Handler)

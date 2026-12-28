#!/usr/bin/env bash
# Tack clean-install smoke for the public npm package.
#
# Packs the artifact exactly as npm would publish it, installs that
# tarball into an empty home/cache with no credentials and no owner
# configuration, and proves the preserved core works with no private
# module present:
#   - tarball inventory: renderer + shim only, no tests, no service
#     package, no caches, no generated version file, no dependencies,
#     no install hooks, no network fetch in the shim;
#   - quest-board --help exits 0 and --version matches package.json;
#   - a synthetic quest-board-snapshot/1 validates and renders over
#     loopback with no owner state;
#   - the default listener binds loopback only.
# Runs on Linux and macOS: bash, node, npm, python3 (>=3.10) only.
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_ROOT" || exit 2

fails=0
ok() { echo "ok    $*"; }
fail() { echo "FAIL  $*"; fails=$((fails + 1)); }

WORK="$(mktemp -d "${TMPDIR:-/tmp}/tack-install.XXXXXX")" || exit 2
SERVE_PID=""
# Stop the background server with a bounded wait. The shim forwards
# SIGTERM to its Python child and exits when the child does; if that
# ever stalls (a wedged child, a signal race on a loaded CI runner), a
# bare `kill; wait` would hang here until the job timeout cancels the
# whole run with no diagnostics. Escalate TERM (shim + children) ->
# KILL after a grace period so shutdown always terminates.
stop_serve() {
  local pid="$1" tries kids
  [ -n "$pid" ] || return 0
  if ! kill -0 "$pid" 2>/dev/null; then
    wait "$pid" 2>/dev/null || true
    return 0
  fi
  kids="$(pgrep -P "$pid" 2>/dev/null || true)"
  # shellcheck disable=SC2086 # kids is a space-separated pid list
  kill "$pid" $kids 2>/dev/null || true
  tries=0
  while kill -0 "$pid" 2>/dev/null && [ "$tries" -lt 50 ]; do
    sleep 0.1
    tries=$((tries + 1))
  done
  if kill -0 "$pid" 2>/dev/null; then
    kids="$(pgrep -P "$pid" 2>/dev/null || true)"
    # shellcheck disable=SC2086 # pid list, see above
    kill -KILL "$pid" $kids 2>/dev/null || true
  fi
  wait "$pid" 2>/dev/null || true
}
cleanup() {
  if [ -n "$SERVE_PID" ]; then
    stop_serve "$SERVE_PID"
    SERVE_PID=""
  fi
  rm -rf "$WORK"
}
trap cleanup EXIT

for tool in node npm python3; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "tack-install: required tool not found: $tool" >&2
    exit 2
  fi
done

# Fresh-user environment: empty HOME, empty npmrc, empty cache, and
# no ambient tokens can leak into the install or the run.
mkdir -p "$WORK/home" "$WORK/cache"
: > "$WORK/home/.npmrc"
unset QUEST_SERVICE_TOKEN QUEST_SERVICE_TOKEN_FILE QUEST_BOARD_PYTHON || true
export HOME="$WORK/home"
export npm_config_userconfig="$WORK/home/.npmrc"
export npm_config_cache="$WORK/cache"
export npm_config_audit=false
export npm_config_fund=false

echo "== npm pack =="
if npm pack --json --pack-destination "$WORK" > "$WORK/pack.json" 2> "$WORK/pack.err"; then
  ok "npm pack succeeded"
else
  fail "npm pack failed"
  cat "$WORK/pack.err" >&2
  echo "tack-install: $fails failure(s)" >&2
  exit 1
fi
TARBALL_NAME="$(python3 -I -c '
import json, sys
with open(sys.argv[1], encoding="utf-8") as fh:
    data = json.load(fh)
print(data[0]["filename"])
' "$WORK/pack.json")"
TARBALL="$WORK/$TARBALL_NAME"
if [ -f "$TARBALL" ]; then
  ok "tarball written: $TARBALL_NAME"
else
  fail "tarball missing: $TARBALL"
fi

echo "== tarball inventory =="
if python3 -I - "$WORK/pack.json" <<'PY'
import json, sys
with open(sys.argv[1], encoding="utf-8") as fh:
    files = [entry["path"] for entry in json.load(fh)[0]["files"]]
required = {
    "package.json",
    "LICENSE",
    "README.md",
    "bin/quest-board.js",
    "src/quest_board/cli.py",
    "src/quest_board/server.py",
    "src/quest_board/snapshot.py",
    "src/quest_board/render.py",
    "src/quest_board/assets/board.css",
    "src/quest_board/assets/board.js",
}
missing = sorted(required.difference(files))
problems = []
if missing:
    problems.append("missing required files: " + ", ".join(missing))
for path in files:
    low = path.lower()
    if low.startswith("tests/"):
        problems.append("test tree shipped: " + path)
    if "quest_service" in low:
        problems.append("service package shipped (excluded from npm): " + path)
    if "__pycache__" in low or low.endswith(".pyc"):
        problems.append("python cache shipped: " + path)
    if low.endswith("/_version.py"):
        problems.append("generated version file shipped: " + path)
    if low.startswith(".git/") or low == ".npmrc":
        problems.append("vcs/config shipped: " + path)
for problem in problems:
    print("FAIL " + problem)
print("packed files: " + ", ".join(sorted(files)))
sys.exit(1 if problems else 0)
PY
then
  ok "tarball contains only the renderer, shim and package metadata"
else
  fail "tarball inventory"
fi

echo "== package metadata: no deps, no install hooks =="
cat > "$WORK/check-meta.py" <<'PY'
import json
with open("package.json", encoding="utf-8") as fh:
    data = json.load(fh)
problems = []
if data.get("name") != "@not-so-fat/quest-board":
    problems.append("name is %r" % (data.get("name"),))
if data.get("license") != "MIT":
    problems.append("license is %r" % (data.get("license"),))
if data.get("dependencies"):
    problems.append("dependencies present: %s" % sorted(data["dependencies"]))
hooks = [k for k in (data.get("scripts") or {})
         if k in ("preinstall", "install", "postinstall", "prepare", "prepack")]
if hooks:
    problems.append("install/pack hooks present: " + ", ".join(sorted(hooks)))
if not (data.get("bin") or {}).get("quest-board"):
    problems.append("bin.quest-board missing")
if not data.get("version"):
    problems.append("version missing")
for problem in problems:
    print("FAIL " + problem)
print(data.get("version") or "")
raise SystemExit(1 if problems else 0)
PY
EXPECTED_VERSION=""
if EXPECTED_VERSION="$(python3 -I "$WORK/check-meta.py" 2> "$WORK/meta.err")"; then
  :
else
  EXPECTED_VERSION=""
  fail "package metadata check"
  cat "$WORK/meta.err" >&2
fi
if [ -n "$EXPECTED_VERSION" ]; then
  ok "package.json: @not-so-fat/quest-board@$EXPECTED_VERSION, MIT, no dependencies, no install hooks"
fi

echo "== shim makes no network or shell fetch =="
if grep -n -E 'fetch\(|https?://|curl|wget|shell:[[:space:]]*true|child_process.*exec' \
      bin/quest-board.js > "$WORK/shim-scan.out" 2>&1; then
  fail "shim contains a network/shell fetch pattern:"
  cat "$WORK/shim-scan.out" >&2
else
  ok "bin/quest-board.js has no fetch, URL, curl/wget, shell or exec call"
fi

echo "== install packed artifact (offline, ignore-scripts) =="
# A pip-free venv python proves the bundled renderer needs nothing
# beyond the standard library of a stock Python >= 3.10.
if python3 -m venv --without-pip "$WORK/venv" 2> "$WORK/venv.err"; then
  ok "clean venv python created"
else
  fail "clean venv python creation"
  cat "$WORK/venv.err" >&2
fi
if npm install --prefix "$WORK/install" --ignore-scripts --offline \
      "$TARBALL" > "$WORK/install.out" 2> "$WORK/install.err"; then
  ok "npm install of packed tarball succeeded with empty HOME/cache"
else
  fail "npm install of packed tarball failed"
  cat "$WORK/install.out" "$WORK/install.err" >&2
fi
BIN="$WORK/install/node_modules/.bin/quest-board"
if [ -x "$BIN" ]; then
  ok "node_modules/.bin/quest-board is executable"
else
  fail "node_modules/.bin/quest-board missing or not executable"
fi
export QUEST_BOARD_PYTHON="$WORK/venv/bin/python"

echo "== --help and --version =="
if HELP_OUT="$("$BIN" --help 2>&1)" && printf '%s' "$HELP_OUT" | grep -q 'serve'; then
  ok "quest-board --help exits 0"
else
  fail "quest-board --help"
  printf '%s\n' "$HELP_OUT" >&2
fi
GOT_VERSION="$("$BIN" --version 2>/dev/null || true)"
if [ -n "$EXPECTED_VERSION" ] && [ "$GOT_VERSION" = "$EXPECTED_VERSION" ]; then
  ok "quest-board --version prints $EXPECTED_VERSION (package.json version)"
else
  fail "quest-board --version '$GOT_VERSION' != package version '$EXPECTED_VERSION'"
fi

echo "== synthetic snapshot: validate and render with no owner state =="
cat > "$WORK/synthetic-snapshot.json" <<'JSON'
{
  "schema": "quest-board-snapshot/1",
  "generated_at": "2026-01-15T12:00:00Z",
  "title": "Synthetic Quest Board",
  "goals": [
    {
      "id": "G1",
      "title": "Ship the synthetic demo",
      "state": "active",
      "priority": 1,
      "objectives": [
        {"id": "G1/O1", "title": "Calibrate the synthetic arm"}
      ],
      "quests": [
        {
          "id": "G1/Q1",
          "title": "Assemble the synthetic chassis",
          "status": "active",
          "group": "left-to-do",
          "waiting_on": "none",
          "next": "Fit the remaining bracket",
          "updated": "2026-01-14",
          "evidence": []
        }
      ],
      "done": []
    }
  ]
}
JSON
if [ -x "$BIN" ] && "$BIN" validate "$WORK/synthetic-snapshot.json" > "$WORK/validate.out" 2>&1 \
    && grep -q '^ok$' "$WORK/validate.out"; then
  ok "quest-board validate accepts the synthetic snapshot"
else
  fail "quest-board validate synthetic snapshot"
  cat "$WORK/validate.out" >&2 2>/dev/null || true
fi

# Serve with NO --host flag: the printed listen address is the actual
# bound address, which must be loopback. Then prove the synthetic
# goal renders through the npm-installed shim.
#
# --port 0 lets the server bind an ephemeral port itself (no
# probe-a-free-port-then-bind race) and report the actual port in its
# listening line, which the probe parses. The probe talks to loopback
# through an opener with an empty ProxyHandler: urllib's default
# opener honours http_proxy/https_proxy env vars (and, on macOS,
# system-configuration proxies) with no bypass for 127.0.0.1 unless
# no_proxy says so, which can divert the loopback request to a proxy
# that refuses or never reaches the server -- the server is up and
# listening, yet the probe reports it did not answer.
if [ -x "$BIN" ]; then
  "$BIN" serve --snapshot-cmd "cat $WORK/synthetic-snapshot.json" \
    --port 0 > "$WORK/serve.out" 2> "$WORK/serve.err" &
  SERVE_PID=$!
fi
if "$WORK/venv/bin/python" -I - "$WORK/serve.err" <<'PY'
import re, sys, time, urllib.request
errfile = sys.argv[1]

def read_err():
    try:
        with open(errfile, encoding="utf-8") as fh:
            return fh.read()
    except OSError:
        return ""

# Phase 1: wait for the server's own listening line. It is printed
# after bind+listen with the actual bound address, so its host is the
# default-bind proof and its port is where to connect. A traceback in
# stderr means the server died; stop polling and report it.
host = port = None
listen_re = re.compile(r"listening on http://(\S+):(\d+)")
deadline = time.time() + 30
while time.time() < deadline:
    match = listen_re.search(read_err())
    if match:
        host, port = match.group(1), match.group(2)
        break
    if "Traceback" in read_err():
        break
    time.sleep(0.1)
assert host is not None, "server never reported a listening address; stderr: %r" % read_err()
assert host == "127.0.0.1", "default bind is not loopback: %r" % read_err()
assert "0.0.0.0" not in read_err(), "default bind exposes all interfaces"

# Phase 2: fetch the page directly over loopback (never via a proxy),
# recording the last error so a failure names what actually happened.
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
body = None
last_error = None
deadline = time.time() + 30
while time.time() < deadline:
    try:
        with opener.open("http://127.0.0.1:%s/" % port, timeout=2) as resp:
            body = resp.read().decode("utf-8")
        break
    except Exception as exc:  # server may still be starting
        last_error = exc
        time.sleep(0.2)
assert body is not None, (
    "server did not answer on loopback: %r; stderr: %r" % (last_error, read_err()))
assert "Assemble the synthetic chassis" in body, "synthetic quest missing from page"
print("synthetic render + loopback-only default bind ok")
PY
then
  ok "serve (default host) renders the synthetic snapshot and binds loopback only"
else
  fail "serve synthetic render / default loopback bind"
  cat "$WORK/serve.err" >&2 2>/dev/null || true
fi
if [ -n "$SERVE_PID" ]; then
  stop_serve "$SERVE_PID"
  SERVE_PID=""
fi

if [ "$fails" -ne 0 ]; then
  echo "tack-install: $fails failure(s)" >&2
  exit 1
fi
echo "tack-install: all checks passed"

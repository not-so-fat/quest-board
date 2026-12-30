#!/usr/bin/env bash
# Repo test suite: unit tests on fixture snapshots, the owner-free
# scan, the CI reuse-guard fixtures, and a clean-environment install
# smoke (tagged-clone install when the tree is clean).
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_ROOT" || exit 2

fails=0
ok() { echo "ok    $*"; }
fail() { echo "FAIL  $*"; fails=$((fails + 1)); }

echo "== unit tests =="
if PYTHONPATH="$REPO_ROOT/src" python3 -I -m unittest discover -s tests -v; then
  ok "unit tests"
else
  fail "unit tests"
fi

echo "== live board tests (node) =="
if command -v node >/dev/null 2>&1; then
  if node --test tests/live-board.test.mjs; then
    ok "live board node tests"
  else
    fail "live board node tests"
  fi
else
  fail "live board node tests (node not found)"
fi

echo "== owner-free scan =="
if bash tests/owner-free.sh; then
  ok "owner-free scan"
else
  fail "owner-free scan"
fi

echo "== security-review history scan =="
if bash tests/security-review-scan.sh; then
  ok "security-review scan: recorded scope matches full history"
else
  fail "security-review history scan"
fi

echo "== release workflow pack step (NOT-1670) =="
if bash tests/release-workflow-pack.sh; then
  ok "release workflow creates dist-runtime before npm pack and packs+digests the runtime tarball"
else
  fail "release workflow pack step"
fi

echo "== CI reuse guard fixtures =="
WORK="$(mktemp -d "${TMPDIR:-/tmp}/run-tests.XXXXXX")" || exit 2
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$WORK/bin" "$WORK/stub"
cat > "$WORK/bin/gh" <<'EOF'
#!/usr/bin/env bash
case "$*" in
  *"/pulls"*) cat "$GH_STUB_DIR/pulls.json" ;;
  *"check-runs"*) cat "$GH_STUB_DIR/checks.json" ;;
  *"/commits/$MERGE_SHA"*) printf '{"commit":{"tree":{"sha":"%s"}},"files":[{"filename":"%s"}]}\n' "$MERGE_TREE" "$MERGE_FILE" ;;
  *"/commits/$HEAD_SHA"*) printf '{"commit":{"tree":{"sha":"%s"}},"files":[]}\n' "$HEAD_TREE" ;;
  *) echo '{}' ;;
esac
EOF
chmod +x "$WORK/bin/gh"
export GH_STUB_DIR="$WORK/stub"
export MERGE_SHA=aaaa1111 HEAD_SHA=bbbb2222
printf '[{"head":{"sha":"bbbb2222"}}]\n' > "$WORK/stub/pulls.json"
printf '{"check_runs":[{"name":"test","status":"completed","conclusion":"success"}]}\n' > "$WORK/stub/checks.json"
reuse_out() {
  PATH="$WORK/bin:$PATH" EVENT_NAME="$1" COMMIT_SHA="$MERGE_SHA" \
    GH_REPO="example/quest-board" CHECK_NAME=test \
    bash .github/scripts/reuse-check.sh
}
export MERGE_TREE=tree123 HEAD_TREE=tree123
out="$(reuse_out push)"
if [ "$out" = "reuse=true" ]; then
  ok "reuse guard: green PR result on identical tree reuses"
else
  fail "reuse guard green case: got $out"
fi
out="$(MERGE_FILE=docs/SECURITY-REVIEW.md reuse_out push)"
if [ "$out" = "reuse=false" ]; then
  ok "reuse guard: a changed history review requires testing the merged commits"
else
  fail "reuse guard history review case: got $out"
fi
export HEAD_TREE=tree999
out="$(reuse_out push)"
if [ "$out" = "reuse=false" ]; then
  ok "reuse guard: tree drift reruns tests"
else
  fail "reuse guard drift case: got $out"
fi
out="$(reuse_out pull_request)"
if [ "$out" = "reuse=false" ]; then
  ok "reuse guard: pull_request events never reuse"
else
  fail "reuse guard PR case: got $out"
fi

echo "== clean-environment install smoke =="
SMOKE_SRC="$REPO_ROOT"
EXPECTED_VERSION=""
if git -C "$REPO_ROOT" status --porcelain 2>/dev/null | grep -q .; then
  echo "note: working tree dirty; installing from working copy (no tag)"
else
  if git clone --quiet "$REPO_ROOT" "$WORK/tagged" 2>/dev/null \
      && git -C "$WORK/tagged" tag -l | xargs -r -I{} git -C "$WORK/tagged" tag -d {} >/dev/null 2>&1 \
      && git -C "$WORK/tagged" tag v9.9.9 \
      && SMOKE_SRC="$WORK/tagged" \
      && [ -n "$SMOKE_SRC" ]; then
    EXPECTED_VERSION="9.9.9"
    echo "note: installing from tagged clone (v9.9.9)"
  fi
fi
if python3 -m venv "$WORK/venv" && "$WORK/venv/bin/pip" install --quiet "$SMOKE_SRC"; then
  GOT_VERSION="$("$WORK/venv/bin/quest-board" --version)"
  echo "quest-board --version -> $GOT_VERSION"
  if META_VERSION="$("$WORK/venv/bin/python" -c 'from importlib.metadata import version; print(version("quest-board"))')" \
      && [ -n "$GOT_VERSION" ] && [ "$GOT_VERSION" = "$META_VERSION" ] \
      && { [ -z "$EXPECTED_VERSION" ] || [ "$GOT_VERSION" = "$EXPECTED_VERSION" ]; }; then
    ok "installed quest-board --version matches package metadata${EXPECTED_VERSION:+ and tag v$EXPECTED_VERSION}"
  else
    fail "installed --version '$GOT_VERSION' != metadata '$META_VERSION' (tag: ${EXPECTED_VERSION:-none})"
  fi
  PORT="$("$WORK/venv/bin/python" -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')"
  "$WORK/venv/bin/quest-board" serve \
    --snapshot-cmd "bash $REPO_ROOT/tests/fixtures/snapshot-cmd.sh" \
    --action-cmd "bash $REPO_ROOT/tests/fixtures/action-cmd.sh" \
    --host 127.0.0.1 --port "$PORT" > "$WORK/serve.out" 2> "$WORK/serve.err" &
  SERVE_PID=$!
  if "$WORK/venv/bin/python" - "$PORT" <<'PY'
import json, sys, time, urllib.request
port = sys.argv[1]
deadline = time.time() + 15
body = None
while time.time() < deadline:
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/", timeout=2) as r:
            body = r.read().decode("utf-8")
        break
    except Exception:
        time.sleep(0.2)
assert body and "Assemble the fixture chassis" in body, "fixture page did not answer"
req = urllib.request.Request(
    f"http://127.0.0.1:{port}/actions/hold",
    data=json.dumps({"goal_id": "G1", "quest_id": "G1/Q1"}).encode(),
    headers={"Content-Type": "application/json"},
    method="POST",
)
with urllib.request.urlopen(req, timeout=5) as r:
    payload = json.loads(r.read().decode("utf-8"))
assert payload.get("ok") is True and payload.get("stub") is True, payload
print("serve smoke ok")
PY
  then
    ok "installed quest-board serve answers fixture page and action stub"
  else
    fail "installed serve smoke"
    cat "$WORK/serve.err" || true
  fi
  kill "$SERVE_PID" 2>/dev/null || true
  wait "$SERVE_PID" 2>/dev/null || true
  FAKE_PORT="$("$WORK/venv/bin/python" -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')"
  "$WORK/venv/bin/quest-service" fake --host 127.0.0.1 --port "$FAKE_PORT" \
    > "$WORK/fake.out" 2> "$WORK/fake.err" &
  FAKE_PID=$!
  if "$WORK/venv/bin/python" - "$FAKE_PORT" <<'PY'
import json, sys, time, urllib.request
port = sys.argv[1]
deadline = time.time() + 15
body = None
headers = {"Authorization": "Bearer qs-fixture-mara-read"}
while time.time() < deadline:
    try:
        r = urllib.request.Request(f"http://127.0.0.1:{port}/v1/leaders/mara/board", headers=headers)
        with urllib.request.urlopen(r, timeout=2) as resp:
            body = json.loads(resp.read().decode())
        break
    except Exception:
        time.sleep(0.2)
assert body and body.get("schema") == "quest-board-snapshot/1", body
print("quest-service fake smoke ok")
PY
  then
    ok "installed quest-service fake answers board from packaged fixtures"
  else
    fail "installed quest-service fake smoke"
    cat "$WORK/fake.err" || true
  fi
  LIVE_PORT="$("$WORK/venv/bin/python" -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')"
  "$WORK/venv/bin/quest-board" serve \
    --quest-url "http://127.0.0.1:$FAKE_PORT" --leader mara \
    --quest-token qs-fixture-mara-read \
    --host 127.0.0.1 --port "$LIVE_PORT" > "$WORK/live.out" 2> "$WORK/live.err" &
  LIVE_PID=$!
  if "$WORK/venv/bin/python" - "$LIVE_PORT" "$FAKE_PORT" <<'PY'
import json, sys, time, urllib.request
live_port, fake_port = sys.argv[1], sys.argv[2]
deadline = time.time() + 15
body = None
while time.time() < deadline:
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{live_port}/", timeout=2) as r:
            body = r.read().decode("utf-8")
        break
    except Exception:
        time.sleep(0.2)
assert body and "Assemble the fixture chassis" in body, "live fixture page did not answer"
req = urllib.request.Request(
    f"http://127.0.0.1:{fake_port}/v1/leaders/mara/board",
    headers={"Authorization": "Bearer qs-fixture-mara-read"})
with urllib.request.urlopen(req, timeout=5) as r:
    upstream = json.loads(r.read().decode())
with urllib.request.urlopen(f"http://127.0.0.1:{live_port}/snapshot.json", timeout=5) as r:
    page = json.loads(r.read().decode())
assert page.get("revision") == upstream.get("revision"), (page.get("revision"), upstream.get("revision"))
print("live serve smoke ok")
PY
  then
    ok "installed quest-board serve --quest-url answers live fixture board"
  else
    fail "installed live serve smoke"
    cat "$WORK/live.err" || true
  fi
  kill "$LIVE_PID" 2>/dev/null || true
  wait "$LIVE_PID" 2>/dev/null || true
  kill "$FAKE_PID" 2>/dev/null || true
  wait "$FAKE_PID" 2>/dev/null || true
else
  fail "clean-environment install"
fi

echo "== tack-install workflow split (NOT-1775) =="
if bash tests/tack-install-workflows.sh; then
  ok "tack-install workflows: Ubuntu leg stays in ci.yml, macOS leg on the self-hosted Mac, no hosted macOS"
else
  fail "tack-install workflows"
fi

echo "== tack-install smoke (npm) =="
if bash tests/tack-install.sh; then
  ok "tack-install: clean npm install renders synthetic snapshot on loopback"
else
  fail "tack-install smoke"
fi

if [ "$fails" -ne 0 ]; then
  echo "run.sh: $fails failure(s)" >&2
  exit 1
fi
echo "run.sh: all checks passed"

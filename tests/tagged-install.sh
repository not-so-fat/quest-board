#!/usr/bin/env bash
# Tagged-install gate for the complete quest service release
# (NOT-1670): one clean install provides quest, quest-service and
# quest-board at the same tag and fires a scheduled routine.
#
# Documented anonymous install command (public npm version):
#
#   npm install -g @not-so-fat/quest-service@<tag-version>
#
# This script proves the same artifact end to end:
#   - from a clean Node 22 environment (empty HOME/cache, no ambient
#     tokens) it packs the candidate release from runtime/ (or uses
#     CANDIDATE_TARBALL / a public `@not-so-fat/quest-service@<version>`
#     spec when PUBLIC_INSTALL=1 or TAG is given with that spec),
#     computes its SHA-256 integrity digest, verifies it when
#     CANDIDATE_SHA256 is supplied (a mismatch is rejected before
#     install), and self-tests that the verifier rejects a tampered
#     archive;
#   - runs the owner-data scan (tests/owner-free.sh) on the archive;
#   - installs the tarball offline into an empty prefix with
#     --ignore-scripts;
#   - checks all three CLI `--version` lines equal the expected
#     tag version (TAG/EXPECTED_VERSION, else the packaged version);
#   - starts the installed quest-service with NO host flag and NO
#     token file, and proves it listens on loopback only and has no
#     default token (unauthenticated and fixture-token requests to
#     protected endpoints are rejected);
#   - restarts the installed service on the same store with an
#     operator token file generated only for this run (never shipped
#     in the archive) and runs the NOT-1629 scheduled-routine
#     regression through the installed service: a routine fires
#     exactly one ordinary objective on tick, and a retry fires none.
#
# Env seams: TAG (e.g. v0.1.0), EXPECTED_VERSION, CANDIDATE_TARBALL,
# CANDIDATE_SHA256, PUBLIC_INSTALL=1 (resolve the public
# @not-so-fat/quest-service@<version> spec instead of packing the
# candidate), SKIP_NODE_VERSION_CHECK=1 (development only; the gate
# itself requires Node 22).
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_ROOT" || exit 2

fails=0
ok() { echo "ok    $*"; }
fail() { echo "FAIL  $*"; fails=$((fails + 1)); }

WORK="$(mktemp -d "${TMPDIR:-/tmp}/tagged-install.XXXXXX")" || exit 2
SERVE_PID=""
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

for tool in node npm tar; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "tagged-install: required tool not found: $tool" >&2
    exit 2
  fi
done

echo "== clean Node 22 environment =="
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
echo "node $(node --version)  npm $(npm --version)"
if [ "$NODE_MAJOR" = "22" ]; then
  ok "Node major is 22"
elif [ "${SKIP_NODE_VERSION_CHECK:-0}" = "1" ]; then
  echo "note: Node major $NODE_MAJOR accepted via SKIP_NODE_VERSION_CHECK=1"
else
  fail "Node major is $NODE_MAJOR, want 22 (set SKIP_NODE_VERSION_CHECK=1 to override in development)"
fi

# Fresh-user environment: empty HOME, empty npmrc/cache, no ambient tokens.
mkdir -p "$WORK/home" "$WORK/cache"
: > "$WORK/home/.npmrc"
unset QUEST_SERVICE_TOKEN QUEST_SERVICE_TOKEN_FILE QUEST_SERVICE_URL QUEST_SERVICE_DB || true
export HOME="$WORK/home"
export npm_config_userconfig="$WORK/home/.npmrc"
export npm_config_cache="$WORK/cache"
export npm_config_audit=false
export npm_config_fund=false

EXPECTED_VERSION="${EXPECTED_VERSION:-${TAG:-}}"
EXPECTED_VERSION="${EXPECTED_VERSION#v}"

echo "== acquire candidate release archive =="
TARBALL=""
if [ -n "${CANDIDATE_TARBALL:-}" ]; then
  case "$CANDIDATE_TARBALL" in
    /*) TARBALL="$CANDIDATE_TARBALL" ;;
    *) TARBALL="$REPO_ROOT/$CANDIDATE_TARBALL" ;;
  esac
  if [ -f "$TARBALL" ]; then
    ok "candidate tarball: $TARBALL"
  else
    fail "CANDIDATE_TARBALL not found: $CANDIDATE_TARBALL"
  fi
elif [ "${PUBLIC_INSTALL:-0}" = "1" ]; then
  if [ -z "$EXPECTED_VERSION" ]; then
    fail "PUBLIC_INSTALL=1 requires TAG or EXPECTED_VERSION"
  elif (cd "$WORK" && npm pack "@not-so-fat/quest-service@$EXPECTED_VERSION" --pack-destination "$WORK" > "$WORK/public-pack.out" 2> "$WORK/public-pack.err"); then
    TARBALL="$(ls "$WORK"/not-so-fat-quest-service-*.tgz 2>/dev/null | head -n 1)"
    ok "public spec @not-so-fat/quest-service@$EXPECTED_VERSION resolved to $(basename "$TARBALL" 2>/dev/null)"
  else
    fail "npm pack of public spec @not-so-fat/quest-service@$EXPECTED_VERSION failed"
    cat "$WORK/public-pack.err" >&2 2>/dev/null || true
  fi
else
  if npm pack --prefix "$REPO_ROOT/runtime" --pack-destination "$WORK" "$REPO_ROOT/runtime" > "$WORK/pack.out" 2> "$WORK/pack.err"; then
    TARBALL="$(ls "$WORK"/not-so-fat-quest-service-*.tgz 2>/dev/null | head -n 1)"
    ok "packed candidate release from runtime/"
  else
    fail "npm pack from runtime/ failed"
    cat "$WORK/pack.out" "$WORK/pack.err" >&2 2>/dev/null || true
  fi
fi
[ -n "$TARBALL" ] && [ -f "$TARBALL" ] || fail "candidate tarball missing"

echo "== integrity digest (SHA-256) =="
sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}
verify_digest() { [ "$(sha256_of "$1")" = "$2" ]; }
DIGEST=""
if [ -n "$TARBALL" ] && [ -f "$TARBALL" ]; then
  DIGEST="$(sha256_of "$TARBALL")"
  printf '%s  %s\n' "$DIGEST" "$(basename "$TARBALL")" > "$WORK/$(basename "$TARBALL").sha256"
  echo "sha256: $DIGEST"
  ok "digest recorded: $(basename "$TARBALL").sha256"
  if [ -n "${CANDIDATE_SHA256:-}" ]; then
    if verify_digest "$TARBALL" "$CANDIDATE_SHA256"; then
      ok "candidate digest matches CANDIDATE_SHA256"
    else
      fail "digest mismatch: candidate $DIGEST != CANDIDATE_SHA256 $CANDIDATE_SHA256 (rejected before install)"
      echo "tagged-install: $fails failure(s)" >&2
      exit 1
    fi
  fi
  # Self-test: the verifier must reject a tampered archive.
  cp "$TARBALL" "$WORK/tampered.tgz"
  printf 'x' >> "$WORK/tampered.tgz"
  if verify_digest "$WORK/tampered.tgz" "$DIGEST"; then
    fail "digest verifier accepted a tampered archive (self-test)"
  else
    ok "digest verifier rejects a tampered archive (self-test)"
  fi
fi

echo "== archive inventory and owner-data scan =="
mkdir -p "$WORK/archive"
if [ -n "$TARBALL" ] && [ -f "$TARBALL" ] && tar -xzf "$TARBALL" -C "$WORK/archive" 2> "$WORK/extract.err"; then
  tar -tzf "$TARBALL" | sort > "$WORK/archive-list.txt"
  inv_bad=0
  while IFS= read -r entry; do
    case "$entry" in
      package/package.json|package/README.md|package/LICENSE|package/LICENSE.*) ;;
      package/bin/*|package/src/*|package/assets/*|package/openapi/*|package/schema/*|package/fixtures/*) ;;
      *) echo "FAIL unexpected archive entry: $entry"; inv_bad=1 ;;
    esac
  done < "$WORK/archive-list.txt"
  for want in package/bin/quest.mjs package/bin/quest-service.mjs package/bin/quest-board package/src/version.mjs package/package.json; do
    grep -qx "$want" "$WORK/archive-list.txt" || { echo "FAIL missing archive entry: $want"; inv_bad=1; }
  done
  if [ "$inv_bad" -eq 0 ]; then
    ok "archive inventory is the reviewed runtime allowlist (no tests, no scripts)"
  else
    fail "archive inventory"
  fi

  PKG_NAME="$(node -p "JSON.parse(require('fs').readFileSync('$WORK/archive/package/package.json','utf8')).name" 2>/dev/null || true)"
  PKG_VERSION="$(node -p "JSON.parse(require('fs').readFileSync('$WORK/archive/package/package.json','utf8')).version" 2>/dev/null || true)"
  PKG_PRIVATE="$(node -p "JSON.parse(require('fs').readFileSync('$WORK/archive/package/package.json','utf8')).private ?? false" 2>/dev/null || true)"
  if [ "$PKG_NAME" = "@not-so-fat/quest-service" ] && [ "$PKG_PRIVATE" != "true" ] && [ -n "$PKG_VERSION" ]; then
    ok "archive package.json: $PKG_NAME@$PKG_VERSION (public)"
  else
    fail "archive package.json: name='$PKG_NAME' version='$PKG_VERSION' private='$PKG_PRIVATE'"
  fi
  if [ -z "$EXPECTED_VERSION" ]; then
    EXPECTED_VERSION="$PKG_VERSION"
    echo "expected version from archive: $EXPECTED_VERSION"
  fi
  if [ -n "$EXPECTED_VERSION" ] && [ "$PKG_VERSION" = "$EXPECTED_VERSION" ]; then
    ok "archive version equals expected tag version $EXPECTED_VERSION"
  else
    fail "archive version '$PKG_VERSION' != expected tag version '$EXPECTED_VERSION'"
  fi

  if OWNER_FREE_SCAN_ONLY=1 OWNER_FREE_ROOT="$WORK/archive/package" bash "$REPO_ROOT/tests/owner-free.sh" > "$WORK/owner-free.out" 2>&1; then
    ok "owner-data scan passed on the extracted archive"
  else
    fail "owner-data scan on the extracted archive"
    cat "$WORK/owner-free.out" >&2
  fi
else
  fail "candidate tarball could not be extracted"
  cat "$WORK/extract.err" >&2 2>/dev/null || true
fi

echo "== clean install of the candidate release =="
echo "documented command: npm install -g @not-so-fat/quest-service@$EXPECTED_VERSION"
INSTALL_OFFLINE="--offline"
[ "${PUBLIC_INSTALL:-0}" = "1" ] && INSTALL_OFFLINE=""
if [ -n "$TARBALL" ] && [ -f "$TARBALL" ] \
    && npm install --prefix "$WORK/install" --ignore-scripts $INSTALL_OFFLINE "$TARBALL" > "$WORK/install.out" 2> "$WORK/install.err"; then
  ok "installed candidate release into an empty prefix (HOME/cache empty)"
else
  fail "install of candidate tarball failed"
  cat "$WORK/install.out" "$WORK/install.err" >&2 2>/dev/null || true
fi
BIN_DIR="$WORK/install/node_modules/.bin"
for cli in quest quest-service quest-board; do
  if [ -x "$BIN_DIR/$cli" ]; then
    ok "installed $cli is executable"
  else
    fail "installed $cli missing or not executable"
  fi
done

echo "== all three CLI versions equal the tag =="
for cli in quest quest-service quest-board; do
  GOT="$("$BIN_DIR/$cli" --version 2>/dev/null || true)"
  if [ -n "$EXPECTED_VERSION" ] && [ "$GOT" = "$EXPECTED_VERSION" ]; then
    ok "$cli --version = $GOT"
  else
    fail "$cli --version '$GOT' != tag version '$EXPECTED_VERSION'"
  fi
done

echo "== installed-service probe (node helper, generated for this run) =="
cat > "$WORK/probe.mjs" <<'EOF'
const [mode, baseUrl, token] = process.argv.slice(2);
function die(msg) { console.error(`FAIL ${msg}`); process.exit(1); }
async function req(method, path, body, tok) {
  const headers = {};
  if (tok) headers.Authorization = `Bearer ${tok}`;
  if (method !== 'GET') headers['Idempotency-Key'] = `tagged-${Date.now()}-${Math.random()}`;
  const res = await fetch(`${baseUrl}${path}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { /* keep null */ }
  return { status: res.status, body: parsed, text };
}
if (mode === 'unauthorized') {
  // Wait until the server answers at all (any status), then prove
  // protected endpoints reject missing and default/fixture tokens.
  let ready = false;
  for (let i = 0; i < 100 && !ready; i += 1) {
    try { await fetch(`${baseUrl}/v1/leaders/mara/board`); ready = true; }
    catch { await new Promise((r) => setTimeout(r, 200)); }
  }
  if (!ready) die('service never answered on loopback');
  const checks = [
    ['no token', null],
    ['fixture token', 'qs-fixture-mara-read'],
    ['unknown token', 'admin'],
  ];
  for (const [label, tok] of checks) {
    const res = await req('GET', '/v1/leaders/mara/board', undefined, tok);
    if (res.status !== 401) die(`board with ${label}: status ${res.status}, want 401: ${res.text}`);
    console.log(`ok    protected board rejects ${label} (401)`);
  }
  const tick = await req('POST', '/v1/leaders/mara/routines/tick', {}, null);
  if (tick.status !== 401) die(`routines tick without token: status ${tick.status}, want 401`);
  console.log('ok    protected routines tick rejects missing token (401)');
} else if (mode === 'routine') {
  if (!token) die('routine mode needs a token');
  const created = await req('POST', '/v1/leaders/mara/routines', {
    id: 'tagged-morning', title: 'Tagged install morning check',
    schedule: 'daily 06:00', timezone: 'America/Los_Angeles',
    instructions: 'Run the tagged-install routine check and report.',
    done_tier: 'verified', done_check: 'the tagged routine check is verified',
  }, token);
  if (created.status !== 201) die(`routine create: ${created.status} ${created.text}`);
  console.log(`ok    routine created through installed service (id ${created.body.id})`);
  // Tick 25h ahead (real clock): the window always contains exactly
  // one daily 06:00 America/Los_Angeles occurrence at/after creation,
  // so the NOT-1629 regression is deterministic without a fake clock.
  const tickNow = new Date(Date.now() + 25 * 3600 * 1000).toISOString();
  let tick = await req('POST', '/v1/leaders/mara/routines/tick', { now: tickNow }, token);
  if (tick.status !== 200) die(`tick: ${tick.status} ${tick.text}`);
  if (!Array.isArray(tick.body.fired) || tick.body.fired.length !== 1) {
    die(`tick fired ${JSON.stringify(tick.body.fired)}, want exactly 1`);
  }
  const fired = tick.body.fired[0];
  console.log(`ok    tick fired exactly one routine objective: ${fired.objective_id} (${fired.routine_firing_id})`);
  tick = await req('POST', '/v1/leaders/mara/routines/tick', { now: tickNow }, token);
  if (tick.status !== 200 || tick.body.fired.length !== 0) {
    die(`retry tick fired ${JSON.stringify(tick.body.fired)}, want 0`);
  }
  console.log('ok    retry tick fired none (exactly one firing total)');
  const list = await req('GET', '/v1/leaders/mara/objectives', undefined, token);
  if (list.status !== 200) die(`objectives list: ${list.status} ${list.text}`);
  const mine = (list.body.items ?? []).filter((o) => o.routine_id === 'tagged-morning');
  if (mine.length !== 1) die(`routine objectives: ${mine.length}, want exactly 1`);
  if (mine[0].id !== fired.objective_id || mine[0].form !== 'routine' || mine[0].wake !== true) {
    die(`fired objective shape: ${JSON.stringify(mine[0])}`);
  }
  console.log(`ok    exactly one form=routine wake objective persisted: ${mine[0].id}`);
} else {
  die(`unknown probe mode ${mode}`);
}
EOF

start_installed_serve() {
  # $1 = stderr log; remaining args passed to `quest-service serve`.
  # No --host is ever passed here: the default bind is the loopback proof.
  "$BIN_DIR/quest-service" serve --db "$WORK/serve.db" --port 0 "$@" > "$WORK/serve.out" 2> "$1" &
  SERVE_PID=$!
  local tries=0
  while [ "$tries" -lt 150 ]; do
    if grep -q 'listening on' "$1" 2>/dev/null; then return 0; fi
    kill -0 "$SERVE_PID" 2>/dev/null || return 1
    sleep 0.2
    tries=$((tries + 1))
  done
  return 1
}
listening_url() {
  grep -o 'http://[^[:space:]]*' "$1" 2>/dev/null | head -n 1
}

echo "== installed quest-service: loopback only, no default token =="
if start_installed_serve "$WORK/serve-a.err"; then
  URL_A="$(listening_url "$WORK/serve-a.err")"
  echo "listening: $URL_A"
  case "$URL_A" in
    http://127.0.0.1:*) ok "default bind is loopback only ($URL_A)" ;;
    *) fail "default bind is not loopback: '$URL_A'"; cat "$WORK/serve-a.err" >&2 ;;
  esac
  if grep -q '0\.0\.0\.0' "$WORK/serve-a.err"; then
    fail "service reported a 0.0.0.0 bind"
  fi
  if node "$WORK/probe.mjs" unauthorized "$URL_A" >> "$WORK/probe-a.out" 2>&1; then
    cat "$WORK/probe-a.out"
    ok "unauthorized protected requests rejected; no default token"
  else
    fail "unauthorized/default-token probe"
    cat "$WORK/probe-a.out" >&2
  fi
else
  fail "installed quest-service (no token file) did not start"
  cat "$WORK/serve-a.err" >&2 2>/dev/null || true
fi
if [ -n "$SERVE_PID" ]; then stop_serve "$SERVE_PID"; SERVE_PID=""; fi

echo "== installed quest-service: scheduled-routine regression (NOT-1629) =="
# Operator token file generated for this run only; it is written
# under $WORK, never into the archive, and its secret is not printed.
node -e '
const fs = require("fs"), crypto = require("crypto");
const write = "tagged-write-" + crypto.randomBytes(16).toString("hex");
const admin = "tagged-admin-" + crypto.randomBytes(16).toString("hex");
fs.writeFileSync(process.argv[1], JSON.stringify([
  { id: "tok-tagged-admin", secret: admin, leader: null, label: "tagged admin", scopes: ["admin"], session: null, run: null, revoked: false, version: 1 },
  { id: "tok-tagged-write", secret: write, leader: "mara", label: "tagged writer", scopes: ["write:mara", "read:mara"], session: "claude:tagged-install", run: null, revoked: false, version: 1 },
]));
fs.writeFileSync(process.argv[2], write, { mode: 0o600 });
' "$WORK/tokens.json" "$WORK/write.token" || fail "could not generate run-local token file"
chmod 600 "$WORK/tokens.json" 2>/dev/null || true
WRITE_TOKEN="$(cat "$WORK/write.token" 2>/dev/null || true)"

if start_installed_serve "$WORK/serve-b.err" --token-file "$WORK/tokens.json"; then
  URL_B="$(listening_url "$WORK/serve-b.err")"
  echo "listening: $URL_B"
  case "$URL_B" in
    http://127.0.0.1:*) ok "restarted service still loopback only ($URL_B)" ;;
    *) fail "restarted bind is not loopback: '$URL_B'" ;;
  esac
  if node "$WORK/probe.mjs" routine "$URL_B" "$WRITE_TOKEN" >> "$WORK/probe-b.out" 2>&1; then
    cat "$WORK/probe-b.out"
    ok "scheduled-routine regression through installed service: exactly one firing"
  else
    fail "scheduled-routine regression through installed service"
    cat "$WORK/probe-b.out" >&2
  fi
  # The installed quest CLI against the installed service.
  if CLI_OUT="$("$BIN_DIR/quest" --base-url "$URL_B" --token "$WRITE_TOKEN" routines list --leader mara 2>/dev/null)" \
      && printf '%s' "$CLI_OUT" | grep -q 'tagged-morning'; then
    ok "installed quest CLI lists the fired routine"
  else
    fail "installed quest CLI routines list"
    printf '%s\n' "$CLI_OUT" >&2
  fi
else
  fail "installed quest-service (token file) did not restart"
  cat "$WORK/serve-b.err" >&2 2>/dev/null || true
fi
if [ -n "$SERVE_PID" ]; then stop_serve "$SERVE_PID"; SERVE_PID=""; fi

if [ "$fails" -ne 0 ]; then
  echo "tagged-install: $fails failure(s)" >&2
  exit 1
fi
echo "tagged-install: all checks passed (version $EXPECTED_VERSION, sha256 $DIGEST)"

#!/usr/bin/env bash
# Release-workflow pack gate (NOT-1670 repair): the tag workflow's
# "Pack runtime release tarball" step must create its archive
# directory before `npm pack --pack-destination dist-runtime`.
# npm 10 writes the tarball directly into the destination and does
# not create its parent, so packing without `mkdir -p dist-runtime`
# fails with ENOENT on a clean checkout (where dist-runtime is absent).
#
# This test (1) statically asserts the mkdir precedes the pack inside
# that step, and (2) functionally executes the step's run block,
# extracted verbatim from .github/workflows/release.yml, in a temp
# copy of runtime/ with no pre-existing dist-runtime, asserting the
# tarball and its SHA-256 digest are produced and verify.
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
WORKFLOW="$REPO_ROOT/.github/workflows/release.yml"

fails=0
ok() { echo "ok    $*"; }
fail() { echo "FAIL  $*"; fails=$((fails + 1)); }

for tool in awk grep node npm tar; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "release-workflow-pack: required tool not found: $tool" >&2
    exit 2
  fi
done
[ -f "$WORKFLOW" ] || { echo "release-workflow-pack: missing $WORKFLOW" >&2; exit 2; }

echo "== static: dist-runtime is created before npm pack =="
mkdir_line="$(grep -n 'mkdir -p dist-runtime' "$WORKFLOW" | head -n 1 | cut -d: -f1 || true)"
pack_line="$(grep -n 'npm pack ./runtime --pack-destination dist-runtime' "$WORKFLOW" | head -n 1 | cut -d: -f1 || true)"
echo "release.yml: mkdir line=${mkdir_line:-none} pack line=${pack_line:-none}"
if [ -n "$mkdir_line" ] && [ -n "$pack_line" ] && [ "$mkdir_line" -lt "$pack_line" ]; then
  ok "release.yml creates dist-runtime (line $mkdir_line) before npm pack (line $pack_line)"
else
  fail "release.yml does not create dist-runtime before npm pack --pack-destination dist-runtime"
fi

echo "== functional: run the pack step verbatim in a clean copy =="
WORK="$(mktemp -d "${TMPDIR:-/tmp}/release-pack.XXXXXX")" || exit 2
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$WORK/home" "$WORK/bin"
cp -R "$REPO_ROOT/runtime" "$WORK/runtime"
[ ! -e "$WORK/dist-runtime" ] || fail "precondition: dist-runtime unexpectedly present in clean copy"

# Extract the step's `run: |` block (lines indented by 10 spaces) verbatim.
awk '
  index($0, "Pack runtime release tarball") { instep = 1; next }
  instep && index($0, "run: |") { inblock = 1; next }
  inblock {
    if (substr($0, 1, 10) == "          " && substr($0, 11, 1) != " ") { print substr($0, 11); next }
    if ($0 ~ /^$/) { print; next }
    exit
  }
' "$WORKFLOW" > "$WORK/step.sh"
extracted_ok=0
if [ -s "$WORK/step.sh" ] && grep -q 'npm pack' "$WORK/step.sh"; then
  ok "extracted pack step from release.yml"
  extracted_ok=1
else
  fail "could not extract the pack step run block from release.yml"
  cat "$WORK/step.sh" >&2 || true
fi

# sha256sum is present on ubuntu CI; shim it via shasum elsewhere.
if ! command -v sha256sum >/dev/null 2>&1; then
  cat > "$WORK/bin/sha256sum" <<'EOF'
#!/usr/bin/env bash
exec shasum -a 256 "$@"
EOF
  chmod +x "$WORK/bin/sha256sum"
fi

if [ "$extracted_ok" -ne 1 ]; then
  fail "pack step not run: extraction failed"
elif (cd "$WORK" && HOME="$WORK/home" PATH="$WORK/bin:$PATH" bash -e step.sh > pack.out 2> pack.err); then
  ok "pack step succeeded in a clean copy (no pre-existing dist-runtime)"
else
  fail "pack step failed in a clean copy"
  cat "$WORK/pack.out" "$WORK/pack.err" >&2 || true
fi

tgz="$(ls "$WORK"/dist-runtime/*.tgz 2>/dev/null | head -n 1 || true)"
sha_file="$(ls "$WORK"/dist-runtime/*.tgz.sha256 2>/dev/null | head -n 1 || true)"
if [ -n "$tgz" ] && [ -f "$tgz" ]; then
  ok "tarball packed: $(basename "$tgz")"
else
  fail "no tarball in dist-runtime after pack step"
fi
if [ -n "$sha_file" ] && [ -f "$sha_file" ]; then
  ok "SHA-256 digest recorded: $(cat "$sha_file")"
  if (cd "$WORK/dist-runtime" && PATH="$WORK/bin:$PATH" sha256sum -c "$(basename "$sha_file")" >/dev/null 2>&1); then
    ok "digest verifies against the packed tarball"
  else
    fail "digest file does not verify"
  fi
else
  fail "no .tgz.sha256 digest in dist-runtime after pack step"
fi

if [ "$fails" -ne 0 ]; then
  echo "release-workflow-pack: $fails failure(s)" >&2
  exit 1
fi
echo "release-workflow-pack: all checks passed"

#!/usr/bin/env bash
# Tack-install workflow split (NOT-1775): the Ubuntu leg stays in ci.yml
# under its existing check name; the macOS leg runs on the maintainers'
# self-hosted Mac in its own workflow so a queued Mac cannot block the
# required CI jobs or the tag-triggered release workflow.
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
WORKFLOWS="$REPO_ROOT/.github/workflows"
CI="$WORKFLOWS/ci.yml"
MAC="$WORKFLOWS/tack-install-macos.yml"
RELEASE="$WORKFLOWS/release.yml"

fails=0
ok() { echo "ok    $*"; }
fail() { echo "FAIL  $*"; fails=$((fails + 1)); }

assert_contains() { # file needle label
  if [ -f "$1" ] && grep -qF "$2" "$1"; then
    ok "$3"
  else
    fail "$3 (missing '$2' in ${1##*/})"
  fi
}
assert_absent() { # file needle label
  if [ -f "$1" ] && ! grep -qF "$2" "$1"; then
    ok "$3"
  else
    fail "$3 (unexpected '$2' in ${1##*/})"
  fi
}

echo "== ci.yml: Ubuntu tack-install preserved, no hosted/self-hosted Mac =="
# The Ubuntu check keeps its pre-split rendered name exactly.
assert_contains "$CI" "name: tack-install (ubuntu-24.04)" "ci.yml Ubuntu check name preserved"
assert_contains "$CI" "runs-on: ubuntu-24.04" "ci.yml Ubuntu tack-install runs on ubuntu-24.04"
assert_contains "$CI" "bash tests/tack-install.sh" "ci.yml Ubuntu tack-install still runs the smoke"
assert_absent "$CI" "macos-latest" "ci.yml has no hosted macOS leg"
assert_absent "$CI" "self-hosted" "ci.yml has no self-hosted leg"

echo "== tack-install-macos.yml: self-hosted Mac leg =="
[ -f "$MAC" ] || fail "tack-install-macos.yml exists"
assert_contains "$MAC" "runs-on: [self-hosted, macOS, ARM64]" "Mac job runs on the self-hosted ARM64 Mac"
assert_contains "$MAC" "timeout-minutes: 10" "Mac job keeps the 10-minute timeout"
assert_contains "$MAC" "if: github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository" "Mac job skips fork PRs"
assert_contains "$MAC" 'group: tack-install-macos-${{ github.event.pull_request.number || github.run_id }}' "Mac workflow concurrency is PR/run-scoped"
assert_contains "$MAC" "cancel-in-progress: true" "Mac workflow cancels stale PR work"
assert_contains "$MAC" "contents: read" "Mac workflow keeps contents read-only"
# setup-python v5 hardcodes AGENT_TOOLSDIRECTORY to the hosted-runner
# toolcache under the hosted runner account's home directory on macOS,
# which this runner's unprivileged account cannot create (the natural
# PR run failed at mkdir there with Permission denied). Nor is the runner's PATH
# python3 new enough: with no Homebrew directory on PATH it resolves to
# Apple's CLT python3 (3.9.6 on the runner Mac), below the >= 3.10 floor
# the shim and this smoke require. The workflow therefore probes
# explicit versioned/Homebrew locations, shims the first interpreter
# that is >= 3.10 onto PATH for the later steps, and only then verifies.
assert_absent "$MAC" "actions/setup-python" "Mac job does not use setup-python (hardcodes the hosted-runner home on macOS)"
assert_absent "$MAC" "python3 -c 'import sys; assert sys.version_info >= (3, 10), sys.version'" "Mac job does not assert the bare PATH python3 (Apple CLT 3.9 on the runner Mac)"
assert_contains "$MAC" "/opt/homebrew/bin/python3" "Mac job probes absolute Homebrew python locations, not only PATH"
assert_contains "$MAC" "GITHUB_PATH" "Mac job puts the selected interpreter first on PATH for later steps"
assert_contains "$MAC" "python3 --version" "Mac job shows/verifies the selected python3"
assert_contains "$MAC" 'node-version: "20"' "Mac job keeps the Node toolchain setup"
assert_contains "$MAC" "bash tests/tack-install.sh" "Mac job runs the tack-install smoke"
assert_contains "$MAC" "push:" "Mac workflow preserves push coverage"
assert_contains "$MAC" "pull_request:" "Mac workflow preserves pull_request coverage"

echo "== no hosted Mac anywhere; release does not wait for the Mac =="
if grep -rnF "macos-latest" "$WORKFLOWS" >/dev/null 2>&1; then
  fail "no workflow references macos-latest"
  grep -rnF "macos-latest" "$WORKFLOWS" >&2 || true
else
  ok "no workflow references macos-latest"
fi
assert_absent "$RELEASE" "tack-install-macos" "release.yml does not reference the Mac workflow"
assert_absent "$RELEASE" "workflow_run" "release.yml does not wait on another workflow"

if [ "$fails" -ne 0 ]; then
  echo "tack-install-workflows: $fails failure(s)" >&2
  exit 1
fi
echo "tack-install-workflows: all checks passed"

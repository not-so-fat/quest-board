#!/usr/bin/env bash
# Security-review history substantiation.
#
# docs/SECURITY-REVIEW.md records the reviewed commit (reviewed-sha),
# how many commits are reachable from it (reviewed-commit-count, as
# printed by `git rev-list --count <sha>`), and how many of those
# commits carry a local-network or tailnet hostname as an author or
# committer email domain (metadata-host-commits, categories only; no
# address values are printed). This script re-derives all three from
# the repository and re-scans the diff content of the full history
# reachable from HEAD plus every commit message reachable from the
# reviewed SHA for concrete structural patterns (tailnet-range IPv4
# addresses, room ids, concrete tailnet hostnames, personal home
# paths) and credential-shaped strings. Commit metadata is checked
# separately by domain category only, because author/committer lines
# are not file content and are not part of the npm tarball.
#
# The pattern literals below are regex fragments, not concrete
# values, so this file does not itself match them. The one allowed
# bearer-token family is the invented qs-fixture- test token family.
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_ROOT" || exit 2
DOC="docs/SECURITY-REVIEW.md"

fails=0
ok() { echo "ok    $*"; }
fail() { echo "FAIL  $*"; fails=$((fails + 1)); }

WORK="$(mktemp -d "${TMPDIR:-/tmp}/security-review-scan.XXXXXX")" || exit 2
trap 'rm -rf "$WORK"' EXIT

TAILNET_RE='(^|[^0-9])100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.[0-9]{1,3}\.[0-9]{1,3}([^0-9]|$)'
HUDDO_RE='sp_([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|[0-9a-fA-F]{32,})'
TSNET_RE='[A-Za-z0-9][A-Za-z0-9-]*\.ts\.net'
HOME_RE='/(Users|home)/[A-Za-z]'
CRED_RE='AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]+|BEGIN [A-Z ]*PRIVATE KEY|sk-[A-Za-z0-9]{20,}|xox[bpas]-[A-Za-z0-9-]+'
STRUCT_RE="$TAILNET_RE|$HUDDO_RE|$TSNET_RE|$HOME_RE"

doc_field() {
  # $1 = field name, $2 = file; prints first value or nothing.
  grep -E "^$1: " "$2" 2>/dev/null | head -n 1 | sed -E "s/^$1: //" || true
}

# Returns nonzero (with FAIL lines) when the doc's recorded scope
# does not match the repository history it names.
check_doc() {
  local file="$1" sha count meta actual meta_actual
  sha="$(doc_field reviewed-sha "$file")"
  count="$(doc_field reviewed-commit-count "$file")"
  meta="$(doc_field metadata-host-commits "$file")"
  if ! printf '%s' "$sha" | grep -q -E '^[0-9a-f]{40}$'; then
    fail "reviewed-sha missing or malformed in $file"
    return 1
  fi
  if ! printf '%s' "$count" | grep -q -E '^[0-9]+$'; then
    fail "reviewed-commit-count missing or malformed in $file"
    return 1
  fi
  if ! printf '%s' "$meta" | grep -q -E '^[0-9]+$'; then
    fail "metadata-host-commits missing or malformed in $file"
    return 1
  fi
  if ! git cat-file -e "$sha^{commit}" 2>/dev/null; then
    fail "reviewed-sha does not name a commit in this repository"
    return 1
  fi
  if ! git merge-base --is-ancestor "$sha" HEAD 2>/dev/null; then
    fail "reviewed-sha is not an ancestor of HEAD"
    return 1
  fi
  actual="$(git rev-list --count "$sha")"
  if [ "$actual" != "$count" ]; then
    fail "reviewed-commit-count is $count but git rev-list --count $sha is $actual"
    return 1
  fi
  meta_actual="$(git log --format='%H %ae %ce' "$sha" | awk '
    { host = 0
      for (i = 2; i <= 3; i++) {
        d = $i; sub(/^[^@]*@/, "", d)
        if (d ~ /\.ts\.net$/ || d ~ /\.local$/) host = 1
      }
      if (host) n++
    }
    END { print n + 0 }')"
  if [ "$meta_actual" != "$meta" ]; then
    fail "metadata-host-commits is $meta but $meta_actual commits at the reviewed SHA carry a local/tailnet mail domain"
    return 1
  fi
  return 0
}

SHA="$(doc_field reviewed-sha "$DOC")"
if check_doc "$DOC"; then
  ok "review record matches history at reviewed SHA (count and metadata categories)"
else
  fail "review record does not match history"
fi

# Self-test: a corrupted count in a copy of the record must be caught.
cp "$DOC" "$WORK/corrupt.md"
sed -i -E 's/^reviewed-commit-count: .*/reviewed-commit-count: 999999/' "$WORK/corrupt.md" 2>/dev/null || true
if (check_doc "$WORK/corrupt.md") >/dev/null 2>&1; then
  fail "self-test: corrupted reviewed-commit-count was not caught"
else
  ok "self-test: corrupted reviewed-commit-count is caught"
fi

# Diff-content scan over the full history reachable from HEAD
# (covers the reviewed SHA and any later docs/test-only commits).
git log -p HEAD --no-color |
  grep -E '^(\+|-)' | grep -v -E '^(\+\+\+|---)' > "$WORK/diffcontent.txt" || true
if grep -q -E "$STRUCT_RE" "$WORK/diffcontent.txt"; then
  fail "structural owner-data pattern found in history diff content"
else
  ok "history diff content: no concrete tailnet address, room id, tailnet hostname, or personal home path"
fi
if grep -q -E "$CRED_RE" "$WORK/diffcontent.txt"; then
  fail "credential-shaped string found in history diff content"
else
  ok "history diff content: no credential-shaped strings"
fi
bearer_extra="$(grep -E 'Bearer [A-Za-z0-9._-]{16,}' "$WORK/diffcontent.txt" | grep -v -F 'qs-fixture-' | wc -l | tr -d ' ')"
if [ "$bearer_extra" != "0" ]; then
  fail "history diff content: $bearer_extra non-fixture bearer-token line(s)"
else
  ok "history diff content: bearer-token lines are only the invented fixture family"
fi

# Commit messages reachable from the reviewed SHA: same patterns.
if [ -n "$SHA" ] && git cat-file -e "$SHA^{commit}" 2>/dev/null; then
  git log --format='%s%n%b' "$SHA" > "$WORK/messages.txt" || true
  if grep -q -E "$STRUCT_RE|$CRED_RE" "$WORK/messages.txt"; then
    fail "structural or credential-shaped pattern found in commit messages"
  else
    ok "commit messages at reviewed SHA: no structural or credential-shaped patterns"
  fi
else
  fail "cannot scan commit messages: reviewed-sha unavailable"
fi

if [ "$fails" -ne 0 ]; then
  echo "security-review-scan: $fails failure(s)" >&2
  exit 1
fi
echo "security-review-scan: all checks passed"

#!/usr/bin/env bash
# Security-review history substantiation.
#
# docs/SECURITY-REVIEW.md records the reviewed commit (reviewed-sha),
# how many commits are reachable from it (reviewed-commit-count, as
# printed by `git rev-list --count <sha>`), and how many of those
# commits carry a local-network or tailnet hostname as an author or
# committer email domain (metadata-host-commits, categories only; no
# address values are printed). This script re-derives all three from
# the repository at the reviewed SHA and also extends every other
# check through HEAD: it re-scans the diff content of the full
# history reachable from HEAD, every commit message reachable from
# HEAD, and the author/committer mail-domain categories of every
# commit reachable from HEAD (whose host-mail count must still match
# the recorded metadata-host-commits; commits added after the
# reviewed SHA must be re-reviewed and the scope re-recorded if that
# count changes). Patterns are concrete structural patterns
# (tailnet-range IPv4 addresses, room ids, concrete tailnet
# hostnames, personal home paths) and credential-shaped strings.
# Commit metadata is checked separately by domain category only,
# because author/committer lines are not file content and are not
# part of the npm tarball.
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

metadata_host_count() {
  # $1 = ref, $2 = repo dir (default "."); prints the number of
  # commits reachable from $1 whose author or committer email
  # domain is a local-network or tailnet hostname (category only).
  local ref="$1" dir="${2:-.}"
  git -C "$dir" log --format='%H %ae %ce' "$ref" 2>/dev/null | awk '
    { host = 0
      for (i = 2; i <= 3; i++) {
        d = $i; sub(/^[^@]*@/, "", d)
        if (d ~ /\.ts\.net$/ || d ~ /\.local$/) host = 1
      }
      if (host) n++
    }
    END { print n + 0 }'
}

messages_dirty() {
  # $1 = ref, $2 = repo dir (default "."); succeeds when any commit
  # message reachable from $1 carries a structural or
  # credential-shaped pattern. Messages go through a temp file
  # (not a `grep -q` pipe): with pipefail set, grep's early exit
  # would SIGPIPE a large `git log` stream and mask a match.
  local ref="$1" dir="${2:-.}" tmp rc
  tmp="$(mktemp "${TMPDIR:-/tmp}/security-review-messages.XXXXXX")" || return 1
  git -C "$dir" log --format='%s%n%b' "$ref" > "$tmp" 2>/dev/null || {
    rm -f "$tmp"
    return 1
  }
  grep -q -E "$STRUCT_RE|$CRED_RE" "$tmp"
  rc=$?
  rm -f "$tmp"
  return $rc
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
  meta_actual="$(metadata_host_count "$sha")"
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

# Metadata through HEAD: the host-mail category count over every
# commit reachable from HEAD must still match the count recorded
# at the reviewed SHA. A commit added after the reviewed SHA --
# including the tip commit carrying this very check -- therefore
# cannot introduce a new host-mail domain unnoticed; if it does,
# the scope must be re-reviewed and re-recorded in a follow-up.
META_RECORDED="$(doc_field metadata-host-commits "$DOC")"
if printf '%s' "$META_RECORDED" | grep -q -E '^[0-9]+$' &&
  git cat-file -e 'HEAD^{commit}' 2>/dev/null; then
  META_HEAD="$(metadata_host_count HEAD)"
  if [ "$META_HEAD" != "$META_RECORDED" ]; then
    fail "metadata-host-commits through HEAD is $META_HEAD but recorded $META_RECORDED at reviewed SHA; commits after reviewed SHA must be re-reviewed and scope re-recorded"
  else
    ok "metadata through HEAD matches recorded categories ($META_HEAD host-mail commit(s) through HEAD)"
  fi
else
  fail "cannot check metadata through HEAD: recorded count or HEAD unavailable"
fi

# Self-test: a corrupted count in a copy of the record must be caught.
cp "$DOC" "$WORK/corrupt.md"
sed -i -E 's/^reviewed-commit-count: .*/reviewed-commit-count: 999999/' "$WORK/corrupt.md" 2>/dev/null || true
if (check_doc "$WORK/corrupt.md") >/dev/null 2>&1; then
  fail "self-test: corrupted reviewed-commit-count was not caught"
else
  ok "self-test: corrupted reviewed-commit-count is caught"
fi

# Self-test: a corrupted metadata count in a copy must be caught.
cp "$DOC" "$WORK/corrupt-meta.md"
sed -i -E 's/^metadata-host-commits: .*/metadata-host-commits: 999999/' "$WORK/corrupt-meta.md" 2>/dev/null || true
if (check_doc "$WORK/corrupt-meta.md") >/dev/null 2>&1; then
  fail "self-test: corrupted metadata-host-commits was not caught"
else
  ok "self-test: corrupted metadata-host-commits is caught"
fi

# Self-test: message and metadata scans reach commits beyond an
# older ref. A synthetic repository gets a clean commit, then a
# commit whose message carries a structural pattern, then a commit
# whose author mail domain is in the host category; scanning only
# the clean ancestor must pass while scanning through the tip
# must catch both the message pattern and the metadata change.
TIPREPO="$WORK/tiprepo"
mkdir -p "$TIPREPO"
git -C "$TIPREPO" init -q -b main 2>/dev/null || git -C "$TIPREPO" init -q
git -C "$TIPREPO" config user.name probe
git -C "$TIPREPO" config user.email probe@example.com
git -C "$TIPREPO" commit -q --allow-empty -m "clean tip"
bad_ip="$(printf '100.%d.0.1' 64)"
git -C "$TIPREPO" commit -q --allow-empty -m "bad tip $bad_ip"
bad_mail="$(printf 'probe@host.%s.net' ts)"
GIT_AUTHOR_EMAIL="$bad_mail" git -C "$TIPREPO" commit -q --allow-empty -m "clean message host mail"
tip_meta_clean="$(metadata_host_count 'HEAD~2' "$TIPREPO")"
tip_meta_head="$(metadata_host_count HEAD "$TIPREPO")"
if messages_dirty 'HEAD~2' "$TIPREPO"; then
  fail "self-test: clean ancestor messages were flagged"
elif ! messages_dirty HEAD "$TIPREPO"; then
  fail "self-test: dirty tip commit message through HEAD was not caught"
elif [ "$tip_meta_head" -le "$tip_meta_clean" ]; then
  fail "self-test: host-mail tip commit through HEAD was not counted"
else
  ok "self-test: tip message and metadata beyond an older ref are caught"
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

# Commit messages reachable from HEAD (not just the reviewed
# SHA): same patterns, so a sensitive value in the tip commit's
# message cannot leave the release gate green.
if git cat-file -e 'HEAD^{commit}' 2>/dev/null; then
  if messages_dirty HEAD; then
    fail "structural or credential-shaped pattern found in commit messages through HEAD"
  else
    ok "commit messages through HEAD: no structural or credential-shaped patterns"
  fi
else
  fail "cannot scan commit messages: HEAD unavailable"
fi

if [ "$fails" -ne 0 ]; then
  echo "security-review-scan: $fails failure(s)" >&2
  exit 1
fi
echo "security-review-scan: all checks passed"

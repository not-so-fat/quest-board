#!/usr/bin/env bash
# Security-review history substantiation.
#
# docs/SECURITY-REVIEW.md records the reviewed commit (reviewed-sha),
# how many commits are reachable from it (reviewed-commit-count, as
# printed by `git rev-list --count <sha>`), how many of those
# commits carry a local-network or tailnet hostname as an author or
# committer email domain (metadata-host-commits, categories only; no
# address values are printed), and how many carry a structural
# pattern (such as a tailnet hostname) in a Co-authored-by identity
# trailer in the commit message (message-host-commits, same
# category-only rule). This script re-derives all of them from
# the repository at the reviewed SHA and also extends every other
# check through HEAD: it re-scans the diff content of the full
# history reachable from HEAD, every commit message reachable from
# HEAD, and the author/committer mail-domain categories of every
# commit reachable from HEAD (whose host-mail count must still match
# the recorded metadata-host-commits; commits added after the
# reviewed SHA must be re-reviewed and the scope re-recorded if that
# count changes). Co-authored-by identity trailer lines are excluded
# from the prose message scan only because they are counted
# categorically instead (message-host-commits): the count through
# HEAD must still match the recorded count, so a tip commit adding
# a new host-like co-author trailer fails the gate until the merged
# history is re-reviewed and the scope re-recorded, exactly like a
# new host-mail author domain. Credential-shaped patterns in
# trailer lines are scanned on every commit with no categorical
# exception (see messages_dirty), so a credential in a co-author
# trailer cannot pass both the prose scan and the count. It also
# pattern-scans the author/committer names
# and emails of every commit after the reviewed SHA through HEAD,
# so a sensitive value in a tip commit's author name or email
# local-part -- not just its mail domain -- cannot leave the gate
# green; pre-reviewed commits are covered by the recorded
# domain-category count above. Patterns are concrete structural patterns
# (tailnet-range IPv4 addresses, room ids, concrete tailnet
# hostnames, personal home paths) and credential-shaped strings.
# Commit metadata is checked separately by domain category only,
# because author/committer lines are not file content and are not
# part of the npm tarball.
#
# The pattern literals below are regex fragments, not concrete
# values, so this file does not itself match them. The one allowed
# bearer-token family is the invented qs-fixture- test token family.
# One narrow structural exception applies to prose scans (diff
# content and commit messages): the generic hosted-runner account
# home path -- GitHub's public CI username, which names the hosted
# toolcache root setup-python hardcodes on macOS -- as an exact
# path component is not a personal home path, so that exact token
# is stripped before the structural grep. The strip requires a
# real path/prose boundary after the username (a slash, end of
# line, whitespace, or one/two defensible closing prose
# punctuation characters followed by whitespace or end of line),
# so a different username merely sharing the runner prefix -- by
# any continuation character, alphanumeric or punctuation such as
# @, +, :, or ., or a punctuation-only suffix beginning with a
# non-closing character -- is not stripped. Any other personal
# home path still matches, and the self-test below proves both
# halves.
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

# Assembled by printf (like the self-test values below) so this file
# carries no literal match for the token it strips.
GENERIC_RUNNER_HOME="$(printf '/%s/%s' Users runner)"
# Defensible closing prose punctuation: clause separators and
# sentence terminators, closing brackets, and a closing double
# quote. An enumerated bracket expression is used instead of the
# generic punctuation class, which also contains continuation
# characters (@, +, -, _) and would exempt a different username
# carrying a punctuation-only suffix. Ordering matters: the
# leading ] is the literal member, and the character after it is
# ";" so the "[:" sequence that sed would parse as a named-class
# opener never forms.
CLOSE_PUNCT='[];,:.!?)}"]'
strip_generic_runner_home() {
  # $1 = input file; stdout is the file with every occurrence of the
  # generic hosted-runner home token replaced by a neutral path.
  # The token is stripped only at a real path/prose boundary after
  # the username: a following slash, end of line, whitespace, or
  # one/two defensible closing prose punctuation characters
  # (CLOSE_PUNCT) followed by whitespace or end of line (covering
  # the colon in "mkdir: <token>: Permission denied", a
  # sentence-final period, and quoted/parenthesised tokens). Any
  # other following character -- alphanumeric, -, _, ., @, +, :,
  # a quote/apostrophe (which fails closed), or anything else
  # glued directly to the username, including a punctuation-only
  # suffix whose first character is not closing punctuation --
  # means a longer, different username sharing the prefix, which
  # keeps its personal-home shape and still matches below.
  sed -e "s|$GENERIC_RUNNER_HOME/|/generic-runner-home/|g" \
      -e "s|$GENERIC_RUNNER_HOME\$|/generic-runner-home|g" \
      -e "s|$GENERIC_RUNNER_HOME\([[:space:]]\)|/generic-runner-home\1|g" \
      -e "s|$GENERIC_RUNNER_HOME\($CLOSE_PUNCT\{2\}[[:space:]]\)|/generic-runner-home\1|g" \
      -e "s|$GENERIC_RUNNER_HOME\($CLOSE_PUNCT[[:space:]]\)|/generic-runner-home\1|g" \
      -e "s|$GENERIC_RUNNER_HOME\($CLOSE_PUNCT\{2\}\)\$|/generic-runner-home\1|g" \
      -e "s|$GENERIC_RUNNER_HOME\($CLOSE_PUNCT\)\$|/generic-runner-home\1|g" "$1"
}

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

message_host_count() {
  # $1 = revspec (a ref or range), $2 = repo dir (default ".");
  # prints the number of commits in the revspec whose message
  # carries a structural pattern in a Co-authored-by identity
  # trailer line (category only; no values are printed). Such a
  # trailer is commit-identity metadata attached to the message,
  # the same category as a host-like author/committer mail domain:
  # already present on some merged mainline commits, never in file
  # content or the npm tarball, and a reason the history carrying
  # them must not be published as-is. Counting it (and requiring
  # the count through HEAD to match the recorded count) keeps a
  # tip commit from smuggling a new host-like identity trailer
  # past the gate.
  local spec="$1" dir="${2:-.}" h lines n=0
  for h in $(git -C "$dir" rev-list "$spec" 2>/dev/null); do
    lines="$(git -C "$dir" log -1 --format='%B' "$h" 2>/dev/null | grep -i -E '^Co-authored-by:' || true)"
    if [ -n "$lines" ] && printf '%s\n' "$lines" | grep -q -E "$STRUCT_RE"; then
      n=$((n + 1))
    fi
  done
  echo "$n"
}

messages_dirty() {
  # $1 = ref, $2 = repo dir (default "."); returns 0 when any commit
  # message reachable from $1 carries a structural or
  # credential-shaped pattern, 1 when none does, 2 when the scan
  # itself failed (callers must treat 2 as a failure, never as
  # clean). Messages go through a temp file
  # (not a `grep -q` pipe): with pipefail set, grep's early exit
  # would SIGPIPE a large `git log` stream and mask a match.
  local ref="$1" dir="${2:-.}" tmp filtered trailers rc
  tmp="$(mktemp "${TMPDIR:-/tmp}/security-review-messages.XXXXXX")" || return 2
  git -C "$dir" log --format='%s%n%b' "$ref" > "$tmp" 2>/dev/null || {
    rm -f "$tmp"
    return 2
  }
  # Co-authored-by identity trailer lines are not prose for
  # structural patterns: they are counted categorically by
  # message_host_count above, whose through-HEAD count must match
  # the recorded count (the categorical exception for previously
  # reviewed host identities). Credential-shaped patterns get no
  # such exception: trailer lines are scanned for them here, on
  # every commit, so a credential-shaped value in a tip commit's
  # co-author trailer cannot pass both checks. Every other message
  # line (subject and body) is scanned for both pattern families.
  filtered="$tmp.filtered"
  grep -v -i -E '^Co-authored-by:' "$tmp" > "$filtered" || true
  strip_generic_runner_home "$filtered" > "$filtered.stripped"
  grep -q -E "$STRUCT_RE|$CRED_RE" "$filtered.stripped"
  rc=$?
  if [ "$rc" -eq 1 ]; then
    trailers="$tmp.trailers"
    grep -i -E '^Co-authored-by:' "$tmp" > "$trailers" || true
    grep -q -E "$CRED_RE" "$trailers"
    rc=$?
    rm -f "$trailers"
  fi
  rm -f "$tmp" "$filtered" "$filtered.stripped"
  # grep exits 1 on no match (clean); anything else above 1 is an error.
  if [ "$rc" -gt 1 ]; then
    return 2
  fi
  return $rc
}

metadata_dirty() {
  # $1 = revspec (a ref or range such as "<reviewed-sha>..HEAD"),
  # $2 = repo dir (default "."); returns 0 when any author/committer
  # name or email in the revspec carries a structural or
  # credential-shaped pattern, 1 when none does, 2 on scan failure
  # (callers must treat 2 as a failure). Scanning names and full
  # emails -- not only mail domains -- matters: a sensitive value
  # in a tip commit's author name or email local-part must not
  # leave the gate green. Like messages_dirty, output goes through
  # a temp file so pipefail cannot mask a match.
  local spec="$1" dir="${2:-.}" tmp rc
  tmp="$(mktemp "${TMPDIR:-/tmp}/security-review-metadata.XXXXXX")" || return 2
  git -C "$dir" log --format='%an%n%ae%n%cn%n%ce' "$spec" > "$tmp" 2>/dev/null || {
    rm -f "$tmp"
    return 2
  }
  grep -q -E "$STRUCT_RE|$CRED_RE" "$tmp"
  rc=$?
  rm -f "$tmp"
  if [ "$rc" -gt 1 ]; then
    return 2
  fi
  return $rc
}

# Returns nonzero (with FAIL lines) when the doc's recorded scope
# does not match the repository history it names.
check_doc() {
  local file="$1" sha count meta mhost actual meta_actual mhost_actual
  sha="$(doc_field reviewed-sha "$file")"
  count="$(doc_field reviewed-commit-count "$file")"
  meta="$(doc_field metadata-host-commits "$file")"
  mhost="$(doc_field message-host-commits "$file")"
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
  if ! printf '%s' "$mhost" | grep -q -E '^[0-9]+$'; then
    fail "message-host-commits missing or malformed in $file"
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
  mhost_actual="$(message_host_count "$sha")"
  if [ "$mhost_actual" != "$mhost" ]; then
    fail "message-host-commits is $mhost but $mhost_actual commits at the reviewed SHA carry a structural pattern in a Co-authored-by trailer"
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

# Message-trailer through HEAD: the Co-authored-by structural-pattern
# count over every commit reachable from HEAD must still match the
# count recorded at the reviewed SHA, for the same reason as the
# host-mail count above. A commit added after the reviewed SHA --
# including the tip commit carrying this very check -- therefore
# cannot add a host-like co-author identity trailer unnoticed; if
# it does, the merged history must be re-reviewed and the scope
# re-recorded in a follow-up.
MHOST_RECORDED="$(doc_field message-host-commits "$DOC")"
if printf '%s' "$MHOST_RECORDED" | grep -q -E '^[0-9]+$' &&
  git cat-file -e 'HEAD^{commit}' 2>/dev/null; then
  MHOST_HEAD="$(message_host_count HEAD)"
  if [ "$MHOST_HEAD" != "$MHOST_RECORDED" ]; then
    fail "message-host-commits through HEAD is $MHOST_HEAD but recorded $MHOST_RECORDED at reviewed SHA; commits after reviewed SHA must be re-reviewed and scope re-recorded"
  else
    ok "co-author trailer messages through HEAD match recorded categories ($MHOST_HEAD host-trailer commit(s) through HEAD)"
  fi
else
  fail "cannot check co-author trailer messages through HEAD: recorded count or HEAD unavailable"
fi

# Metadata pattern scan through HEAD: author/committer names and
# full emails (not only domains) of every commit after the
# reviewed SHA through HEAD must carry no structural or
# credential-shaped pattern. The domain-category count above
# covers pre-reviewed commits (whose recorded host-mail domains
# would otherwise match the tailnet pattern); post-reviewed
# commits get the stricter full-name/email scan, so a sensitive
# value in the tip commit's author name or email local-part
# cannot leave the gate green. An empty range (reviewed SHA is
# HEAD) is clean by vacuity.
if printf '%s' "$SHA" | grep -q -E '^[0-9a-f]{40}$' &&
  git cat-file -e "$SHA^{commit}" 2>/dev/null &&
  git merge-base --is-ancestor "$SHA" HEAD 2>/dev/null; then
  metadata_dirty "$SHA..HEAD"
  meta_rc=$?
  if [ "$meta_rc" -eq 0 ]; then
    fail "structural or credential-shaped pattern in author/committer name or email after reviewed SHA through HEAD"
  elif [ "$meta_rc" -eq 1 ]; then
    ok "author/committer names and emails after reviewed SHA through HEAD: no structural or credential-shaped patterns"
  else
    fail "cannot scan author/committer metadata through HEAD (scan error)"
  fi
else
  fail "cannot scan metadata after reviewed SHA through HEAD: reviewed SHA unavailable or not an ancestor of HEAD"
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

# Self-test: a corrupted message-host count in a copy must be caught.
cp "$DOC" "$WORK/corrupt-mhost.md"
sed -i -E 's/^message-host-commits: .*/message-host-commits: 999999/' "$WORK/corrupt-mhost.md" 2>/dev/null || true
if (check_doc "$WORK/corrupt-mhost.md") >/dev/null 2>&1; then
  fail "self-test: corrupted message-host-commits was not caught"
else
  ok "self-test: corrupted message-host-commits is caught"
fi

# Self-test: message and metadata scans reach commits beyond an
# older ref. A synthetic repository gets two clean commits, then a
# commit whose message carries a structural pattern, a commit
# whose author mail domain is in the host category, a commit
# whose author name carries a structural pattern, and a commit
# whose author email local-part carries one; scanning only the
# clean ancestors must pass while scanning through the tip
# must catch the message pattern, the domain-category change,
# and the full name/email metadata patterns. A final tip commit
# whose only pattern is a host-like Co-authored-by trailer must
# rise in the categorical trailer count while its prose message
# scan stays clean.
TIPREPO="$WORK/tiprepo"
mkdir -p "$TIPREPO"
git -C "$TIPREPO" init -q -b main 2>/dev/null || git -C "$TIPREPO" init -q
git -C "$TIPREPO" config user.name probe
git -C "$TIPREPO" config user.email probe@example.com
git -C "$TIPREPO" commit -q --allow-empty -m "clean tip"
tip_clean0="$(git -C "$TIPREPO" rev-parse HEAD)"
git -C "$TIPREPO" commit -q --allow-empty -m "second clean tip"
tip_clean1="$(git -C "$TIPREPO" rev-parse HEAD)"
bad_ip="$(printf '100.%d.0.1' 64)"
git -C "$TIPREPO" commit -q --allow-empty -m "bad tip $bad_ip"
bad_mail="$(printf 'probe@host.%s.net' ts)"
GIT_AUTHOR_EMAIL="$bad_mail" git -C "$TIPREPO" commit -q --allow-empty -m "clean message host mail"
tip_hostmail="$(git -C "$TIPREPO" rev-parse HEAD)"
GIT_AUTHOR_NAME="probe $bad_ip" git -C "$TIPREPO" commit -q --allow-empty -m "clean message bad author name"
tip_badname="$(git -C "$TIPREPO" rev-parse HEAD)"
GIT_AUTHOR_EMAIL="$bad_ip@example.com" git -C "$TIPREPO" commit -q --allow-empty -m "clean message bad author email"
tip_meta_clean="$(metadata_host_count "$tip_clean1" "$TIPREPO")"
tip_meta_head="$(metadata_host_count HEAD "$TIPREPO")"
messages_dirty "$tip_clean1" "$TIPREPO"; tip_msg_clean_rc=$?
messages_dirty HEAD "$TIPREPO"; tip_msg_head_rc=$?
metadata_dirty "$tip_clean0..$tip_clean1" "$TIPREPO"; tip_meta_range_clean_rc=$?
metadata_dirty "$tip_clean1..$tip_hostmail" "$TIPREPO"; tip_meta_host_rc=$?
metadata_dirty "$tip_hostmail..$tip_badname" "$TIPREPO"; tip_meta_name_rc=$?
metadata_dirty "$tip_badname..HEAD" "$TIPREPO"; tip_meta_email_rc=$?
# A further tip commit whose only structural pattern is a host-like
# Co-authored-by identity trailer: the prose message scan must stay
# clean for that commit alone (the trailer line is filtered), while
# the categorical trailer count must rise -- which is what makes a
# new such trailer fail the through-HEAD equality check in the real
# repository until the history is re-reviewed.
tip_bademail="$(git -C "$TIPREPO" rev-parse HEAD)"
bad_coauthor_mail="$(printf 'probe@host.%s.net' ts)"
git -C "$TIPREPO" commit -q --allow-empty -m "clean message host coauthor" -m "Co-authored-by: probe <$bad_coauthor_mail>"
tip_msg_host_clean="$(message_host_count "$tip_clean1" "$TIPREPO")"
tip_msg_host_head="$(message_host_count HEAD "$TIPREPO")"
messages_dirty "$tip_bademail..HEAD" "$TIPREPO"; tip_msg_coauthor_rc=$?
# A further tip commit whose Co-authored-by trailer carries a
# credential-shaped value (no structural pattern, so the categorical
# host count does not rise): the trailer lines must still be scanned
# for credential patterns even though structural patterns there are
# only counted categorically. The token is assembled by printf so
# this file's own diff content carries no credential-shaped literal.
tip_before_cred_coauthor="$(git -C "$TIPREPO" rev-parse HEAD)"
bad_cred_coauthor="$(printf 'ghp_%s' 'abcdefghij1234567890')"
git -C "$TIPREPO" commit -q --allow-empty -m "clean message credential coauthor" -m "Co-authored-by: probe <$bad_cred_coauthor@example.com>"
messages_dirty "$tip_before_cred_coauthor..HEAD" "$TIPREPO"; tip_msg_cred_coauthor_rc=$?
# The generic hosted-runner home exception is exactly that one
# public CI account token as a whole path component: a tip commit
# mentioning only it (assembled by printf so this file's own diff
# carries no literal match) must stay clean, while one mentioning
# any other personal home path -- including a different username
# that merely shares the runner prefix -- must still be caught.
tip_before_generic_home="$(git -C "$TIPREPO" rev-parse HEAD)"
generic_home_msg="$(printf '/%s/%s/hostedtoolcache' Users runner)"
git -C "$TIPREPO" commit -q --allow-empty -m "mention $generic_home_msg in prose"
messages_dirty "$tip_before_generic_home..HEAD" "$TIPREPO"; tip_msg_generic_home_rc=$?
tip_before_personal_home="$(git -C "$TIPREPO" rev-parse HEAD)"
personal_home_msg="$(printf '/%s/%s' Users alice)"
git -C "$TIPREPO" commit -q --allow-empty -m "mention $personal_home_msg in prose"
messages_dirty "$tip_before_personal_home..HEAD" "$TIPREPO"; tip_msg_personal_home_rc=$?
tip_before_runner_prefix_home="$(git -C "$TIPREPO" rev-parse HEAD)"
runner_prefix_home_msg="$(printf '/%s/%s%s/%s' Users runner Alice private)"
git -C "$TIPREPO" commit -q --allow-empty -m "mention $runner_prefix_home_msg in prose"
messages_dirty "$tip_before_runner_prefix_home..HEAD" "$TIPREPO"; tip_msg_runner_prefix_home_rc=$?
# The boundary after the exact token must be a real prose/path
# terminator (slash, end of line, whitespace, or closing prose
# punctuation followed by whitespace/end of line -- the colon in
# "mkdir: <token>: Permission denied" is such a terminator). A
# username continuing past the prefix behind other punctuation
# (@, +, :, .) is a different personal home and must be caught,
# while the exact token closed by a colon-plus-space stays clean.
tip_before_generic_colon_home="$(git -C "$TIPREPO" rev-parse HEAD)"
git -C "$TIPREPO" commit -q --allow-empty -m "mention $generic_home_msg: in prose"
messages_dirty "$tip_before_generic_colon_home..HEAD" "$TIPREPO"; tip_msg_generic_colon_home_rc=$?
tip_before_runner_at_home="$(git -C "$TIPREPO" rev-parse HEAD)"
runner_at_home_msg="$(printf '/%s/%s%s/%s' Users runner @alice private)"
git -C "$TIPREPO" commit -q --allow-empty -m "mention $runner_at_home_msg in prose"
messages_dirty "$tip_before_runner_at_home..HEAD" "$TIPREPO"; tip_msg_runner_at_home_rc=$?
tip_before_runner_dot_home="$(git -C "$TIPREPO" rev-parse HEAD)"
runner_dot_home_msg="$(printf '/%s/%s.%s/%s' Users runner alice private)"
git -C "$TIPREPO" commit -q --allow-empty -m "mention $runner_dot_home_msg in prose"
messages_dirty "$tip_before_runner_dot_home..HEAD" "$TIPREPO"; tip_msg_runner_dot_home_rc=$?
tip_before_runner_colon_home="$(git -C "$TIPREPO" rev-parse HEAD)"
runner_colon_home_msg="$(printf '/%s/%s:%s/%s' Users runner alice private)"
git -C "$TIPREPO" commit -q --allow-empty -m "mention $runner_colon_home_msg in prose"
messages_dirty "$tip_before_runner_colon_home..HEAD" "$TIPREPO"; tip_msg_runner_colon_home_rc=$?
tip_before_runner_plus_home="$(git -C "$TIPREPO" rev-parse HEAD)"
runner_plus_home_msg="$(printf '/%s/%s+%s/%s' Users runner alice private)"
git -C "$TIPREPO" commit -q --allow-empty -m "mention $runner_plus_home_msg in prose"
messages_dirty "$tip_before_runner_plus_home..HEAD" "$TIPREPO"; tip_msg_runner_plus_home_rc=$?
# A punctuation-only suffix is still a different username: the
# first character after the shared prefix is a continuation
# character (@), not closing prose punctuation, so the token must
# be caught even though a terminator-like character follows it and
# then whitespace ends the token.
tip_before_runner_punct_home="$(git -C "$TIPREPO" rev-parse HEAD)"
runner_punct_home_msg="$(printf '/%s/%s%s' Users runner '@!')"
git -C "$TIPREPO" commit -q --allow-empty -m "mention $runner_punct_home_msg in prose"
messages_dirty "$tip_before_runner_punct_home..HEAD" "$TIPREPO"; tip_msg_runner_punct_home_rc=$?
# Defensible closing syntax still exempts the exact token: a
# sentence-final period at end of line, and a closing quote-plus-
# parenthesis before whitespace.
tip_before_generic_period_home="$(git -C "$TIPREPO" rev-parse HEAD)"
generic_period_home_msg="$(printf '/%s/%s.' Users runner)"
git -C "$TIPREPO" commit -q --allow-empty -m "mention $generic_period_home_msg"
messages_dirty "$tip_before_generic_period_home..HEAD" "$TIPREPO"; tip_msg_generic_period_home_rc=$?
tip_before_generic_quoted_home="$(git -C "$TIPREPO" rev-parse HEAD)"
generic_quoted_home_msg="$(printf '("%s/%s")' Users runner)"
git -C "$TIPREPO" commit -q --allow-empty -m "mention $generic_quoted_home_msg in prose"
messages_dirty "$tip_before_generic_quoted_home..HEAD" "$TIPREPO"; tip_msg_generic_quoted_home_rc=$?
if [ "$tip_msg_clean_rc" -ne 1 ]; then
  fail "self-test: clean ancestor messages were flagged or unscannable (rc=$tip_msg_clean_rc)"
elif [ "$tip_msg_head_rc" -ne 0 ]; then
  fail "self-test: dirty tip commit message through HEAD was not caught (rc=$tip_msg_head_rc)"
elif [ "$tip_meta_head" -le "$tip_meta_clean" ]; then
  fail "self-test: host-mail tip commit through HEAD was not counted"
elif [ "$tip_meta_range_clean_rc" -ne 1 ]; then
  fail "self-test: clean metadata range was flagged or unscannable (rc=$tip_meta_range_clean_rc)"
elif [ "$tip_meta_host_rc" -ne 0 ]; then
  fail "self-test: host-mail metadata beyond older ref was not caught (rc=$tip_meta_host_rc)"
elif [ "$tip_meta_name_rc" -ne 0 ]; then
  fail "self-test: bad author-name metadata beyond older ref was not caught (rc=$tip_meta_name_rc)"
elif [ "$tip_meta_email_rc" -ne 0 ]; then
  fail "self-test: bad author-email metadata beyond older ref was not caught (rc=$tip_meta_email_rc)"
elif [ "$tip_msg_host_head" -le "$tip_msg_host_clean" ]; then
  fail "self-test: host co-author trailer through HEAD was not counted"
elif [ "$tip_msg_coauthor_rc" -ne 1 ]; then
  fail "self-test: co-author-trailer-only message was flagged or unscannable (rc=$tip_msg_coauthor_rc)"
elif [ "$tip_msg_cred_coauthor_rc" -ne 0 ]; then
  fail "self-test: credential-shaped co-author trailer through HEAD was not caught (rc=$tip_msg_cred_coauthor_rc)"
elif [ "$tip_msg_generic_home_rc" -ne 1 ]; then
  fail "self-test: generic hosted-runner home message was flagged or unscannable (rc=$tip_msg_generic_home_rc)"
elif [ "$tip_msg_personal_home_rc" -ne 0 ]; then
  fail "self-test: personal-home tip commit message was not caught (rc=$tip_msg_personal_home_rc)"
elif [ "$tip_msg_runner_prefix_home_rc" -ne 0 ]; then
  fail "self-test: runner-prefix personal-home tip commit message was not caught (rc=$tip_msg_runner_prefix_home_rc)"
elif [ "$tip_msg_generic_colon_home_rc" -ne 1 ]; then
  fail "self-test: generic hosted-runner home closed by colon-plus-space was flagged or unscannable (rc=$tip_msg_generic_colon_home_rc)"
elif [ "$tip_msg_runner_at_home_rc" -ne 0 ]; then
  fail "self-test: runner-at personal-home tip commit message was not caught (rc=$tip_msg_runner_at_home_rc)"
elif [ "$tip_msg_runner_dot_home_rc" -ne 0 ]; then
  fail "self-test: runner-dot personal-home tip commit message was not caught (rc=$tip_msg_runner_dot_home_rc)"
elif [ "$tip_msg_runner_colon_home_rc" -ne 0 ]; then
  fail "self-test: runner-colon personal-home tip commit message was not caught (rc=$tip_msg_runner_colon_home_rc)"
elif [ "$tip_msg_runner_plus_home_rc" -ne 0 ]; then
  fail "self-test: runner-plus personal-home tip commit message was not caught (rc=$tip_msg_runner_plus_home_rc)"
elif [ "$tip_msg_runner_punct_home_rc" -ne 0 ]; then
  fail "self-test: punctuation-suffix personal-home tip commit message was not caught (rc=$tip_msg_runner_punct_home_rc)"
elif [ "$tip_msg_generic_period_home_rc" -ne 1 ]; then
  fail "self-test: generic hosted-runner home closed by a sentence-final period was flagged or unscannable (rc=$tip_msg_generic_period_home_rc)"
elif [ "$tip_msg_generic_quoted_home_rc" -ne 1 ]; then
  fail "self-test: generic hosted-runner home closed by quote-plus-parenthesis was flagged or unscannable (rc=$tip_msg_generic_quoted_home_rc)"
else
  ok "self-test: tip message and metadata (domain, name, email) beyond an older ref are caught, host co-author trailers are counted categorically, credential-shaped co-author trailers are caught, the generic hosted-runner home is exempt, and any other personal home (including a username sharing the runner prefix behind any continuation character or a punctuation-only suffix) still fails"
fi

# Diff-content scan over the full history reachable from HEAD
# (covers the reviewed SHA and any later docs/test-only commits).
git log -p HEAD --no-color |
  grep -E '^(\+|-)' | grep -v -E '^(\+\+\+|---)' > "$WORK/diffcontent.txt" || true
strip_generic_runner_home "$WORK/diffcontent.txt" > "$WORK/diffcontent.stripped"
if grep -q -E "$STRUCT_RE" "$WORK/diffcontent.stripped"; then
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
  messages_dirty HEAD
  msg_rc=$?
  if [ "$msg_rc" -eq 0 ]; then
    fail "structural or credential-shaped pattern found in commit messages through HEAD"
  elif [ "$msg_rc" -eq 1 ]; then
    ok "commit messages through HEAD: no structural or credential-shaped patterns"
  else
    fail "cannot scan commit messages through HEAD (scan error)"
  fi
else
  fail "cannot scan commit messages: HEAD unavailable"
fi

if [ "$fails" -ne 0 ]; then
  echo "security-review-scan: $fails failure(s)" >&2
  exit 1
fi
echo "security-review-scan: all checks passed"

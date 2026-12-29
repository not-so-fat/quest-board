#!/usr/bin/env bash
# Decide whether a push to main may reuse a green pull-request CI result
# instead of re-running the test job. Prints exactly one line:
#   reuse=true   the pushed tree is identical to a PR head whose CI
#                check run for CHECK_NAME already concluded success
#   reuse=false  anything else (direct push, tree drift, no green run,
#                any API failure) -- the safe default is to run tests.
# Env: EVENT_NAME, COMMIT_SHA, GH_REPO, CHECK_NAME (default "test").
set -uo pipefail

emit() { printf 'reuse=%s\n' "$1"; }

if [ "${EVENT_NAME:-}" != "push" ]; then emit false; exit 0; fi
SHA="${COMMIT_SHA:-}"
REPO="${GH_REPO:-}"
CHECK_NAME="${CHECK_NAME:-test}"
[ -n "$SHA" ] && [ -n "$REPO" ] || { emit false; exit 0; }
command -v gh >/dev/null 2>&1 || { emit false; exit 0; }

WORK="$(mktemp -d "${TMPDIR:-/tmp}/reuse-check.XXXXXX")" || { emit false; exit 0; }
trap 'rm -rf "$WORK"' EXIT

gh api "repos/$REPO/commits/$SHA/pulls" > "$WORK/pulls.json" 2>/dev/null || { emit false; exit 0; }
HEAD_SHA="$(python3 -I - "$WORK/pulls.json" <<'PY'
import json, sys
try:
    pulls = json.load(open(sys.argv[1]))
    print(pulls[0]["head"]["sha"] if pulls else "")
except Exception:
    print("")
PY
)"
[ -n "$HEAD_SHA" ] || { emit false; exit 0; }

tree_of() {
  gh api "repos/$REPO/commits/$1" 2>/dev/null | python3 -I -c '
import json, sys
try:
    commit = json.load(sys.stdin)
    # An identical tree cannot prove that the reviewed SHA and metadata
    # counts match the history after merge. Recheck a changed review.
    files = commit["files"]
    if len(files) >= 300 or any(f["filename"] == "docs/SECURITY-REVIEW.md" for f in files):
        sys.exit(0)
    print(commit["commit"]["tree"]["sha"])
except Exception:
    print("")
'
}
MERGE_TREE="$(tree_of "$SHA")"
HEAD_TREE="$(tree_of "$HEAD_SHA")"
if [ -z "$MERGE_TREE" ] || [ "$MERGE_TREE" != "$HEAD_TREE" ]; then
  emit false
  exit 0
fi

gh api "repos/$REPO/commits/$HEAD_SHA/check-runs?per_page=100" \
  > "$WORK/checks.json" 2>/dev/null || { emit false; exit 0; }
VERDICT="$(python3 -I - "$WORK/checks.json" "$CHECK_NAME" <<'PY'
import json, sys
name = sys.argv[2]
try:
    runs = json.load(open(sys.argv[1])).get("check_runs", [])
except Exception:
    runs = []
ok = any(
    r.get("name") == name
    and r.get("status") == "completed"
    and r.get("conclusion") == "success"
    for r in runs
)
print("true" if ok else "false")
PY
)"
if [ "$VERDICT" = "true" ]; then emit true; else emit false; fi

#!/usr/bin/env bash
# Refresh the vendored agent-box parity cases at a pinned commit.
#
# Usage: bash tests/parity/refresh.sh [agent-box-commit]
# With no argument the current agent-box main tip is used. The clone is
# made into a scratch directory; only tests/parity/cases/*.json,
# coverage.json, quest-parity-1.schema.json and source.json (with the
# pinned commit) are written into this repository.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
SOURCE_REPO="${AGENT_BOX_REPO:-https://github.com/not-so-fat/agent-box.git}"
COMMIT="${1:-main}"

WORK="$(mktemp -d "${TMPDIR:-/tmp}/parity-refresh.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

git clone --quiet "$SOURCE_REPO" "$WORK/agent-box"
git -C "$WORK/agent-box" checkout --quiet "$COMMIT"
PINNED="$(git -C "$WORK/agent-box" rev-parse HEAD)"

mkdir -p "$REPO_ROOT/tests/parity/cases"
rm -f "$REPO_ROOT/tests/parity/cases/"*.json
cp "$WORK/agent-box/tests/parity/cases/"*.json "$REPO_ROOT/tests/parity/cases/"
cp "$WORK/agent-box/tests/parity/coverage.json" "$REPO_ROOT/tests/parity/coverage.json"
cp "$WORK/agent-box/tests/parity/quest-parity-1.schema.json" "$REPO_ROOT/tests/parity/quest-parity-1.schema.json"

python3 -I - "$REPO_ROOT/tests/parity/source.json" "$PINNED" <<'PY'
import json, sys
path, commit = sys.argv[1], sys.argv[2]
doc = {
    "source": "https://github.com/not-so-fat/agent-box",
    "path": "tests/parity/cases",
    "commit": commit,
    "format": "quest-parity/1",
    "note": "Vendored verbatim by tests/parity/refresh.sh. Do not edit cases here; fix the service or the replay mapping instead.",
}
with open(path, "w") as fh:
    json.dump(doc, fh, indent=2)
    fh.write("\n")
PY

echo "vendored $(ls "$REPO_ROOT/tests/parity/cases/"*.json | wc -l) cases at $PINNED"

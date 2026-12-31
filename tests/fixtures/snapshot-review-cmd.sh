#!/usr/bin/env bash
# Fixture snapshot command for tack.review.v1 snapshot-mode tests:
# prints the invented-owner review snapshot stamped with its leader
# (mara), carrying one pending ask (with its recorded asked_at) and
# one finished objective.
set -eu
here="$(cd "$(dirname "$0")" && pwd)"
cat "$here/snapshot-review.json"

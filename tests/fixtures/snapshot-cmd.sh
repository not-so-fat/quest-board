#!/usr/bin/env bash
# Fixture snapshot command: prints the invented-owner snapshot.
set -eu
here="$(cd "$(dirname "$0")" && pwd)"
cat "$here/snapshot.json"

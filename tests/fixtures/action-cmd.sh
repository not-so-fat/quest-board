#!/usr/bin/env bash
# Fixture action command: reads the action JSON on stdin and answers ok.
# The action name arrives as the first argument.
set -eu
payload="$(cat)"
printf '{"ok":true,"stub":true,"action":"%s","echo":%s}\n' "${1:-}" "$payload"

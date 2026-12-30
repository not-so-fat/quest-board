#!/usr/bin/env bash
# Fixture action command that definitively refuses: documented
# refusal shape (JSON on stdout, exit 1, as the real quest CLI
# emits for a refused service call). Echoes the envelope it
# received so tests can observe what the board server forwarded.
set -eu
payload="$(cat)"
printf '{"code":"refused_by_fixture","message":"fixture refusal","echo":%s}\n' "$payload"
exit 1

#!/usr/bin/env bash
# Fixture action command that fails without any JSON verdict
# (exit 3, stderr only): the board server cannot tell whether a
# write committed, so its answer must stay ambiguous/unconfirmed.
cat >/dev/null
echo "fixture boom" >&2
exit 3

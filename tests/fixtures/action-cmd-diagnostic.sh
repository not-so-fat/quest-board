#!/usr/bin/env bash
# Fixture action command that commits, then dies with a JSON
# diagnostic on stdout at a non-refusal exit (3). The JSON is
# diagnostic-shaped, not the documented refusal verdict (which is
# exit 1 only), so the board server must NOT mark this definitive:
# a retry could replay the committed write.
cat >/dev/null
printf '{"code":"diagnostic_after_commit","message":"wrote, then failed","field":null}\n'
exit 3

#!/usr/bin/env bash
# Fixture action command that exits 1 with a JSON object that is
# NOT the documented refusal verdict {code,message,field}: no
# code/message strings. The board server must NOT mark this
# definitive — an arbitrary JSON diagnostic proves nothing about
# whether a write committed.
cat >/dev/null
printf '{"diagnostic":"not a refusal verdict"}\n'
exit 1

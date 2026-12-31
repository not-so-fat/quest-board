#!/usr/bin/env bash
# Fixture snapshot command: the invented-owner snapshot, stamped with
# its leader (mara) the way a real single-leader snapshot carries it.
set -eu
here="$(cd "$(dirname "$0")" && pwd)"
exec node -e 'const fs = require("node:fs"); const d = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); d.leader = "mara"; process.stdout.write(JSON.stringify(d) + "\n");' "$here/snapshot.json"

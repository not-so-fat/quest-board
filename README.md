# quest-board

Renders any `quest-board-snapshot/1` document as a quest board page.
This repository is a public package: it holds only the page, the
server, the assets, a copy of the snapshot schema and fixture-based
tests. It never contains owner data — see "Public-repo rules" below.

## Install

From a tagged release (version comes from the git tag):

```sh
pip install "git+https://github.com/not-so-fat/quest-board@v0.1.0"
quest-board --version   # prints 0.1.0
```

Or from a checkout:

```sh
pip install .
```

Requires Python 3.10 or newer. There are no runtime dependencies
beyond the standard library.

## Serve

```sh
quest-board serve \
  --snapshot-cmd "./my-snapshot-command" \
  --action-cmd "./my-action-command" \
  --host 127.0.0.1 --port 8765
```

- `--snapshot-cmd` is run (without a shell) on every page request and
  must print one `quest-board-snapshot/1` JSON document on stdout.
  A failing or invalid snapshot answers `502` with a short message.
- `--action-cmd` is optional. `POST /actions/<name>` with a JSON body
  (for example `{"goal_id": "G1", "quest_id": "G1/Q1"}`) runs
  `<action-cmd> <name>` with an envelope on stdin:

  ```json
  {"action": "hold", "snapshot_schema": "quest-board-snapshot/1",
   "payload": {"goal_id": "G1", "quest_id": "G1/Q1"}}
  ```

  The action command's JSON stdout is returned to the caller.
- Endpoints: `/` (page), `/snapshot.json` (validated snapshot),
  `/assets/board.css`, `/assets/board.js`, `/healthz`.
- The server binds loopback by default; pass `--host` explicitly to
  expose it elsewhere.

Validate a snapshot file without serving:

```sh
quest-board validate my-snapshot.json
```

## Snapshot schema

`schema/quest-board-snapshot-1.schema.json` is the canonical copy of
`quest-board-snapshot/1`. A document has `schema`, `generated_at`, an
optional `title` and `owner`, and `goals`. Each goal has `id`,
`title`, optional `why`/`done_when`, `objectives`, `quests` (with
`group` one of `needs-you`, `left-to-do`, `in-flight`, `waiting`,
`done`) and a `done` list. See the schema file and
`tests/fixtures/snapshot.json` for the full shape.

## Tests

```sh
bash tests/run.sh
```

Runs the unit tests on an invented-owner fixture snapshot, the
owner-free scan, the CI reuse-guard fixtures, and a clean-environment
install smoke: when the tree is clean it clones the repo, tags the
clone, installs from the tagged commit into a fresh venv, and checks
`quest-board --version` prints the tag and `quest-board serve`
answers the fixture page. No other checkout is needed.

## CI and releases

- Pull requests and pushes to `main` run `bash tests/run.sh` on
  GitHub-hosted runners. Docs-only changes (`**/*.md`, `docs/**`) skip
  CI. On `main`, a push whose tree is identical to a pull-request head
  with a green `test` check reuses that result instead of re-running
  (see `.github/scripts/reuse-check.sh`); anything else runs the suite.
- Pushing a `v*` tag runs the suite, builds the package, verifies the
  built version matches the tag, and publishes a GitHub Release with
  the sdist and wheel. Nothing is published to a package index.

## Public-repo rules

Nothing owner-specific may enter this repository: no owner name, host
name, address, tailnet address, room ID, screenshot, or owner-named
fixture — in code, fixtures, history, or CI configuration.
`tests/owner-free.sh` enforces this with structural patterns
(tailnet-range addresses, room IDs, concrete `*.ts.net` hosts,
images) plus an invented-owner denylist
(`tests/owner-free.denylist`) that applies everywhere except the
fixture directory, which holds only the invented owner. Keep
fixtures invented.

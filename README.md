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

## Quest service contract and fake server

`openapi/quest-service.openapi.json` is the contract for the quest
service (goals, quests, objectives, attempts, claims, signals, stored
results, tokens, imports; scopes and the error-code list included).
`schema/agent-result-1.schema.json` is the canonical
`agent-result/1` schema. The same package ships a typed domain model
and client (`quest_service.domain`, `quest_service.client`), the
`quest` command (thin HTTP client: token file, `--json`, exit 0 ok,
1 refused, 2 error; `quest result submit [--check]` reads an
`agent-result/1` object from stdin and `--check` validates it
offline), and `quest-service serve|fake` sharing one HTTP layer
(bearer scopes, `Idempotency-Key`, per-entity `If-Match`, injectable
Pacific Time clock) over a `Repository` interface with an in-memory
implementation. `serve` implements the run-end settle, record,
grading, quest-close and result-submission rules over that
repository (other rule-bearing routes still answer 501
`not_implemented` until their tickets land); `fake` stores what it
is given,
validates every request and response against the OpenAPI document,
and exposes a test control API: `PUT /__fake/state`,
`POST /__fake/script`, `GET /__fake/requests`.

Another repository installs this package at a pinned commit and
starts the fake like this:

```sh
pip install "git+https://github.com/not-so-fat/quest-board@<commit>#egg=quest-board"
quest-service fake --host 127.0.0.1 --port 8766
# loads the packaged two-leader fixtures; or point at your own:
# quest-service fake --host 127.0.0.1 --port 8766 --fixtures DIR
quest --base-url http://127.0.0.1:8766 --token qs-fixture-mara-read board get --leader mara
```

Fixture tokens for the packaged two-leader fixtures live in
`tests/fixtures/quest-service/two-leaders.json` (for example
`qs-fixture-mara-read`, `qs-fixture-mara-write`). The fake validates
loaded state and scripted responses against the document and rejects
violations with the schema path.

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

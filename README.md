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

Live mode reads the board from the quest service on every request:

```sh
quest-board serve \
  --quest-url http://127.0.0.1:8766 --leader mara \
  --quest-token-file ~/.config/quest-board/token \
  --action-cmd "./my-action-command" \
  --host 127.0.0.1 --port 8765
```

- Every `GET /` and `GET /snapshot.json` performs one scoped
  `GET /v1/leaders/<leader>/board` (bearer token from
  `--quest-token`, `--quest-token-file`, `$QUEST_SERVICE_TOKEN`, or
  `$QUEST_SERVICE_TOKEN_FILE`; `--quest-timeout` seconds per read,
  default 5). Nothing is cached and no stale copy is ever served as
  a fallback: the first load after a service commit already shows
  it, and the response `ETag` is the board's revision, matching the
  `revision` in `/snapshot.json`. A timeout, an unreachable service,
  or a malformed/partial board answers an explicit
  `502 quest board unavailable: ...`; the next healthy request
  recovers on its own.
- Exactly one source per server: `--quest-url` (with `--leader`)
  xor the pre-cutover `--snapshot-cmd` below.

Pre-cutover snapshot-command mode:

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
Pacific Time clock) over in-memory and SQLite repositories.
`serve` handles the objective lifecycle, board, work view, claims,
admission, run settlement, recording, grading, quest closure, result
submission and scheduled routines (below). The in-memory `fake` shares the settlement rules,
validates every request and response against the OpenAPI document,
and exposes a test control API: `PUT /__fake/state`,
`POST /__fake/script`, `GET /__fake/requests`.

### Scheduled routines fired by the local service

Routines are persisted inside the quest service (leader, schedule,
time zone, instructions, enabled state, and the scheduler that owns
the routine) and fired by the service itself — no hosted scheduler
needs to be reachable:

```sh
quest routines create --leader mara --id daily-brief \
  --title "Daily brief" --schedule "daily 06:00" \
  --timezone America/Los_Angeles \
  --instructions "Write the daily brief and grade it." \
  --goal mara/G1 --quest mara/G1/Q1 \
  --done-tier verified --done-check "verified brief entries pass"
quest routines list --leader mara
quest routines pause --leader mara --id daily-brief --if-match <version>
quest routines resume --leader mara --id daily-brief --if-match <version>
quest routines tick --leader mara
```

- `schedule` is `daily HH:MM` (or bare `HH:MM`) or a five-field cron
  expression, evaluated in the routine's `timezone` (default
  `America/Los_Angeles`) against the service clock. `quest-service
  serve` ticks in-process every `--tick-seconds` (default 30, `0`
  disables); `POST /v1/leaders/<leader>/routines/tick` is the same
  tick exposed for tests and operators.
- Each due occurrence is keyed by (leader, routine, due instant):
  the firing record, the objective's `routine_firing_id` and its
  deterministic objective id all derive from that triple, so
  retries and restarts yield exactly one Objective, one
  `routine.fired` wake event and (once recorded) one graded result
  per enabled occurrence. Paused occurrences are dropped, not
  queued; resuming never back-fires them.
- A routine objective is an ordinary `form=routine` objective with
  `wake=true`, carrying the routine's instructions and done
  tier/check, so recording and grading work exactly as for manual
  work. Manual fires stay separate: `createObjective` with
  `form=routine` and a caller-chosen firing id never consumes a
  scheduled occurrence.
- One routine has exactly one owning scheduler. `scheduler=local`
  (the default) is fired by this service; `scheduler=hosted` is
  never fired locally. Enabling a routine under a second scheduler
  while it is enabled under the first is refused with
  `409 scheduler_conflict` — pause it first, then re-create it
  under the new scheduler to move it.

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
bash tests/run.sh          # unit + live-board (python and node) + smokes
node --test tests/live-board.test.mjs
```

`tests/run.sh` includes the parity replay (NOT-1609): the agent-box
behavior cases vendored under `tests/parity/cases/` (pinned in
`tests/parity/source.json`, refreshable with
`bash tests/parity/refresh.sh <agent-box-commit>`) are replayed
against the real service on the SQLite store by
`tests/parity/replay.py`, with refusal/warning translation in
`tests/parity/mapping.json`. The replay lists every rule row with its
case counts and fails naming any case that differs, is skipped, or has
no mapping; `tests/parity/accepted-differences.json` stays empty.

Runs the unit tests on an invented-owner fixture snapshot, the
live-board tests (a temporary `quest-service fake` seeded with
>=150 objectives: ten timed full page loads, revision agreement
between HTML, JSON and the upstream board after the fake's state
moves to a record and an answer, explicit 502s for scripted-503,
malformed, partial, timed-out and unreachable boards with recovery,
and an audit that live mode runs no snapshot command and calls no
upstream endpoint but the scoped board read), the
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

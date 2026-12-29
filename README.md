# quest-board

Renders any `quest-board-snapshot/1` document as a quest board page.
This repository is a public package: it holds only the page, the
server, the assets, a copy of the snapshot schema and fixture-based
tests. It never contains owner data — see "Public-repo rules" below.

## Install

From npm (public, MIT; no account or private access needed):

```sh
npm install -g @not-so-fat/quest-board
quest-board --version   # prints the pinned package version
quest-board --help
```

The npm package is a thin entry point: it bundles the Python
renderer in this repository at the matching version and its
`quest-board` shim execs that bundled code. Prerequisites:

- Node 18 or newer (runs the shim and performs the install), and
- Python 3.10 or newer on `PATH` at run time. The renderer is
  standard-library only, so no `pip`/`uv` install of quest-board
  itself is needed for the npm path.
- Set `QUEST_BOARD_PYTHON` to override Python discovery (for
  example a `uv`-created venv interpreter). If no suitable Python
  is found the shim exits with a message naming this prerequisite
  instead of fetching anything.

The npm tarball contains only the renderer (`src/quest_board/`),
the shim and package metadata: no dependencies, no install hooks,
no tests and no quest-service package, and the shim makes no
network calls. `bash tests/tack-install.sh` packs the artifact,
installs it offline into an empty home/cache, and proves
`--help`, a synthetic snapshot render and loopback-only binding.
See `docs/SECURITY-REVIEW.md` for the redacted release review.

From Python tooling (uv/pip, unchanged from before the npm package):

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

## Quest service runtime (Node 22) — tagged release

The complete Python-free service in `runtime/` is released by git
tag as `@not-so-fat/quest-service`, independently of the renderer
package above (which is preserved unchanged). One clean install
provides all three CLIs at the same tag version:

```sh
npm install -g @not-so-fat/quest-service@<tag-version>
quest --version          # prints <tag-version>
quest-service --version  # prints <tag-version>
quest-board --version    # prints <tag-version>
```

Replace `<tag-version>` with the release tag without the `v`
(for example `0.1.0`). No account or private access is needed.
Prerequisites: Node 22 or newer only — no Python is required at
install or run time.

The GitHub Release for the tag attaches the runtime tarball and
its SHA-256 digest (`not-so-fat-quest-service-<version>.tgz` and
`.tgz.sha256`); verify a downloaded tarball before installing it:

```sh
sha256sum -c not-so-fat-quest-service-<version>.tgz.sha256
```

`bash tests/tagged-install.sh` is the CI gate for the release: in
a clean Node 22 environment it packs the candidate, verifies the
digest (a mismatch is rejected before install), runs the
owner-data scan on the archive, installs the artifact, checks all
three CLI versions equal the tag version, proves the installed
`quest-service serve` binds loopback only with no default token,
and runs the scheduled-routine regression through the installed
service showing exactly one firing. After a tag is published, the
operator repeats the same gate against the public package with
`PUBLIC_INSTALL=1 TAG=v<tag-version> bash tests/tagged-install.sh`
and attaches the three version lines and the scheduled-routine
result to the release record.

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

Objectives without a goal (`goal_id` null or the literal `"none"`)
are not hidden: the quest service appends one snapshot-only bucket
entry to `goals` — `id` `"none"`, `title` `"No goal"`, `unlinked:
true`, empty `quests` — whose `objectives` (and `done` list) carry
those rows with their `quest`, `status` and `ask` intact. The bucket
exists only when such rows exist, no goal with that id exists in the
store, and readers enumerate it exactly like a goal entry's
objectives.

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
admission, run settlement, recording, grading (including pre-resume
grading of an interrupted attempt against its existing done check,
without a successful run result), quest closure, result
submission and scheduled routines (below). The in-memory `fake` shares the settlement rules,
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

### Scheduled routines (local service)

Routines used to be created by a hosted scheduler; the local service
now fires them itself, so no hosted service needs to be reachable.
A routine record persists its leader, `schedule`, `timezone`,
`instructions`, `enabled` state, optional goal/quest placement and
done check. Schedule forms are `daily HH:MM`, `HH:MM`,
`weekly <mon..sun> HH:MM`, and the cron subset `M H * * <dow>`
(numeric minute/hour, `dow` `*`, 0-6 with 0=Sunday, or a comma list),
all evaluated in the routine's time zone.

```sh
quest --base-url http://127.0.0.1:8765 --token-file ~/.config/quest/token \
  routines create --leader mara --id morning-check --title "Morning check" \
  --schedule "daily 06:00" --timezone America/Los_Angeles \
  --instructions "Run the morning check and report what changed." \
  --set done_tier='"verified"' --set done_check='"the check run is verified"'
quest ... routines list --leader mara
quest ... routines pause --leader mara --id morning-check --if-match 1
quest ... routines resume --leader mara --id morning-check --if-match 2
quest ... routines tick --leader mara      # fire everything due now
quest ... routines fire --leader mara --id morning-check   # manual, separate
```

- Firing goes through the shared `form=routine` objective creation:
  an ordinary objective carrying `routine_id` and
  `routine_firing_id`, `wake: true`, and one `routine.fired` journal
  event (the wake downstream consumers watch). Its instructions ride
  as the first evidence entry; claims, results, recording and
  grading then apply exactly as for any other objective.
- Each scheduled occurrence is keyed by leader, routine and due
  instant (`mara/morning-check@2026-01-15T14:00:00+00:00`) in a
  persisted firing ledger, committed in the same transaction as the
  objective. Retrying a tick, or restarting the service on the same
  SQLite store, therefore fires exactly one objective per enabled
  occurrence. A tick fires only the most recent due instant (a late
  tick catches up the latest missed occurrence once); occurrences
  before a routine was created or last enabled never fire, so an
  occurrence missed while paused stays skipped after resume instead
  of firing late.
- Manual fire (`routines fire`) is explicit and separate: it uses a
  `manual-N` firing key, works while paused, and never consumes the
  scheduled occurrence.
- One scheduler per routine: creating or resuming an enabled routine
  with `hosted_scheduler: true` is refused `scheduler_conflict`, and
  ticks never fire a hosted-scheduler routine. Disable the hosted
  scheduler first if ownership moves to the local service.
- Ticks run three ways: the `POST /v1/leaders/<leader>/routines/tick`
  endpoint (optional `now` override for tests/operators), the
  `quest routines tick` command, or in-process via
  `quest-service serve --routine-tick-interval <seconds>`.
  `tests/test_routine_scheduler.py` drives a settable clock through
  06:00 local with retries and a restart, and shows one objective,
  one wake and one graded result on the board, none while paused,
  and a distinct result the next day after resume.

## Tests

```sh
bash tests/run.sh          # unit + live-board (python and node) + smokes
bash tests/tack-install.sh # npm pack -> clean install -> synthetic render
bash tests/tagged-install.sh # runtime candidate -> clean Node 22 install -> one routine firing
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
  the sdist and wheel. The tag workflow also verifies
  `runtime/package.json` matches the tag, runs
  `tests/tagged-install.sh`, and attaches the runtime tarball
  (`@not-so-fat/quest-service`) with its SHA-256 digest to the same
  release. The tag workflow publishes nothing to a
  package index; the public npm packages
  `@not-so-fat/quest-board` and `@not-so-fat/quest-service` (MIT)
  are published by an operator from
  the reviewed tarballs after the checks in
  `docs/SECURITY-REVIEW.md`, and downstream pins are bumped through
  the existing release process at that point.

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

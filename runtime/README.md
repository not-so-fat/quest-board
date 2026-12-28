# Quest service Node runtime — frozen boundary (NOT-1650)

Node 22, `node:` builtins only, no Python runtime and no Tack
dependency. This directory freezes the *boundary* of the planned
Node port of the quest service: the operation registry, repository
and transaction interfaces, the memory adapter, the HTTP boundary
rules, a test harness, and the local bin layout. Domain lifecycle
rules (objective transitions, attempts, settlement, routines, work
ranking) are **not** ported here; their operations are registered
explicitly as `501 not_implemented` stubs so the boundary is
complete and enumerable today and each later port ticket replaces
exactly one stub. Goal → Quest → Objective → run remains
service-owned (see `openapi/quest-service.openapi.json`).

Independent of the root npm wrapper (NOT-1645): nothing here reads
or changes root `package.json`, CI, publication, or security-review
files. Existing Python code and tests are untouched and serve as
development oracles.

## Layout

```
runtime/
  package.json          private, type=module, bin: quest / quest-service
  bin/
    quest                     symlink to quest.mjs (the `quest` command)
    quest.mjs           thin HTTP client CLI (exit 0/1/2 contract)
    quest-service.mjs   serve|fake server commands
  src/
    registry.mjs        operationId registry over the OpenAPI document
    handlers.mjs        per-operation handlers + explicit stub list
    http.mjs            routing + cross-cutting boundary checks
    repository.mjs      repository interface + MemoryRepository + mergeObjectiveFields
    clock.mjs           PTClock / FixedClock (America/Los_Angeles)
    errors.mjs          ApiError wire shape, RegistryError
    validation.mjs      OpenAPI request-schema validator (port of validation.py)
    client.mjs          QuestClient port of client.py (one method per operation)
    cli.mjs             quest CLI dispatch + agent-result/1 --check validator
    harness.mjs         fixture loading, loopback service, CLI capture, case comparator
  test/
    contract.test.mjs   10 focused scenarios (see below)
    repository-conformance.test.mjs   ported conformance regression
    cli.test.mjs        NOT-1659 CLI/client replay (10 scenarios, fixture transport)
    contract-cases.json portable HTTP/CLI cases captured from Python
    suite-map.json      Python suite -> Node entry-point map
```

## Boundary contract

- **Registry** (`registry.mjs`): built from
  `openapi/quest-service.openapi.json` (52 operations). Registering
  a duplicate operationId, an unknown operationId, or a
  non-function handler throws `RegistryError`. `assertComplete()`
  fails unless handlers cover the document exactly — a missing
  operation fails the build and the tests.
- **HTTP boundary** (`http.mjs`), in Python order: route match
  (longest template first, greedy slash-containing ids) → bearer
  auth `401 unauthorized` → scopes `403 forbidden` (message keeps
  the Python list-repr shape) → leader/run token binding `403` →
  request/routine form restriction `403` → write-session
  `422 session_required` and body `session`/`raised_in`
  `422 immutable_field` → handler presence `501` → write
  Idempotency-Key required `422`, replay of same key+body,
  `409 payload_conflict` on different body → entity If-Match
  `412 version_conflict` → serve-mode request aliases → OpenAPI
  request-schema validation `422 validation_failed` (path in the
  message and `field`) → handler → OpenAPI response-schema
  validation (`503 store_unavailable` with the schema path when a
  handler-returned body is invalid; `304` exempt) → store
  idempotency record on `<400`. Unknown route `404 not_found`;
  unhandled errors
  `503 store_unavailable`. JSON responses always
  `Content-Type: application/json`; board ETag is the quoted
  global revision and honors `If-None-Match` with `304`.
- **Repository** (`repository.mjs`): the `REPOSITORY_METHODS`
  interface mirrors `src/quest_service/repository.py`, including
  the additive claim-delete and routine methods.
  `MemoryRepository` ports `InMemoryRepository`: per-entity
  `version`, global monotonic `revision` (one per write, event
  `seq == revision`), `extra` preservation via
  `mergeObjectiveFields`, and `atomic(fn)` transactions that roll
  back all writes, events, and the revision on any exception or
  on the injected `failNextCommit` failure. Synchronous API.
- **Clock**: injected `PTClock` (system time in
  America/Los_Angeles) or `FixedClock` for deterministic tests;
  `nowIso()`/`todayIso()` mirror `clock.py` formats.
- **Handlers** (`handlers.mjs`): mode-selected by `createHandlers(repo,
  clock, {mode})` — the `fake` bin registers the FakeHandlers surface,
  the `serve` bin the serve-mode scoped rules; they are never shared
  blindly. Implemented in both modes: the repository projection reads
  (`listGoals`, `listQuests`, `listObjectives`, `getObjective`,
  `getObjectiveContext`, `getAsks`, `getBoard`, `listClaims`,
  `getRunResult`, `listEvents`, `getWork` projection) and the simple
  writes (`createGoal`, `changeGoal`, `createQuest`, `updateQuest`,
  `setFocus`, `putSignal`, `putAutoStart`, `createToken`,
  `deleteToken`, `createImport`, `updateImport`, `getImport`,
  `activateImport`, `abortImport`). Leader ownership is a boundary
  rule in both modes: a quest's `goal_id`, a changed/updated goal or
  quest, and focus entries must belong to the leader in the path
  (cross-leader: `422 invalid_quest` / `404 not_found`, focus entries
  diagnosed in serve mode). Serve mode additionally enforces the
  `ServiceHandlers` goal/quest/focus rules (owner quote required,
  quest-update mutability, readable titles, focus diagnostics and
  history). Fake mode also implements the `FakeHandlers`
  `createObjective`/`updateObjective` ports (token-stamped session,
  created/updated events, merged-tier check). The remaining
  lifecycle/attempt operations, `submitResult`, `runEnd`,
  `recordObjective`, `closeQuest`, and all six routine operations are
  stubbed with the frozen 501 shape
  (`{code: not_implemented, message: "<op> is not implemented yet", field: null}`)
  and listed in `STUB_OPERATIONS` (serve mode stubs the full list;
  fake mode stubs all but the two objective writes above).
  `getWork` here is the fake-mode projection plus `quest_close`
  rows (both modes, as the Python dispatcher stamps them); the
  serve work-view ranking/tier rules land with their port ticket.
  Serve-mode read projections follow `ServiceHandlers`:
  `getObjectiveContext` is leader-scoped (cross-leader reads are
  `404 not_found`) and carries `grades`, and `getBoard` carries
  `focus`, `focus_diagnostics`, `signals`, `signal_state`, mapped
  goal state, quest `status`/`group`/`signal_state`/`evidence`,
  objective `signal_state`, `done` summaries and the unlinked
  bucket for goal-less objectives.
- **CLI** (`cli.mjs` + `client.mjs`, NOT-1659 port of `client.py` /
  `cli.py`): argparse-shaped scopes — globals (`--base-url`,
  `--token`, `--token-file`, `--json`) before the group, common and
  leaf-scoped flags after `group action`, unique-prefix abbreviations
  and `--flag=value` supported; wire-identical requests through
  `QuestClient` (raw slash-containing ids, Python query encoding,
  uuid-hex auto Idempotency-Key, If-Match only where cli.py passes an
  expected version, no body on token revoke). Token sources in
  Python order: `--token` / `$QUEST_SERVICE_TOKEN`, overridden by a
  plain-text `--token-file` / `$QUEST_SERVICE_TOKEN_FILE` (stripped);
  base URL from `--base-url` / `$QUEST_SERVICE_URL` with its path
  prefix and the Python default port 8765. Exit `0` ok (JSON on
  stdout), `1` refused (service error JSON `{code,message,field}` on
  stdout), `2` transport/usage/input errors (diagnostics on stderr,
  never echoing credential values).
  `quest result submit --check` validates stdin/file input offline
  against `schema/agent-result-1.schema.json` with `validation.py`
  messages; non-`--check` submission reads stdin (or `--input`) and
  posts to `/v1/runs/{run}/result`.

## Security constraints carried to Node

Bearer secrets are stored only as `_secret` and stripped from
every response record (`clean()`), token lookup rejects revoked
tokens, write tokens without a session cannot drive objective
transitions, and body-supplied `session`/`raised_in` are refused
before dispatch. Seeded fixture tokens are synthetic test
credentials only. The server binds loopback by default in both
bins and in the test harness.

## Running

```sh
node --test runtime/test/contract.test.mjs
node --test runtime/test/repository-conformance.test.mjs
node --test runtime/test/cli.test.mjs
# or: cd runtime && npm test

node runtime/bin/quest-service.mjs fake --port 8765   # seeds two-leaders
node runtime/bin/quest.mjs goals list --leader mara --token qs-fixture-mara-read
printf '{"schema":"agent-result/1","run":"r1","status":"complete","summary":"ok"}' \
  | node runtime/bin/quest.mjs result submit --check
```

`serve` currently boots over the memory adapter; `--db` is parsed
for CLI compatibility and noted on stderr until the `node:sqlite`
adapter lands. Routine ticking is likewise a follow-up.

## Tests and evidence

`contract.test.mjs` holds 10 focused scenarios plus ported
regressions: (1) registry
enumeration/duplicate rejection, (2) two-leader fixture into
memory at seed revision 29 with leader isolation, (3) atomic
commit exposing one revision increment and ordered events,
(4) injected commit failure exposing neither writes nor events
nor revision, (5) OpenAPI walk + drift regression, (6) HTTP
contract cases vs the Python baseline, (7) CLI contract cases
(exact streams + exit codes), (8) comparator mutation sensitivity,
(9) every operation callable + stub 501 shape and boundary
ordering, (10) suite map + bin layout, (11) revoked-token flow and
leader-bound admin claims regressions. `contract-cases.json`
was captured from the Python fake server under
`FixedClock(2026-01-15T12:00:00-08:00)` (serve-mode cases from the
Python serve handlers seeded the same way); HTTP cases compare
status, headers, and exact JSON, CLI cases compare exit codes and
exact stdout/stderr, so a mutated status or a missing operation
fails. Node-only stub expectations live under `nodeOnly`, separate
from the Python baseline arrays. Current run:
12 tests pass (11 contract scenarios + ported conformance).

`cli.test.mjs` (NOT-1659) replays the `test_quest_service.py` CLI
matrix through a fixture transport: it records the exact requests
(method, path, headers, body) the Node CLI/client emits for recorded
responses and compares them with the Python wire shape — raw
slash ids, query encoding, explicit/auto retry (Idempotency-Key)
values, If-Match suppression where cli.py passes none, token
sources, `--set`/flag body collection, result submission from
stdin/`--input`, imports/events/claims — and compares stdout,
stderr and exit codes for success, invalid flags, field refusals
and unavailable service (no credentials or store warnings in
output). Current run: 10 tests pass.

`suite-map.json` maps each Python suite to its Node entry point
and status (`ported` / `boundary` / `oracle`); the mapping is
asserted by scenario 10.

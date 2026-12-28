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
    quest.mjs           thin HTTP client CLI (exit 0/1/2 contract)
    quest-service.mjs   serve|fake server commands
  src/
    registry.mjs        operationId registry over the OpenAPI document
    handlers.mjs        per-operation handlers + explicit stub list
    http.mjs            routing + cross-cutting boundary checks
    fake.mjs            /__fake/* controls, scripted responses, request recording, state loading
    repository.mjs      repository interface + MemoryRepository + mergeObjectiveFields
    import-staging.mjs  staged import normalization/report + objective import rows (NOT-1654)
    sqlite_repository.mjs node:sqlite adapter over the Python store schema (NOT-1651)
    clock.mjs           PTClock / FixedClock (America/Los_Angeles)
    errors.mjs          ApiError wire shape, RegistryError
    validation.mjs      OpenAPI request-schema validator (port of validation.py)
    cli.mjs             quest CLI dispatch + agent-result/1 --check validator
    harness.mjs         fixture loading, loopback service, CLI capture, case comparator
    work.mjs            serve-mode read projections (work.py + getBoard)
  test/
    contract.test.mjs   focused boundary/contract scenarios (see below)
    work.test.mjs       ported work-view/board scenarios (NOT-1655)
    http.test.mjs       NOT-1652 loopback transport replay (12 scenarios)
    import.test.mjs     9 token/import scenarios plus repair regressions (NOT-1654)
    repository-conformance.test.mjs   ported conformance regression
    store.test.mjs      NOT-1651 node:sqlite store scenarios (10)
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
  message and `field`) → fake-mode scripted response if one is
  queued for the route (consumed once; a scripted success is
  stored for idempotency replay) → handler → OpenAPI response-schema
  validation (`503 store_unavailable` with the schema path when a
  handler-returned body is invalid; `304` exempt) → store
  idempotency record on `<400`. Unknown route `404 not_found`;
  unhandled errors
  `503 store_unavailable`. JSON responses always
  `Content-Type: application/json`; board ETag is the quoted
  global revision and honors `If-None-Match` with `304`.
- **Fake controls** (`fake.mjs`, NOT-1652): `PUT /__fake/state`
  schema-validates against `FakeStateRequest` (invalid state is
  `400 validation_failed` and leaves the repo untouched), then
  loads write-for-write; `DELETE /__fake/state` clears repo,
  scripts and recordings; `POST /__fake/script` queues a scripted
  response by route string, `{method,path}`, or `{match:{...}}`,
  validating the documented status and response body at queue
  time (`400` with `/match`, `/match/path` or `/respond/status`);
  `GET /__fake/requests` returns the recording. In fake mode every
  dispatched request is recorded (method, path, first-value query,
  redacted authorization + idempotency/if-match headers, body,
  status, operation_id); successful control calls are not
  recorded. Serve mode rejects every `/__fake/*` call with
  `404 not_found` "fake control API is disabled" and records
  nothing. Fake state is a separate module so domain handler
  modules stay independently registerable in the registry.
- **Repository** (`repository.mjs`): the `REPOSITORY_METHODS`
  interface mirrors `src/quest_service/repository.py`, including
  the additive claim-delete and routine methods.
  `MemoryRepository` ports `InMemoryRepository`: per-entity
  `version`, global monotonic `revision` (one per write, event
  `seq == revision`), `extra` preservation via
  `mergeObjectiveFields`, and `atomic(fn)` transactions that roll
  back all writes, events, and the revision on any exception or
  on the injected `failNextCommit` failure. Synchronous API.
- **SQLite repository** (`sqlite_repository.mjs`, NOT-1651): the
  `node:sqlite` adapter behind the same interface. It opens
  existing quest databases written by
  `src/quest_service/sqlite_repository.py` in place — same tables,
  same record JSON, same ordered migrations (`schema_migrations`
  1–3, applied in place on older files). New writes follow the
  memory adapter's revision allocation (one per write); pre-port
  rows are read back verbatim, and event `seq` is guarded by
  `max(seq)+1` so the old writer's grouped-atomic events (seq
  ahead of the meta revision) never collide. One known divergence
  from memory, inherited from the Python pair: `putResult` stamps
  `revision` but no synthesized `version` (the `results` table has
  no version column). An applied migration version outside 1–3 (or
  a non-contiguous set, or quest tables without the ledger) is
  refused with `UnsupportedSchemaError` before any write, leaving
  rows and revision untouched. `backup(dest)` is an online
  consistent copy via `VACUUM INTO` (reads committed WAL state;
  `node:sqlite` exposes no backup API in Node 22.14), returns the
  copy's revision, and refuses to overwrite the source file — by
  file identity (device+inode/realpath), so symlink, hardlink and
  symlinked-directory aliases of the source are refused too. The
  copy is built and verified at a temporary path in the destination
  directory and renamed into place only on success, so a failed
  backup leaves the previous backup at the destination intact.
  `close()` makes every access throw `StoreUnavailable` (the HTTP
  layer surfaces it as `503 store_unavailable`); `reopen()` recovers
  the same revision.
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
  `deleteToken`). Serve-mode imports (NOT-1654) are the
  `ServiceHandlers` ports over `import-staging.mjs`
  (`createImport`, `updateImport`, `getImport`, `activateImport`,
  `abortImport`): legacy-alias/synonym normalization with a
  fix report, `original_bytes`/`invalid_ids`/`leaders`/history in
  `extra`, counts validation, unsupported `action_class` rows
  (direct or via the `actionClass` alias) staged as invalid and
  blocking activation, and atomic activation/abort. Fake mode
  keeps the plain FakeHandlers import surface. Tokens keep the
  shared semantics in both modes: the secret is returned once at
  creation, stored only as `_secret`, and revocation is a cleaned
  `{id, revoked: true}`. Leader ownership is a boundary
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
  Fake-mode `getWork` is the FakeHandlers projection plus
  `quest_close` rows. Serve-mode reads are the `work.py` /
  `service.py` projections in `work.mjs` (NOT-1655): `getWork`
  ranking tiers, session visibility, groups/stale flags,
  returned-vs-review, miscellaneous goal-none rows, signal
  unknowns and auto-start state; `getAsks` outstanding owner
  waits only; `getObjectiveContext` leader-scoped (cross-leader
  reads are `404 not_found`) with `grades` and the dispatchable
  verdict; `listClaims` active claims only; and `getBoard`
  carrying `focus`, `focus_diagnostics`, `signals`,
  `signal_state`, mapped goal state, quest
  `status`/`group`/`signal_state`/`evidence`, objective
  `signal_state`, `done` summaries and the unlinked bucket for
  goal-less objectives. Board signal states are freshness-aware
  like the work reads: a missing, stale or unobserved signal
  reports `unknown` instead of its stored state. Each serve read runs over one atomic
  snapshot (`captureReadSnapshot` inside `repo.atomic`): the
  revision and every collection are captured first and all
  computation runs over those records, so a concurrent write
  cannot mix revisions into a response and a fresh signal
  changes the next read. `quest_close` rows are computed from
  the same snapshot in serve mode.
- **CLI** (`cli.mjs`): exit `0` ok (JSON on stdout), `1` refused
  (service error JSON `{code,message,field}` on stdout), `2`
  transport/usage/input errors (diagnostics on stderr).
  `quest result submit --check` validates stdin/file input
  offline against `schema/agent-result-1.schema.json`.

## Security constraints carried to Node

Bearer secrets are stored only as `_secret` and stripped from
every response record (`clean()`), token lookup rejects revoked
tokens, write tokens without a session cannot drive objective
transitions, and body-supplied `session`/`raised_in` are refused
before dispatch. Fake request recording stores
`Bearer <redacted>`, never a secret. Seeded fixture tokens are
synthetic test credentials only. The server binds loopback by
default in both bins and in the test harness; fake controls
exist only in fake mode.

## Running

```sh
node --test runtime/test/contract.test.mjs
node --test runtime/test/work.test.mjs
node --test runtime/test/http.test.mjs
node --test runtime/test/repository-conformance.test.mjs
node --test runtime/test/import.test.mjs
node --test runtime/test/store.test.mjs
# or: cd runtime && npm test

node runtime/bin/quest-service.mjs fake --port 8765   # seeds two-leaders
node runtime/bin/quest-service.mjs serve --db quest-service.db --port 1913
node runtime/bin/quest-service.mjs backup --db quest-service.db --out backup.db
node runtime/bin/quest.mjs goals list --leader mara --token qs-fixture-mara-read
printf '{"schema":"agent-result/1","run":"r1","status":"complete","summary":"ok"}' \
  | node runtime/bin/quest.mjs result submit --check
```

`serve` boots over the `node:sqlite` store when `--db` (or
`QUEST_SERVICE_DB`) is given and over memory otherwise; `fake`
always boots over seeded memory, as in Python. Routine ticking
is likewise a follow-up.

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
14 tests pass (13 contract scenarios + ported conformance).

`import.test.mjs` (NOT-1654) holds 9 focused scenarios plus 8
repair-round regressions replaying
`TestTokens`/`TestImports` from `tests/test_quest_service_store.py`
over loopback HTTP against the memory repository in serve mode:
(1) token creation secrecy + wrong-scope refusal, (2) revocation
with secret-free responses/logs, (3) session-bound/request/routine
token stamps and form restriction (fake-mode createObjective
port, since serve lifecycle lands separately), (4) legacy
normalization report + `original_bytes` + pre-activation
invisibility, (5) unsupported `action_class` (direct and
camelCase alias) blocking activation, then the `deploy` fix
promoting, (6) absent/null/documented enum values staging and
activating, (7) partial/duplicate/empty manifest refusals and an
invalid row blocking activation, (8) abort leaving every read
(including seeded active attempt/claim) unchanged plus state
guards, (9) a mixed legacy fixture with seeded active attempts
and claims activating atomically and idempotently with focus
diagnostics. Current run: 17 tests pass. The repair regressions
cover a `__proto__` leader key, Python float formatting in
`original_bytes`, and integral-valued float (`1.0`/`-0.0`/`1e2`)
plus arbitrary-precision int preservation through the HTTP
parser, typed-object harness bodies and the CLI client — in the
staged payload and activated records (unknown and known fields,
memory and SQLite), the CLI's printed output, fake-mode import
storage, and the Idempotency-Key body hash (a `1` → `1.0` twin
under one key is a 409 `payload_conflict`, never a cached replay).

`work.test.mjs` (NOT-1655) holds the scenarios ported from
`tests/test_work_view.py` read cases and the `getBoard`
projection: candidate/auto/client tiers, the blocked matrix,
misc goal-none rows, review-vs-returned (incl. idempotency-
and claim-linked results), due waits vs overdue tiers,
session scope, unknown/stale/fresh signals and client caps,
dealer links (incl. stale/missing dealer terminals staying
unknown so they cannot authorize dispatch), outstanding asks,
the context verdict, ranking
with focus/ties/auto-start, groups and stale flags, live
board ETag/signal/unlinked reads, and single-transaction
consistency under a mid-read write. Admission-write cases in
the Python suite stay with the stubbed lifecycle ticket.

`http.test.mjs` (NOT-1652) holds 12 focused loopback scenarios
replaying `test_quest_service.py` transport cases: (1) fake
state load + schema-invalid refusal, (2) scripted responses
across template/concrete/result/sub-action routes, consumed
once, scripted success replayed from the idempotency store,
(3) script queue validation, (4) request recording, (5) unknown
routes, (6) malformed bodies, (7) pagination/filtering + board
ETag, (8) scopes and form limits, (9) revoked access,
(10) session/immutable-field/stale-version refusals leaving
state unchanged, (11) idempotency replay/conflict with
independent-entity commits, (12) serve-mode rejection of fake
controls.

`suite-map.json` maps each Python suite to its Node entry point
and status (`ported` / `boundary` / `oracle`); the mapping is
asserted by scenario 10. The store suite is now `ported` to
`store.test.mjs` (NOT-1651, 10 scenarios): a synthetic pre-port
database is generated with the Python writer in the test only and
read back verbatim in Node (all tables, closed rows, event
cursors); Node writes survive restart and a Python reopen; the
conformance op script matches memory (results `version`
normalized, as documented above); mid-transaction and injected
commit failures roll back with single-commit retries; a future
schema version and a non-database file are refused without
touching rows; a v1-only file migrates in place; an online
backup taken over uncheckpointed WAL writes restores the same
revision; the real `serve --db` / `backup` CLI round-trips; and a
closed store surfaces `503 store_unavailable` until `reopen()`.

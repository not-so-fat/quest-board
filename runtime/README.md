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
    repository.mjs      repository interface + MemoryRepository + mergeObjectiveFields
    clock.mjs           PTClock / FixedClock (America/Los_Angeles)
    errors.mjs          ApiError wire shape, RegistryError
    cli.mjs             quest CLI dispatch + agent-result/1 --check validator
    harness.mjs         fixture loading, loopback service, CLI capture, case comparator
  test/
    contract.test.mjs   10 focused scenarios (see below)
    repository-conformance.test.mjs   ported conformance regression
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
  `412 version_conflict` → handler → store idempotency record on
  `<400`. Unknown route `404 not_found`; unhandled errors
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
- **Handlers** (`handlers.mjs`): implemented are the repository
  projection reads (`listGoals`, `listQuests`, `listObjectives`,
  `getObjective`, `getObjectiveContext`, `getAsks`, `getBoard`,
  `listClaims`, `getRunResult`, `listEvents`, `getWork`
  projection) and the rule-free writes ported from `FakeHandlers`
  (`createGoal`, `changeGoal`, `createQuest`, `updateQuest`,
  `setFocus`, `putSignal`, `putAutoStart`, `createToken`,
  `deleteToken`, `createImport`, `updateImport`, `getImport`,
  `activateImport`, `abortImport`). Stubbed with the frozen 501
  shape (`{code: not_implemented, message: "<op> is not
  implemented yet", field: null}`) and listed in
  `STUB_OPERATIONS`: all objective lifecycle/attempt operations,
  `submitResult`, `runEnd`, `recordObjective`, `closeQuest`, and
  all six routine operations. `getWork` here is the fake-mode
  projection; the serve work-view ranking/tier rules land with
  their port ticket.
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
before dispatch. Seeded fixture tokens are synthetic test
credentials only. The server binds loopback by default in both
bins and in the test harness.

## Running

```sh
node --test runtime/test/contract.test.mjs
node --test runtime/test/repository-conformance.test.mjs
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

`contract.test.mjs` holds 10 focused scenarios: (1) registry
enumeration/duplicate rejection, (2) two-leader fixture into
memory at seed revision 29 with leader isolation, (3) atomic
commit exposing one revision increment and ordered events,
(4) injected commit failure exposing neither writes nor events
nor revision, (5) OpenAPI walk + drift regression, (6) HTTP
contract cases vs the Python baseline, (7) CLI contract cases
(streams + exit codes), (8) comparator mutation sensitivity,
(9) every operation callable + stub 501 shape and boundary
ordering, (10) suite map + bin layout. `contract-cases.json`
was captured from the Python fake server under
`FixedClock(2026-01-15T12:00:00-08:00)`; HTTP cases compare
status, selected headers, and exact JSON or picked projections,
so a mutated status or a missing operation fails. Current run:
11 tests pass (10 contract scenarios + ported conformance).

`suite-map.json` maps each Python suite to its Node entry point
and status (`ported` / `boundary` / `oracle`); the mapping is
asserted by scenario 10.

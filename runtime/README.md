# Quest service Node runtime

See [ARCHITECTURE.md](../ARCHITECTURE.md) for boundaries, contracts, storage and deployment.

## Layout

```
runtime/
  package.json          scoped public @not-so-fat/quest-service, type=module, bin: quest / quest-service / quest-board
  bin/
    quest                     executable `quest` command (same entry as quest.mjs)
    quest.mjs           thin HTTP client CLI (exit 0/1/2 contract)
    quest-service.mjs   serve|fake|tick|backup server commands
    quest-board         board page server + validator (NOT-1660)
    quest-board.mjs     same entry point, .mjs spelling
  src/
    registry.mjs        operationId registry over the OpenAPI document
    handlers.mjs        per-operation handlers + explicit stub list
    lifecycle.mjs       serve objective lifecycle (NOT-1653) + insertRoutineObjective
    http.mjs            routing + cross-cutting boundary checks
    fake.mjs            /__fake/* controls, scripted responses, request recording, state loading
    repository.mjs      repository interface + MemoryRepository + mergeObjectiveFields
    import-staging.mjs  staged import normalization/report + objective import rows (NOT-1654)
    attempt.mjs         admission + attempt transitions (NOT-1656, work.py port)
    routines.mjs        scheduled routines: schedule/tick engine + handlers + ticker (NOT-1658)
    sqlite_repository.mjs node:sqlite adapter over the Python store schema (NOT-1651)
    clock.mjs           PTClock / FixedClock (America/Los_Angeles)
    errors.mjs          ApiError wire shape, RegistryError
    validation.mjs      OpenAPI request-schema validator (port of validation.py)
    client.mjs          QuestClient port of client.py (one method per operation)
    cli.mjs             quest CLI dispatch + agent-result/1 --check validator
    harness.mjs         fixture loading, loopback service, CLI capture, case comparator
    board-snapshot.mjs  quest-board-snapshot/1 validation, board adapt, scoped fetch
    board-journal.mjs   board response -> journal mockup data (marks, workers, order)
    board-render.mjs    journal page: the approved 2026-12-13 mockup markup + data
    board-server.mjs    board HTTP server: live fetch, legacy modes, actions
    board-cli.mjs       quest-board CLI: --version, serve, validate
    work.mjs            serve-mode read projections (work.py + getBoard)
    status-invariants.mjs NOT-1768 shared objective status invariant table (status_reviews)
    quest-lead.mjs      NOT-1689 Quest lead routing hint + takeover history
  openapi/               vendored quest-service.openapi.json (byte-identical to repo root)
  schema/                vendored agent-result-1.schema.json (byte-identical)
  fixtures/              vendored two-leaders.json fake seed (byte-identical)
  scripts/
    browser-perf.mjs    Chromium gate: 500-objective two-leader store, 5 cold loads < 2000 ms
  assets/
    board.css           the approved journal mockup's stylesheet
    board.js            the mockup's script (list, quest page, NEEDS YOU, answer)
    barlow-condensed-medium.ttf  journal font (SIL OFL 1.1, barlow-OFL.txt)
    favicon.svg         original journal favicon (agent-box PR #183, 503 bytes)
  test/
    contract.test.mjs   focused boundary/contract scenarios (see below)
    attempt.test.mjs    13 focused admission/attempt scenarios (NOT-1656)
    quest-owner.test.mjs  NOT-1689 Quest lead routing + main takeover, NOT-1924 board owner state/move action
    routine.test.mjs    8 focused routine-scheduler scenarios (NOT-1658)
    work.test.mjs       ported work-view/board scenarios (NOT-1655)
    http.test.mjs       NOT-1652 loopback transport replay (12 scenarios)
    state.test.mjs      NOT-1653 lifecycle scenarios (12)
    import.test.mjs     9 token/import scenarios plus repair regressions (NOT-1654)
    repository-conformance.test.mjs   ported conformance regression
    cli.test.mjs        NOT-1659 CLI/client replay (12 scenarios, fixture transport)
    view.test.mjs       board scenarios: ported test_board/test_live_board (NOT-1660)
    store.test.mjs      NOT-1651 node:sqlite store scenarios (10)
    contract-cases.json portable HTTP/CLI cases captured from Python
    parity.test.mjs     NOT-1661: all vendored tests/parity cases over Node HTTP + node:sqlite
    bundle.test.mjs     NOT-1661: clean-tree gate with Python/uv/Tack absent from PATH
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
  creation, kept as `_secret` in records, and revocation is a cleaned
  `{id, revoked: true}`. Leader ownership is a boundary
  rule in both modes: a quest's `goal_id`, a changed/updated goal or
  quest, and focus entries must belong to the leader in the path
  (cross-leader: `422 invalid_quest` / `404 not_found`, focus entries
  diagnosed in serve mode). Serve mode additionally enforces the
  `ServiceHandlers` goal/quest/focus rules (owner quote required,
  quest-update mutability, readable titles, focus diagnostics and
  history). Fake mode also implements the `FakeHandlers`
  `createObjective`/`updateObjective` ports (token-stamped session,
  created/updated events, merged-tier check). Serve mode implements
  the `ServiceHandlers` objective lifecycle in `lifecycle.mjs`
  (NOT-1653): `createObjective` in all forms (`new`, `child`,
  `leftover`, `routine` — duplicate routine ids
  hash-replay to the existing objective, re-exported as
  `insertRoutineObjective` for the routine port; `form=request` is
  retired (NOT-1928): every caller gets `422 unsupported_form`,
  nothing is stored, and request-scoped tokens create nothing.
  Pre-existing `form=request` objectives stay readable), `updateObjective`
  (merged-record revalidation, immutable-field and direct-close
  refusals, advisories), `addEvidence`, `answerObjective` (an answer
  clears the ask), `askObjective`, `reportObjective`,
  `holdObjective`/`resumeObjective` (owner words + source required
  to resume) and `handoverObjective`/`acceptObjective`, all
  leader-scoped (`404 not_found` cross-leader) inside one
  transaction so a refusal commits no writes. Serve mode also
  implements admission and attempt transitions from `attempt.mjs`
  (NOT-1656, work.py `ServeHandlers`): `claimObjective`,
  `createAttempt`, `acceptAttempt`, `uncertainAttempt`,
  `failAttempt`, `completeAttempt`, `reconcileAttempt`, with the
  shared `preflightCommon` and claim-release primitives
  (`releaseRunClaims`, `releaseClaimsForAttempt`, `purgeClaims`)
  exported for the settlement port. Settlement
  (`submitResult`, `runEnd`, `recordObjective`, `closeQuest`, and
  `gradeInterruptedAttempt` — pre-resume grading of one interrupted
  attempt by objective + attempt id, reusing the done-check tiers
  with exactly one durable grade per attempt) is implemented in
  `settle.mjs` and shared by both modes. Scheduled routines
  (`routines.mjs`, NOT-1658) are implemented in both modes with one
  handler, as in Python: `createRoutine` (canonical schedule forms
  — `daily HH:MM`, `HH:MM`, `weekly <day> HH:MM`, cron
  `M H * * <dow>` — IANA timezone validated via `Intl`, readable
  instructions, boolean `enabled`, the one-scheduler
  `scheduler_conflict` refusal, goal/quest rules and duplicate-id
  `409`, all inside one transaction), `listRoutines`,
  `pauseRoutine`/`resumeRoutine` (resume re-stamps `enabled_at`, so
  an occurrence missed while paused stays skipped),
  `fireRoutine` (manual, under a separate `manual-N` key that never
  consumes the scheduled slot) and `tickRoutines`/`tickAllLeaders`
  (only the most recent due instant at or before now fires, keyed
  by leader/routine/due instant in the firing ledger; dues before
  creation/last enable never fire; hosted-scheduler routines are
  skipped as `hosted_scheduler`). A firing goes through the shared
  `insertRoutineObjective` creator and commits the ordinary
  form=routine objective (`wake: true`), its instruction evidence,
  the firing-ledger row, the routine stamp and the one
  `routine.fired` wake event atomically.
  Fake mode implements the two
  objective writes above, stubs attempt operations, and stubs the
  lifecycle operations except its two objective writes.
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
  goal-less objectives. Objective status reviews (NOT-1768) are
  derived on every read from the one invariant table in
  `status-invariants.mjs` (contract: `docs/status-invariants.md`):
  the work view carries `status_reviews`, the asks view and board
  owner-request marks use the shared owner-request predicate, and
  board objective entries carry optional `status_reviews` codes. Board signal states are freshness-aware
  like the work reads: a missing, stale or unobserved signal
  reports `unknown` instead of its stored state. Each serve read runs over one atomic
  snapshot (`captureReadSnapshot` inside `repo.atomic`): the
  revision and every collection are captured first and all
  computation runs over those records, so a concurrent write
  cannot mix revisions into a response and a fresh signal
  changes the next read. `quest_close` rows are computed from
  the same snapshot in serve mode.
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
- **Settlement leftovers and queued Dealer passes (NOT-1917,
  NOT-1774)**:
  recording a result creates **no objectives** from its leftovers
  or from flagged scratch paths (pending at run-end or current at
  record) — the leader promotes a leftover selectively by creating
  an objective explicitly. The stored result stays intact, and the
  `objective.recorded` event, the recorded evidence lines, the
  record response (`leftovers`/`scratch_flagged`, with
  `children`/`created_children` always empty) and
  `extra.last_record` carry each leftover's readable title and
  reason plus the unkept scratch paths, so nothing is lost and no
  work is created. Leftover validation is unchanged (a non-list
  `leftovers`, or an unlinked leftover without a title, refuses
  the whole record), and pre-existing objectives — including
  leftover entries that name an existing objective by `link` —
  are never restamped or recreated. A done result may also report
  Dealer passes that are already queued but not yet bound to a
  tracker, through the structured `dealer_queue` field only:

  ```json
  {
    "schema": "agent-result/1",
    "run": "rrun-bd1a730c505db4c09dbd6d60060d9b58",
    "status": "complete",
    "summary": "Status invariants recorded",
    "ledger": "personal/2026-12-29-status-invariants-design",
    "outcome": "done",
    "leftovers": [
      { "title": "NOT-1768 status reviews", "link": "personal/OQ2-1768-child" },
      { "title": "NOT-1769 write validation", "link": "personal/OQ2-1769-child" },
      { "title": "NOT-1770 display reviews", "link": "personal/OQ2-1770-child" }
    ],
    "dealer_queue": {
      "queued": [
        "208b4f6e-0d24-439c-a25e-c26af7005db5",
        "d058378e-751f-4ccb-83ae-f7eaafe7adf8",
        "d61d9716-0636-4b7d-86b4-47205053b330"
      ],
      "assignments": [
        { "dealer_run": "208b4f6e-0d24-439c-a25e-c26af7005db5", "objective_id": "personal/OQ2-1768-child" },
        { "dealer_run": "d058378e-751f-4ccb-83ae-f7eaafe7adf8", "objective_id": "personal/OQ2-1769-child" },
        { "dealer_run": "d61d9716-0636-4b7d-86b4-47205053b330", "objective_id": "personal/OQ2-1770-child" }
      ]
    }
  }
  ```

  `queued` lists the Dealer run UUIDs already queued (one per
  pass); each `assignments` entry maps one queued UUID explicitly
  to the open waiting objective that will carry it as its
  structured `dealer_issue` link. Settlement sets the target's
  `dealer_issue` to the UUID and its status to `waiting`
  (`waiting_on: other`; a pre-existing target keeps its own
  lead/session/raised_in). An assignment target must already
  exist: an existing objective named by a leftover `link` of the
  recorded result or an existing linked child of the recorded
  parent — an assignment to a not-yet-created leftover id is
  dangling and refuses, and an unrelated objective cannot be bound.
  Assignments are resolved before any
  write: a non-UUID `dealer_run` (a Linear key is not a UUID),
  a duplicate run or objective, a run absent from `queued`, an
  unresolvable, closed or cross-leader target, a target that is
  not such a leftover or linked child, a target already
  carrying a different link, or a UUID already linked elsewhere
  refuses the whole record with `422 result_invalid` and no
  partial settlement — the same validation runs when the result
  is stored. When the reported queue has no complete mapping
  (including the summary-only case: `queued` without
  `assignments`, or a summary that explicitly reports the queued
  Dealer passes — queue-report language such as "Queued Dealer
  passes:" with the UUIDs in that report — with no structured
  `dealer_queue` at all), the parent stays open (`waiting`/`other`)
  with `extra.dealer_queue` recording the queued IDs, the
  outstanding (unmapped) IDs and a `dealer_queue_unmapped`
  reconciliation reason, plus one reconciliation evidence line;
  it may close only once every queued UUID is mapped, and no
  terminal status (`done` or `canceled`, requested or derived)
  settles while outstanding IDs remain — including on a later
  record that carries no stored result reporting the queue,
  where the persisted outstanding IDs still block the close.
  Only UUIDs inside the queue-report sentence itself count —
  a queue-report sentence naming no UUID reports no queue, even
  if an unrelated UUID appears in another sentence. A persisted
  outstanding UUID resolves only against an open tracker for
  that parent (an open linked child carrying the link, or a
  persisted assignment target still open with the link); a
  `dealer_issue` link on an unrelated or closed objective
  resolves nothing.
  UUIDs merely mentioned in prose without queue-report language
  bind nothing and a result with no reported queue settles
  exactly as before — a destination is never inferred from
  text order. Record replay is idempotent: no
  duplicate links or evidence lines, and no objectives are created.

## Security constraints carried to Node

Bearer secrets are kept as `_secret` in records and stripped from
every response record (`clean()`), token lookup rejects revoked
tokens, write tokens without a session cannot drive objective
transitions, and body-supplied `session`/`raised_in` are refused
before dispatch. Fake request recording stores
`Bearer <redacted>`, never a secret. Seeded fixture tokens are
synthetic test credentials only. The server binds loopback by
default in both bins and in the test harness; fake controls
exist only in fake mode.

## Board

`bin/quest-board` serves the approved quest journal (the
2026-12-13 mockup, rev 3) directly from the live quest service. The
page is the mockup's markup, stylesheet, script and font; only its
embedded snapshot is replaced, by a journal model built from the one
`GET /v1/leaders/{leader}/board` response (`board-journal.mjs`): goal
banners with colour squares, `! NEEDS YOU (n)` cycling to the next
written ask, the active quests (marks: `!` waits on the owner with an
ask, filled ◁ a run is underway, hollow ◁ an agent picks it up next,
none waiting), MISCELLANEOUS, a collapsed COMPLETED, and the selected
quest's goal, title, two short summary lines and objective rows (mark, label, who
acts; done objectives dimmed with ◆ in the finished list). The summary
lines come from snapshot fields the response already carries: `Why:`
plus the quest's `why` (else its older `summary` with no prefix, else
`Why: not recorded`), then `By <by>` (else `No date`) with
`Done when: <done_when>` (else `Done when: not recorded`) — the date
leads its line so it is never cut. Each line is one visual line on
desktop and at most two at 760px and narrower; a cut line shows its
full text on click or keyboard activation and in its `title`.
Miscellaneous keeps its current text and carries no count, date or
finish line. Under the open objectives a quest with finished work
shows a closed `Completed (N)` disclosure, where N is every
objective of that quest with status `done` in the snapshot (canceled
excluded, so the count is real, not the old five-row cap): one click
or key press opens all N finished objectives newest first in place,
in the same dimmed row style, with no `--tack` needed and no page
change. The capped `tasks` list the Tack views read is unchanged;
the journal's full finished list rides beside it as
`completed_tasks` with its `completed_count`. Screenshot evidence
for this surface is captured in CI by
`scripts/journal-screenshots.mjs` (1440x900 and 390x844, disclosure
closed and open).
Quest rows also carry the owner chat the Quest's wakes go to
(NOT-1924): `[marker] Quest title · chat A (unknown) [goal swatch]`
-- a running owner is named plainly, an ended or unknown owner is
flagged in words and style so a scan shows a stale owner, and an
unowned Quest carries no suffix. Selecting a Quest shows the owner
(and its Sessions state) above its Objectives; legacy snapshots
without the additive `lead`/`lead_state` fields render as unowned
or, with a lead but no state, unknown. No
evidence, run logs, timestamps or raw IDs reach the page. An expanded
ask offers an answer box that posts the unchanged `POST /actions`
envelope; a successful write reloads. Sessions stay listed, collapsed
below the journal. No Python, no snapshot command in live mode. The
legacy snapshot-command mode remains isolated for the pre-cutover path
and renders the same journal from its snapshot document.

- **Live mode** (`--quest-url` + `--leader`, exactly one source):
  in the single-leader journal, each page or snapshot load makes one
  scoped `GET /v1/leaders/{leader}/board` fetch against the quest
  service — no files, no build, no cache, no subprocess. A board
  change is visible on the next load; `Cache-Control: no-store`
  and `ETag: "<revision>"` mirror the Python server. Transport
  failure, timeout (`--quest-timeout`, seconds), non-200,
  malformed JSON, or a malformed/partial board answers an
  explicit `502` (`quest board unavailable: ...`) — never a stale
  or empty success — and the next healthy load recovers. The
  bearer token (`--quest-token`, `$QUEST_SERVICE_TOKEN`, or
  `--quest-token-file` / `$QUEST_SERVICE_TOKEN_FILE`) is sent
  only to the quest service and never rendered or logged.
- **Legacy mode** (`--snapshot-cmd`, isolated): the pre-cutover
  command source, run per request as in Python; it can never be
  combined with `--quest-url`. `validate <path>` checks a
  snapshot file offline (`ok` / `invalid snapshot: ...`, exit
  0/1) and `--version` prints the package version.
- **Actions**: `POST /actions/<name>` keeps the Python envelope
  (`{action, snapshot_schema, payload}` on the action command's
  stdin, 10s timeout), refusals (bad name `404`, unsupported action without a command
  `501`, bad body `400`), and `502` behavior for failing,
  non-JSON, or timed-out commands. Asset URLs, HTML escaping,
  and auth boundaries match the Python server and are compared
  against stub upstreams/commands in `test/view.test.mjs`.
  The optional Move to a new chat action (NOT-1924) uses the same
  bridge under the name `move-to-new-chat`: the journal renders
  its button beside the owner in the selected Quest detail only
  when an action command is configured (the page model then
  carries `move_to_new_chat: true`); without one the button is
  absent and a direct valid post answers the definitive `501`.
  The payload is the selected Quest's scoped identity --
  `{leader, goal_id, quest_id, lead}` -- and the server rejects
  an invalid scope before dispatch (a leader outside the
  configured grants, a missing goal/quest, a goal or quest naming
  another leader, or a quest outside its goal: `403`/`422`,
  definitive, handler never runs). A `goal`/`quest` alias that
  conflicts with the canonical `goal_id`/`quest_id` is likewise
  refused (`422`, definitive) before dispatch, and matching
  aliases are stripped, so the handler receives only the
  validated canonical identity. Prefix agreement is not
  enough: the server resolves the submitted leader, goal and
  Quest against the scoped snapshot it serves for that leader
  (in snapshot-command mode, the snapshot's own leader), so a
  nonexistent Quest under a real goal, bare IDs, or an arbitrary
  leader with internally consistent IDs are refused (`403`/`422`,
  definitive) and never reach the action command; a snapshot
  that cannot be loaded refuses the same way (`502`) rather than
  dispatching unverified. The action handler owns
  creating the new chat and re-pointing the Quest lead; the board
  only forwards the envelope, so no chat is launched and no
  ownership changes in the renderer. The existing fixtures in
  `tests/fixtures/action-cmd.sh` style remain the handler shape.
- The service `fake` mode now also carries the `/__fake/*`
  control API (`state` PUT/DELETE, `script` POST with documented-
  status/schema validation, `requests` GET with redacted
  authorization), ported from `http_api.py`, so
  `tests/live-board.test.mjs` runs entirely on Node bins.

## Running

```sh
node --test runtime/test/contract.test.mjs
node --test runtime/test/work.test.mjs
node --test runtime/test/http.test.mjs
node --test runtime/test/repository-conformance.test.mjs
node --test runtime/test/state.test.mjs
node --test runtime/test/import.test.mjs
node --test runtime/test/cli.test.mjs
node --test runtime/test/attempt.test.mjs
node --test runtime/test/view.test.mjs
node --test tests/live-board.test.mjs
node --test runtime/test/store.test.mjs
node --test runtime/test/routine.test.mjs
# or: cd runtime && npm test

node runtime/bin/quest-service.mjs fake --port 8765   # seeds two-leaders
node runtime/bin/quest-service.mjs serve --db quest-service.db --port 1913
node runtime/bin/quest-service.mjs serve --db quest-service.db --port 1913 --routine-tick-interval 60
node runtime/bin/quest-service.mjs backup --db quest-service.db --out backup.db
node runtime/bin/quest-service.mjs tick --db quest-service.db   # one-shot scheduled tick
node runtime/bin/quest.mjs goals list --leader mara --token qs-fixture-mara-read
printf '{"schema":"agent-result/1","run":"r1","status":"complete","summary":"ok"}' \
  | node runtime/bin/quest.mjs result submit --check

node runtime/bin/quest-board serve --quest-url http://127.0.0.1:8765 \
  --leader mara --quest-token qs-fixture-mara-read --port 8766
node runtime/bin/quest-board validate tests/fixtures/snapshot.json
```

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
13 contract tests + 1 ported conformance test pass.

`state.test.mjs` holds the 12 NOT-1653 focused scenarios replaying
`test_quest_service_store.py` lifecycle cases against the serve
handlers (create forms, refusal tables with revision-unchanged
checks, merged-record/proposal/merged-tier rules, evidence/answer,
hold/resume, handover/accept with allowed and refused actors,
goal/quest/focus owner rules, unmet-dependency creation, and the
exported `insertRoutineObjective`). A differential replay of a
17-step sequence against the Python serve server matched status,
body, persisted fields and event order exactly.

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
diagnostics. Current run: 22 tests pass. The repair regressions
cover a `__proto__` leader key, Python float formatting in
`original_bytes`, and integral-valued float (`1.0`/`-0.0`/`1e2`)
plus arbitrary-precision int preservation through the HTTP
parser, typed-object harness bodies and the CLI client — in the
staged payload and activated records (unknown and known fields,
memory and SQLite), the CLI's printed output, fake-mode import
storage, and the Idempotency-Key body hash (a `1` → `1.0` twin
under one key is a 409 `payload_conflict`, never a cached replay),
and big-int goal priorities keeping their Python work ordering
(test 20: `9007199254740993` ranks after a `10000` priority, not at
the `9999` invalid fallback) and passing board-snapshot validation
(test 21), and the live board fetch parsing the raw service
response losslessly so the priority survives the fetch path
exactly (test 22).

`attempt.test.mjs` holds 13 focused NOT-1656 scenarios ported from
`tests/test_work_view.py` admission/attempt cases: automatic and
manual all-keys claims, foreign-session (incl. title-overlap)
refusals, dependency/hold/wait refusals with no partial writes,
auto-start stop and missing-capacity refusals, a concurrent
cross-leader race on a shared key (one winner holds all its keys,
the loser holds none and created no attempt), uncertain →
reconciled run association with replay/conflict checks and no
double-claim on retry, fail/complete terminal releases of exactly
their own keys, accepted claims never expiring by time while
unaccepted attempts expire failed after 3600s, and item-close plus
the shared `releaseRunClaims` settlement primitive freeing only
the correct keys, and attempt transitions scoped to the path
leader (a foreign leader's token gets 404 and cannot fail or
release another leader's attempt), and automatic admission
checking a caller-requested `body.key` against live claims,
declared-only holders, accepted attempts, and non-string keys
before writing any claim, and the manual claim path refusing
live-claimed requested/declared keys under string-normalized
comparison (numeric recorded key vs string request and vice
versa), re-checked inside the claim's atomic commit.

Each Objective can carry a plain `lead` label. Set or clear it with
the Objective update and `If-Match` (409 on stale version). A nonempty
Quest lead routes first across work reads and attempt routing
(NOT-1919), including a leftover follow-up the leader promotes
explicitly after record (NOT-1917: record itself creates no
follow-up objectives): work and attempts choose the Quest
lead ahead of any Objective lead, a confirmed-ended Quest lead falls
back to main (never to the Objective lead), and an unknown Quest lead
stays queued to that lead. Empty or lead-less Quest leads and `misc`
keep the previous fallbacks — a live Objective lead, then main for a
present-but-empty/dead owner. Changing the Quest lead (conditional
`If-Match` write on the Quest) moves the next route without rewriting
Objectives; ownership only selects delivery and display. Dispatch is
not gated by that route (NOT-1984): any chat of the leader may claim
or prepare (`/attempts`) any Objective of that leader under its write
credential — `lead`, the Objective's `session` and main status never
refuse a dispatch (unresolved attempts, key claims and in-flight runs
still prevent a second launch). Tests
`quest_lead_overrides_objective_lead` and
`ended_quest_lead_falls_to_main_despite_live_objective_lead` cover the
two overrides, and work test 22 / settle test 23 (NOT-1919) cover
misc, empty, ended and unknown leads end to end.

`quest-owner.test.mjs` (NOT-1689, plus NOT-1924 board scenarios at
the end) holds 7 routing scenarios: (1) two lead
writes raced at one Quest version through the repository conditional
write — one succeeds, the other is `409 version_conflict`, a reread
and change succeeds, both successful labels are preserved in Quest
history and a foreign leader is rejected without mutation; (2) a
mid-run switch between live leads — `/work` selects only the current
lead, holds and their claims are unchanged, and main gets no
duplicate work or second launch; (3–4)
`ended_lead_main_starts_work` / `empty_lead_main_starts_work` — for
each routing case independently, the next run end, Dealer return and
eligible Objective each reach the leader's main session through
`/work` and the attempt/settle handlers with no chat opened, main
dispatches/records exactly once and Quest history logs the takeover
even though the `lead` label stays unchanged (main may then set
itself as lead); (5) pending run-end/Dealer sources survive `/work`
reads, a reopened SQLite store and an injected failed record, and
replaying each source twice records one entry per source and wakes
the dependent Objective exactly once, on memory and SQLite alike.
The NOT-1924 scenarios then cover the board snapshot: (6) the
additive `lead`/`lead_state` per Quest for running, ended, unknown,
unowned, legacy `extra.lead` and stale sessions, recovering on the
next read when a session signal changes; (7) legacy/partial/bogus
snapshot validation; (8) the journal model over legacy and partial
snapshots with asks intact; (9) the row sketch, distinct
ended/unknown flags and move wiring in the journal assets; (10) the
move action end to end through a stub action command -- absent
(`501`) by default, dispatching only the selected Quest when the
bridge is configured, and rejecting invalid scopes before dispatch.

`routine.test.mjs` (NOT-1658) holds 8 focused scenarios porting
`tests/test_routine_scheduler.py`: (1) create/list/pause/resume
round-trip via client and the spawned CLI, leader-scoped with
`<leader>/`-prefixed ids; (2) refusals — bad schedule/timezone/
instructions, the one-scheduler `scheduler_conflict`, duplicate
`409`, goal/quest rules — persisting nothing; (3) due tick:
nothing before 06:00 local, exactly one ordinary form=routine
objective (one wake event, one instruction evidence row, one
firing-ledger record) at 06:00 PST keyed
`mara/morning-check@2026-01-15T14:00:00+00:00`, retry fires none;
(4) manual fire under separate `manual-N` keys never consumes the
scheduled slot, and hosted-scheduler routines are tick-skipped
(`hosted_scheduler`) and cannot be locally resumed; (5) timezone
boundaries compared with the Python scheduler — the PST→PDT shift
(06:00 local = 13:00 UTC in July), an Asia/Tokyo 06:00 due at
21:00 UTC, missed ticks collapsing to the latest occurrence only,
no occurrence before creation, and a paused occurrence staying
skipped after resume; (6) weekly and cron weekday forms plus the
parser refusals; (7) restart on persisted `node:sqlite` state
repeating the same firing creates nothing — exactly one ordinary
objective, one firing record and one wake survive, and the
post-resume next day fires distinctly (the Python scenario's
grading half rides on the settlement port, not this one); (8) the
tick-interval hook: a disabled interval creates none (in-process
and in spawned `serve` bins, with no Tack connection) while the
endpoint still works, and a positive interval fires the due
routine exactly once. Current run: 8 tests pass.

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
consistency under a mid-read write.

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
output). Current run: 12 tests pass.

`view.test.mjs` (NOT-1660) holds 12 focused board scenarios
porting `tests/test_board.py` and `tests/test_live_board.py`:
(1) snapshot validation with Python refusal messages,
(2) rendering/groups/escaping/asset URLs, (3) board adapt
vocabulary, (4) legacy server incl. exact asset bytes,
(5) action envelope + refusals, (6) action command failure
modes vs stub scripts, (7) broken legacy snapshot 502 +
recovery, (8) live stub: exactly one scoped fetch per load,
immediate change, token server-side, (9) live timeout /
malformed / partial / HTTP-error 502s and recovery,
(10) spawned Node fake + board bins end to end, (11) CLI
version/validate/serve source rules, (12) spawned legacy bin.
`tests/live-board.test.mjs` adds the 150-objective timing table
and revision-agreement checks over the spawned Node bins.
Current run: view 12 pass; live-board 4 pass.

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

## Bundle gate (NOT-1661)

See [deployment](../ARCHITECTURE.md#deploy) for packaging.

- `test/bundle.test.mjs` copies `runtime/` alone, removes
  Python/uv/Tack from PATH (only a node symlink remains),
  starts both servers from the clean tree, exercises quest
  write/read, fake, restart, backup, tick and board reload,
  and traces descendants asserting zero Python processes.
- `test/parity.test.mjs` replays every vendored
  `tests/parity/cases` case against real Node HTTP over
  `node:sqlite` (`src/parity-replay.mjs`, port of
  `tests/parity/replay.py`) with the unchanged mapping,
  coverage and empty accepted-differences; a deliberately
  changed expected result fails by name. For R04 creation without
  a caller chat, HF-1 permits an unlabeled Objective. Node checks
  the same input against `test/R04-unlabeled-new.then.json` while
  Python retains the legacy refusal.
- `scripts/browser-perf.mjs` is the Chromium gate (CI:
  `.github/workflows/quest-runtime.yml`, a separate workflow;
  the root npm wrapper, root CI and publication files are
  untouched): seeded two-leader store of 500 objectives,
  five cold navigation-to-visible-populated-board times each
  below 2000 ms against both `serve` and `fake` targets, a
  write visible on the next reload, timings JSON + screenshot.

## Install checks

`bash tests/tagged-install.sh` gates the
candidate: clean Node 22 install of the packed tarball, SHA-256
digest verification with tamper rejection, the owner-data scan on
the archive, all three CLI versions equal to the tag, installed
`serve` loopback-only with no default token, and the NOT-1629
scheduled-routine regression through the installed service showing
exactly one firing.

### SQLite reads and replay retention

The Node SQLite service keeps immutable projection rows in memory. Local
writes replace the affected row or invalidate its collection, rollback
discards snapshots, and SQLite data_version detects other writers. The
HTTP layer retains one validated board and one objective list, keyed by
leader, query and store state. Serve prepares these two responses for the
leader with the most objectives before listening. Authorization runs on every request. Board
generation time advances on hits and a signal crossing its freshness
window forces a refresh. Work remains caller- and clock-specific.

SQLite Idempotency-Key replay and payload conflict detection last 24 hours
from the successful write. Retrying a write after that window can execute
it again. Use durable entity, result, firing and attempt records for
longer-lived reconciliation. The auxiliary replay_expiry index gives
legacy undated records one full window on first open. It also tracks
writes by older clients without changing the shared v3 record format.
Expired rows are ignored on lookup, drained in batches on subsequent
writes and swept before serve starts. Startup runs VACUUM when over a
quarter of the pages and more than 1024 pages are free. No timer polls
an idle store.

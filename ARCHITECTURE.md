# quest-board architecture

Reviewed: 2026-12-30 at 0191ad0

Changes to **Owns** or **Does not own** require the repository owner’s
approval. The leader decides changes to every other section.

## Purpose

Leaders track work from Goal → Quest → Objective → run in the quest service.
The board lets people see progress and respond to requests for input.
The board page and quest service share one repository and this architecture document.
The [quest model](docs/quest-model.md) is the agreed design for quests, objectives and
completion, and it lists what the service does not do yet.

## Owns

**Quest service**

- Stores goals, quests, focus, objectives, evidence, asks, answers and handovers.
  Enforces leader scope, session attribution and allowed state transitions.
- Decides admission and records claims, attempts, run results, grades and closure.
  Derives work queues, [status reviews](docs/status-invariants.md) and board views
  from a consistent revision of the store.
- Manages access tokens, import staging, signals, auto-start settings, events,
  entity versions and write replay.
- Runs the HTTP API on loopback (serve port 1913, fake port 8765 by default).
  The optional routine timer and one-shot tick create objectives for due local
  routines and record firings to prevent duplicates.

**Board page**

- Runs the board HTTP server on loopback port 8765 by default. Validates snapshots,
  renders HTML and assets, and serves the current snapshot as JSON.
- Selects configured leader scopes for live reads or runs a supplied snapshot
  command. Routes actions to a configured command. The Node server also supports
  direct service requests for task creation and routine management.
- Renders the Tack route views (board, routines, tools). Tools readiness
  (`tack.tools.v1`) derives server-side from the snapshot's signals; the
  snapshot projects only whitelisted client-cap/session signal body fields
  for it, and disconnect/reconnect write through the owner's signals API
  with the scoped grant's token after a server-side state check.
  Knowledge (`tack.knowledge.v1`) derives server-side per grant from the
  snapshot, objective contexts and stored run results; uploading a local
  file registers only its name/size on the chosen objective through the
  owner's objective update (grant token, client Idempotency-Key,
  If-Match version) — file content never reaches the snapshot.

## Does not own

- No worker execution or management of worker processes. Recording an attempt
  or a result does not run the work.
- No firing of routines marked for hosted scheduling.
- No independent work database or lifecycle decisions in the page.
- No implementation of operator-supplied snapshot or action commands.
- No browser sign-in or protection for a publicly exposed board.

## Contracts

A module names another module only in its **Uses** table.
Only `agent-box` knows the internals of two modules.

Provides

| id | kind | definition | version |
| --- | --- | --- | --- |
| Quest service | HTTP | [OpenAPI](openapi/quest-service.openapi.json): a `done` record is never refused because of its done check; it closes, stores its grade, and the record response carries a plain `warning` — "checked and false" for a graded `unmet`, "not checked: <why>" for `ungraded`/`invalid`/`missing`; `pass` grades and Dealer-linked closes carry no warning; wait and merged-link problems (`ask_required`, `ask_needs_owner_wait`, `check_by_required`, `stale_ask`, `merged_check_unresolvable`) likewise warn by name in the write response `warnings` (folded into the record `warning`) and in the work view `warnings`, without refusing answers, closes or cancels — only `dependency_invalid`, invalid bodies, scope violations, version conflicts and `dealer_issue_outstanding` refuse; a persisted outstanding Dealer issue (`extra.dealer_queue.outstanding`) with a terminal `dealer-issue` signal (done, merged, closed or another terminal run state) is finished and drops out of outstanding with a finished reason so the requested `done`/`canceled` applies, while an explicit `done`/`canceled` against a still-live or signal-less persisted UUID refuses `409 dealer_issue_outstanding` naming each blocking UUID and why and stores nothing (records asking for no closing status keep the parent waiting with outstanding kept); `GET /v1/leaders/{l}/work` also carries read-only `finished_open` rows (finished-but-open objectives and quests, see [status invariants](docs/status-invariants.md)) that never refuse or delay a write; run settlement (run-end, record, interrupted grading, routine tick) never moves a `done`/`canceled` objective — a late, lost or repeated end returns it unchanged (a closed-objective record echoes the closing record's `recorded_source`/`leftovers`/`scratch_flagged` and writes no `objective.recorded` event) and attempt cost still stores once, so only an explicit update reopens closed work; recording a result creates no objectives from its leftovers or flagged scratch — readable leftover titles/reasons and unkept scratch paths ride the record event/evidence/response for selective leader promotion, and explicit Dealer assignments bind only pre-existing objectives; `form=request` creation is retired — every caller (request-scoped tokens included, which now create nothing) gets `422 unsupported_form` and nothing is stored, while pre-existing `form=request` objectives stay readable with no migration. A quest also records its `why` beside `done_when`/`by`, the owner's recorded yes (`owner_yes`, a notice in the work view's `missing_owner_yes` and never a gate on work), one link-and-position line per open stance (`stances`, stance text staying in the knowledge store), and a pause (`state: paused` with `pause_reason`, excluded from candidates and `finished_open` until resumed) beside its two close outcomes (`done` with evidence, `dropped` with the owner-agreed reason — open objectives untouched and rowed `quest_closed` on `finished_open`), with owner-word reopening through the quest update; dispatch (`POST .../claim`, `POST .../attempts`) is gated only by the leader write credential — any chat of that leader may dispatch any of its Objectives, and `lead`/`session` only route `/work` and wakes (NOT-1984) | 1.0.0 |
| agent-result/1 | JSON | [Run result](schema/agent-result-1.schema.json) | 1 |
| quest-board-snapshot/1 | JSON | [Board snapshot](schema/quest-board-snapshot-1.schema.json): objective and quest entries carry `cost` (`usd` null when no run has a known cost, plus known/unknown run counts) summed from attempt costs recorded at run-end; quest entries also carry the additive owner fields `lead` (the Quest lead chat label, null when unowned) and `lead_state` (`running`/`ended`/`unknown` from Sessions, null when unowned; absent on legacy snapshots, NOT-1924) | 1 |
| quest | CLI | [Client commands](runtime/src/cli.mjs) | runtime 0.2.0 |
| quest-service | CLI | [Server commands](runtime/bin/quest-service.mjs) | runtime 0.2.0 |
| quest-board | CLI | [Node](runtime/src/board-cli.mjs), [Python](src/quest_board/cli.py) | runtime 0.2.0, npm renderer 0.1.1 |
| Board page and actions | HTTP | [Node routes](runtime/src/board-server.mjs): `/tack`, `/journal`, `/snapshot.json`, `/routines`, `/goal`, `/objective`, `/knowledge`, `/review`, `/actions/*`. The journal flags inactive Quest owners on Quest rows and in the selected detail (`lead_state` ended/unknown shown distinctly); the optional Move to a new chat action (`POST /actions/move-to-new-chat`, NOT-1924) renders beside the owner in the selected detail only when an action command is configured, posts the scoped `{leader, goal_id, quest_id, lead}` identity through the same bridge (invalid scope or a conflicting `goal`/`quest` alias rejected before dispatch, aliases stripped so only the validated canonical identity is forwarded), and stays hidden without support — the action handler owns creating the chat, never the renderer; the selected Quest detail also shows two short lines from snapshot fields already carried (`why`, else the older `summary`, else `Why: not recorded`; then `By <by>`/`No date` and `Done when: <done_when>`/`Done when: not recorded`, each cut to one line on desktop and two at 760px or narrower with its full text on activation and in `title`, Miscellaneous exempt) and a closed `Completed (N)` disclosure under the open objectives, where N is the quest's full count of `done` objectives (canceled excluded) and one click or key press opens every finished objective newest first in place, without `--tack` — the capped `tasks` beside it stay unchanged for the Tack views | runtime 0.2.0 |
| tack.goal.v1 | HTTP | [Goal page](runtime/src/board-server.mjs): public `GET /goal?leader=&goal=<leader>::<id>&quest=<leader>::<id>` next to the Board. One scoped server-side snapshot read per configured grant (bare IDs work on a single-leader board, with a goal chooser for quest-only links matching multiple goals; snapshot-command mode rejects a selection or `?leader=` filter naming a leader other than the snapshot's leader before rendering); the page shows Owner/Why/Measure (the goal's stored `done_when`, explicit when unrecorded)/Limits/Progress, the goal's quests in snapshot order with Done-when lines, and Objective/Check/State/Runs rows built from the full scoped snapshot (done goals and every non-canceled objective included, so rows agree with progress counts). A requested quest is the only focused section. Responses carry `X-Tack-Goal: tack.goal.v1` (beside `X-Tack-Contract`, and `X-Tack-Scope` on multi-grant boards), `Cache-Control: no-store`, and the `tack-goal` meta/`data-tack-goal` markers. New objective posts in context only inside a configured grant, through the existing scoped `/actions/create` write with that leader's own credentials server-side; a leader with no grant gets an explicit unavailable page with no form and no other scope's data. | runtime 0.2.0 |
| tack.run.v1 | HTTP | [Objective inspector](runtime/src/board-server.mjs): public `GET /objective?leader=&objective=<leader>::<id>&run=<run>` next to the Goal page. Resolves to one configured grant server-side (bare objective IDs resolve uniquely against that grant's board snapshot; snapshot-command mode renders the brief with run history explicitly unavailable). Reads are the owner's scoped `GET /v1/leaders/{l}/objectives/{id}/context` (attempts, evidence, grades, claims) plus `GET /v1/runs/{run}/result` for the selected run, each with that leader's own grant token; records naming another leader, and stored results recorded for another objective (`ledger`, compared by the service's rule in `session-label.mjs` — qualified `<leader>/<id>` or bare `<id>` both name this objective) or run, are refused as unavailable and never rendered. The page shows breadcrumbs (Board › goal › quest › objective, or Misc), status derived through the board/journal status rules (a superseded or unverifiable stored ask never reads Needs-you, and a planned objective reads Planned, exactly as on the Board) and the selected run's decision, run tabs keyed by recorded run ID, brief, result, passed/failed check, evidence recorded for that run (linked only by recorded run/attempt fields, never by prose mentions in an event body), the recorded timeline and execution details (run, attempt, kind, state, account/session, duration from attempt timestamps, cited sources and skill version linked by recorded ID to the evidence/run record that recorded them). Evidence not naming the run stays in a separate objective-evidence history. No runs, a waiting attempt and a missing result are explicit states with retry; nothing is fabricated. Responses carry `X-Tack-Run: tack.run.v1` (beside `X-Tack-Contract`, and `X-Tack-Scope` on multi-grant boards), `Cache-Control: no-store`, and the `tack-run` meta/`data-tack-run` markers. | runtime 0.2.0 |
| tack.knowledge.v1 | HTTP | [Knowledge page](runtime/src/board-server.mjs): public `GET /knowledge?leader=&run=<leader>::<run>` next to the Board, plus `POST /knowledge/ingest`. One scoped server-side read per configured grant with that leader's own token (board snapshot, every in-scope objective context, stored run results); the page shows Sources (uploaded local files plus recorded cited sources), Items most cited (distinct citing runs per source), and What a run cited with run tabs — a run's citations are only the sources its attempt, run-linked evidence and stored result record (the objective inspector's recorded fields), so only the citing run shows a reference and prose mentions never link one. Uploading a local file registers only its name and size under the chosen objective through the owner's objective update with the grant token, the client's Idempotency-Key and the current version (If-Match, enforced by the owner inside the update transaction for any presented expectation so a lost race can never overwrite a concurrent registration; the board re-reads the objective and retries a `version_conflict` against the fresh uploaded-sources array); a definitive refusal retries explicitly, an ambiguous outcome locks to a Check-status reload, and an already-registered name replays without writing — counts derive from committed reads, so failed or replayed ingests cannot inflate them. Partial reads are explicit per leader, foreign scopes render unavailable with no other leader's sources, and snapshot-command mode shows uploaded sources with run citations explicitly unavailable. Responses carry `X-Tack-Knowledge: tack.knowledge.v1` (beside `X-Tack-Contract`, and `X-Tack-Scope` on scoped boards), `Cache-Control: no-store`, and the `tack-knowledge` meta/`data-tack-knowledge` markers. | runtime 0.2.0 |
| tack.review.v1 | HTTP | [Review page](runtime/src/board-server.mjs): public `GET /review?leader=<scope>` beside Stuck and Finished, plus `POST /review/answer`. One scoped server-side board read per configured grant (snapshot-command mode reads the one snapshot, writes unavailable there, and a `?leader=` filter naming a leader other than the snapshot's leader gets the explicit unavailable state, mirroring the Goal page; snapshot-mode Finished items show their evidence absence explicitly, since no objective-context reads exist there); Needs-you items first (answer/change/defer in a closed in-place form), Stuck with its board-derived reason and a refresh retry, Finished with check evidence read for every rendered item from the owner's scoped objective-context read (every recorded evidence/grade line is shown, never a silent partial slice; a failed evidence read is explicit per item). Decisions write through the owner's scoped objective answer/ask operations with that leader's grant token and the client's Idempotency-Key; a form pins the ask instance it was rendered for (wording plus the recorded `asked_at` instant plus the objective `version` at render time — the version changes for every ask instance, so it still refuses when a same-second re-ask's whole-second `asked_at` stamp collides with the old one, where the ask endpoints stamp `asked_at` on every re-ask) and the server re-reads the objective first, refusing definitively (`stale_ask`) when any pinned part has changed, so a stale decision cannot modify a new ask. A definitive refusal stores nothing and stays actionable for retry under the same key; a confirmed write's key replays its recorded success. Responses carry `X-Tack-Review: tack.review.v1` (beside `X-Tack-Contract`, and `X-Tack-Scope` on scoped boards), `Cache-Control: no-store`, and the `tack-review` meta/`data-tack-review` markers. | runtime 0.2.0 |
| tack.leaders.v1 | HTTP | [Leaders page](runtime/src/board-server.mjs): public `GET /leaders?leader=<scope>` beside Board and Review. One scoped server-side board read per configured grant plus its routines read (snapshot-command mode reads the one snapshot and carries no routines read; a `?leader=` filter naming a leader other than the snapshot's leader gets the explicit unavailable card, mirroring tack.review.v1); each available leader renders a project card with its recorded purpose (its first active goal's `why`, explicit when unrecorded), Needs-you/running/goals/routines counts from that leader's own reads (a failed routines read is explicit per card, never a fabricated zero; snapshot diagnostics for unreadable or invalid records mark the affected card partial — `data-partial`/`data-diagnostics` — with its counts qualified as possibly incomplete and a refresh retry, mirroring the Board's partial-data notice, never a definitive-looking summary), and goal group chips keyed by leader+goal. Show on board and Review links carry that leader's scope, so two projects open distinct board and review filters and returning to All restores both; a missing leader renders an explicit unavailable card with a refresh retry and no other scope's data. Chat stays in Orca. Responses carry `X-Tack-Leaders: tack.leaders.v1` (beside `X-Tack-Contract`, and `X-Tack-Scope` on scoped boards), `Cache-Control: no-store`, and the `tack-leaders` meta/`data-tack-leaders` markers. | runtime 0.2.0 |

Uses

| id | pinned at | what for, in a few words |
| --- | --- | --- |
| Quest service | [Bundled OpenAPI](runtime/openapi/quest-service.openapi.json) 1.0.0 | CLI and live board |
| quest-board-snapshot/1 | [Schema](schema/quest-board-snapshot-1.schema.json) v1 | Snapshot command output |
| --action-cmd | [Board server](runtime/src/board-server.mjs), no separate version | Optional action handler |

## Data and secrets

- Serve uses SQLite at `--db` or `QUEST_SERVICE_DB`. Without a path, all state,
  including results, is in memory. Fake uses seeded memory.
- Service token records contain bearer secrets. Treat the database, backups and
  JSON token seed file (`--token-file`) as sensitive. Serve has no default token.
- The CLI and live board accept a token or a plain-text token file. The board
  keeps service credentials server-side. Only synthetic credentials belong in fixtures.

## Deploy

- [Release workflow](.github/workflows/release.yml) builds Python distributions
  and the Node runtime tarball with its SHA-256 digest on `v*` tags. The tag
  version must match `runtime/package.json`. Operators publish npm packages separately.
- [Install](README.md#install) either `@not-so-fat/quest-service` (Node 22+, all
  three commands) or the independently versioned `@not-so-fat/quest-board`
  (Node 18+ and Python 3.10+, renderer only).
- Start with `quest-service serve --db quest.db` and [serve the board](README.md#serve).
  Set `QUEST_SERVICE_URL=http://127.0.0.1:1913` for the CLI, which defaults to 8765.
- Before upgrading, run `quest-service backup --db quest.db --out before.db`.
  To roll back, stop the servers, reinstall the prior version and use a compatible
  database. Restoring a backup omits writes made after that backup.

# quest-board architecture

Reviewed: 2026-12-30 at 0191ad0

Changes to **Owns** or **Does not own** require the repository owner’s
approval. The leader decides changes to every other section.

## Purpose

Leaders track work from Goal → Quest → Objective → run in the quest service.
The board lets people see progress and respond to requests for input.
The board page and quest service share one repository and this architecture document.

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
| Quest service | HTTP | [OpenAPI](openapi/quest-service.openapi.json) | 1.0.0 |
| agent-result/1 | JSON | [Run result](schema/agent-result-1.schema.json) | 1 |
| quest-board-snapshot/1 | JSON | [Board snapshot](schema/quest-board-snapshot-1.schema.json) | 1 |
| quest | CLI | [Client commands](runtime/src/cli.mjs) | runtime 0.2.0 |
| quest-service | CLI | [Server commands](runtime/bin/quest-service.mjs) | runtime 0.2.0 |
| quest-board | CLI | [Node](runtime/src/board-cli.mjs), [Python](src/quest_board/cli.py) | runtime 0.2.0, npm renderer 0.1.1 |
| Board page and actions | HTTP | [Node routes](runtime/src/board-server.mjs): `/tack`, `/journal`, `/snapshot.json`, `/routines`, `/goal`, `/actions/*` | runtime 0.2.0 |
| tack.goal.v1 | HTTP | [Goal page](runtime/src/board-server.mjs): public `GET /goal?leader=&goal=<leader>::<id>&quest=<leader>::<id>` next to the Board. One scoped server-side snapshot read per configured grant (bare IDs work on a single-leader board, with a goal chooser for quest-only links matching multiple goals; snapshot-command mode rejects a selection or `?leader=` filter naming a leader other than the snapshot's leader before rendering); the page shows Owner/Why/Measure (the goal's stored `done_when`, explicit when unrecorded)/Limits/Progress, the goal's quests in snapshot order with Done-when lines, and Objective/Check/State/Runs rows built from the full scoped snapshot (done goals and every non-canceled objective included, so rows agree with progress counts). A requested quest is the only focused section. Responses carry `X-Tack-Goal: tack.goal.v1` (beside `X-Tack-Contract`, and `X-Tack-Scope` on multi-grant boards), `Cache-Control: no-store`, and the `tack-goal` meta/`data-tack-goal` markers. New objective posts in context only inside a configured grant, through the existing scoped `/actions/create` write with that leader's own credentials server-side; a leader with no grant gets an explicit unavailable page with no form and no other scope's data. | runtime 0.2.0 |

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

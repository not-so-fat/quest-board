# Objective status invariants (NOT-1768)

See [ARCHITECTURE.md](../ARCHITECTURE.md) for current module boundaries and interfaces.
See the [quest model](quest-model.md) for the agreed design of quests, objectives and completion.

Quest objective status — `waiting_on`, `ask`/`asked_at`, `check_by`,
`depends_on`, `reported` — is stored once and never re-derived from
evidence. Until NOT-1768 the work view, the asks view, the board and
admission each applied their own status predicate, so one row could
be an owner request on one surface and a repair on another.

This document is the contract. The predicates live in exactly one
place, `runtime/src/status-invariants.mjs`. Every reader calls it:
the work view (`serveGetWork`), the asks view (`serveGetAsks`), the
board snapshot (`serveGetBoard`, entries carry the review **codes**)
and the board journal (`isAsk`), and admission evaluation
(`attempt.mjs` dependency, due and owner-request checks). Reviews
are computed on each read from the row plus the read snapshot
(objectives, objective events, attempts, claims, stored results);
nothing is stored, there is no timer, and reads never mutate a row.

## Definitions

- **Open**: status is neither `done` nor `canceled`.
- **Concrete ask**: `ask` is a non-empty string.
- **Owner request**: open, `waiting_on` is `owner`, a concrete ask,
  and the ask is **not superseded**.
- **Newer than the ask**: timestamps are compared when both sides
  carry one; otherwise PT calendar dates are compared with a strict
  later-than. The ask time is `asked_at`, falling back to
  `extra.ask_updated`. Answers come from `answer` objective events
  and stored answer lists; run results come from stored results
  linked to the objective (by run, attempt, idempotency key, claim
  run, or an explicit objective id on the result).
- **Due**: `check_by` is today or earlier, Pacific Time.
- **Broken dependency**: a reachable dependency (transitively) that
  is canceled, missing (including a dependency on a stored row that
  fails its schema and is reported under `diagnostics`), done
  without evidence, or part of a cycle. A dependency that is simply
  not done yet is **not** broken — dispatch still blocks on it, but
  it produces no review.

## Invariants

| Code | Predicate (one objective + read snapshot) | Clears when | Shown on |
|---|---|---|---|
| `owner_wait_without_ask` | Open, `waiting_on` is `owner`, no concrete ask. Legacy stored rows land here; reads never rewrite them. | A concrete ask is recorded, or the row stops waiting on the owner. | Work view `status_reviews`; board entry codes. Never an owner request on asks/board. |
| `ask_without_owner_wait` | Open, concrete ask, `waiting_on` is not `owner`. The stored ask is history, not a prompt. | `waiting_on` becomes `owner` (and the ask is not superseded), or the ask is cleared. | Work view `status_reviews`; board entry codes. Never an owner request. |
| `ask_superseded` | Open owner ask, and something newer than the ask exists on the same objective: an answer, or a stored result of a linked run. | Asking again with a later `asked_at` (restores the owner request), or clearing the ask/wait. | Work view `status_reviews`; board entry codes. Absent from the asks view; journal does not mark it as an ask. |
| `check_due` | `check_by` is today or earlier (PT) and `waiting_on` is `owner`, `other` or `run`; status is not `hold`, `done` or `canceled`. Independent of `reported`, blockers, in-flight runs and dispatch eligibility. | `check_by` moves to a future PT date (or the row stops waiting / is held, done or canceled). | Work view `status_reviews` only, scoped by the Quest-lead/main route rule below. |
| `dependency_broken` | A reachable dependency is broken (see above). One review per broken dependency: `group` is the dependency id and `objective_ids` lists every dependent objective the caller can see; omitted when the caller can see none. | The dependency is repaired/replaced (done with evidence), or the `depends_on` edge is removed. | Work view `status_reviews`; board entry codes on each dependent. Dependents stay blocked and never become candidates. |

## Surfaces

- **Work view** (`GET /v1/leaders/{l}/work`): `status_reviews` is a
  list of `{code, group, objective_ids, summary, fix}` in
  deterministic order (invariant order above, then group, then
  first objective id). `group` is the dependency id for
  `dependency_broken` and the objective id otherwise. Reviews are
  scoped with the existing route rule — the Quest lead if one is
  live, else main (legacy session visibility otherwise). Existing
  keys (`due_checks`, `blocked`, `candidates`, `groups`) keep their
  current content; dispatch eligibility is unchanged. Alongside the
  reviews, `warnings` (absent when clean) names the write-rule
  warnings recomputed from visible stored rows — `ask_required`,
  `ask_needs_owner_wait`, `check_by_required`, `stale_ask`,
  `merged_check_unresolvable` — in `{code, group, objective_id,
  objective_ids, message}` rows sorted by objective id then code
  order (NOT-1927; see Write rules).
- **Finished but open** (NOT-1913, work view only, not a status
  review): `finished_open` lists `{kind, id, reason, since, detail}`
  rows sorted by `since`, then `id`, for facts that look finished
  while the row stays open — `run_ended` (terminal run signal,
  run-end settled, or a stored result), `dealer_done` (the stored
  `dealer-issue` signal for the objective's `dealer_issue` says
  done or merged), `owner_answered` (newest answer newer than the
  ask — the normal answer write clears the stored ask as it records
  the answer, so the ask time is the surviving `asked_at`/`ask_updated`
  trace and the row counts from that; an objective never asked has
  no ask time and no row), `wait_date_passed` (`check_by` today or earlier, `since` at
  the start of that date), `quest_idle` (active quest whose open
  objectives have no live attempt and no named wait, or that has no
  open objective), `quest_past_date` (active quest whose `by`
  date has passed, `since` the day after `by`) and `quest_closed`
  (NOT-1932: an open objective on a quest closed as done or dropped,
  `since` the quest's actual close fact — its close event or stored
  close date, never the quest's update stamp, so an unrelated edit
  to a closed quest cannot move `since` or restore a dismissed row;
  closing either way touches no objective and a done close is never
  refused for open objectives).
  A paused quest rows nothing on this list — neither as a quest nor
  through its objectives — and a pause/resume write does not clear
  rows: resume restores eligibility from the stored facts. `since` is the
  newest qualifying fact time in ISO-8601 UTC and deliberately
  ignores the 3600s signal-freshness horizon used for dispatch: a
  terminal signal observed hours ago is exactly a missed
  completion. A row leaves when its objective or quest is closed
  or canceled, or when the leader writes to it at or after `since`
  (a record, an evidence line, an update, or an answer; settlement's
  own evidence lines — recorded with `origin: settlement` at write
  time, never judged by their wording — are system facts and never
  clear a row). The
  triggering answer never clears `owner_answered`. A journal read
  failure is named under `diagnostics` as
  `journal_events_unreadable` with its cause, and the list is then
  partial (journal-recorded touches may be missing) rather than
  silently clean. The list is
  read-only computation over the same snapshot: it never refuses
  or delays a start, a close or any write, and both
  implementations return the same rows in the same order.
- **Missing owner yes** (NOT-1932, work view only, read-derived):
  `missing_owner_yes` rows `{id, quest_id, quest, leader, reason:
  'owner_yes_missing', detail}` for quests in active or paused state
  with no recorded `owner_yes`. It is a notice, never a gate: work
  on such a quest is still accepted, recording the yes clears the
  row without changing quest state, and `misc` (not a quest) never
  rows here.
- **Asks view** (`GET /v1/leaders/{l}/asks`): an owner request is
  exactly the definition above. Rows with
  `owner_wait_without_ask` or `ask_superseded` never appear.
- **Board** (`GET /v1/leaders/{l}/board`): objective entries gain an
  optional `status_reviews` list of codes (absent when clean). The
  journal page renders no new UI in this ticket, but its ask mark
  already follows the shared owner-request predicate, including
  snapshot-carried codes. Because the codes depend on today's PT
  date, the board projection expires at the next PT midnight: the
  cached projection is capped at that boundary and a revision ETag
  issued on an earlier PT date revalidates in full instead of
  answering 304, so a `check_by` becoming due at midnight appears
  with no intervening write.
- **Admission evaluation** (`attempt.mjs`): dependency reasons, the
  due/tier shape and the owner-request verdict all come from the
  same module; refusals and messages are unchanged.

## Failure modes

- An objective whose events cannot be read is named in
  `diagnostics` as `objective_events_unreadable` on the work, asks
  and board reads. Supersession for that row fails closed (it is
  not presented as an owner request on any surface, and no
  superseded review is guessed from a partial history); every
  other row still returns. On the board the entry additionally
  carries `ask_unverifiable: true` when the row would otherwise be
  an owner request, and the journal treats both that flag and a
  snapshot-level `objective_events_unreadable` diagnostic as
  suppressing the ask.
- An invalid stored row is omitted from the projections and named
  under `diagnostics` (`invalid_stored_row`, NOT-1709); a
  dependency on it reads as missing, i.e. `dependency_broken`.
  Neither failure yields an empty clean result for the row.

## Write rules (NOT-1769, NOT-1927)

Every objective write passes through one commit function
(`commitObjectiveWrite` in `runtime/src/lifecycle.mjs`), which runs
these rules against the merged row. The wait and merged-link rules
warn instead of refusing (NOT-1927, extending NOT-1905): an
otherwise valid write is stored and carries the named warning(s) in
its response `warnings` list (`"<code>: <message>"`; on a settle
record the same text also folds into the plain `warning` string),
and the work view recomputes the same codes from the stored row on
each read (`warnings` entries `{code, group, objective_id,
objective_ids, message}` for visible rows, alongside — unchanged —
`status_reviews`). No event is lost: a warned write stores its row,
its objective events and its journal event exactly like a clean
one, under the same version move. Imports are the one exemption:
activation stages legacy rows as they are, and those rows surface
through the read-side reviews and work warnings above.

| Code | Write rule | Refused? |
|---|---|---|
| `ask_required` | `waiting_on` owner needs a concrete ask. | No — warns. (The ask route itself still refuses a body with no ask: that is a malformed ask request, code `ask_required`.) |
| `ask_needs_owner_wait` | A concrete ask needs `waiting_on` owner. The ask route sets `waiting_on` owner itself, so asking stays one call (and warns `check_by_required` when no `check_by` is stored or supplied). | No — warns. |
| `check_by_required` | `waiting_on` owner or other needs `check_by`. | No — warns. |
| `stale_ask` | An ask older than an answer cannot be kept. | No — warns. This is stale *stored wait data*. It is not the board review's pinned-ask `stale_ask`, which refuses a stale form decision when the ask instance has changed since it was rendered — a real concurrency conflict, like a version conflict, and still a refusal in `board-server.mjs`. |
| `stale_ask_unverifiable` | The answer events needed for the `stale_ask` check could not be read. | No — warns, naming the failure and its cause (write responses only; the work view instead names unreadable objective events in its diagnostics and stays silent on `stale_ask` for that row). Never read an unreadable event list as "no newer answer". |
| `merged_check_unresolvable` | `done_tier` `merged` needs a `done_check` naming a ticket, PR or Dealer link. | No — warns. (The Dealer-linked done gate in settlement is separate and unchanged: a Dealer-linked record done still needs merge evidence — that is the Dealer auto-close's own proof rule.) |
| `dependency_invalid` | A write may not add a `depends_on` edge to a missing or canceled objective or one that closes a cycle. | Yes — HTTP 422 before anything is stored. |

Invalid bodies, scope violations and version conflicts also still
refuse before anything is stored; none of the warnings above turns
a refusal of one of those kinds into a success, and a warning never
suppresses them (a write that both warns and breaks a hard rule
refuses, storing nothing).

A legacy row that already violates a wait/merged rule accepts any
write; a status-touching write that leaves it violating succeeds
with the named warning(s), and the read-side reviews and work
warnings keep naming the problem until a fixing write lands. The
ask/check_by rules guard open rows, as the read-side invariants do:
a done/canceled row is history and its stored wait fields are
inert. Canceling or closing an objective that others depend on
succeeds and writes nothing to the dependents; the read side
reports `dependency_broken`. An answer, a done close and a cancel
are never refused for a wait or merged-link problem on the row they
touch (a pre-existing broken dependency edge on that same row is a
`dependency_invalid` refusal, above).

## Non-goals (follow-up tickets)

No automatic repair, backfill or rewrite of stored rows, no stored
review state, timer or daemon, no board page/layout change, no
dispatch, auto-start or routing-rule change, and no evaluation of
prose done checks or signals outside the quest store.

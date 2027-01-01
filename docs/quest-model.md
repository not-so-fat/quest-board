# Quest model

Agreed with the owner on 2027-01-01. This page is the one record of how
quests and objectives work. Other repositories link here and do not restate it.
For module boundaries and interfaces, see [ARCHITECTURE.md](../ARCHITECTURE.md).

The page describes the agreed design. The service does not do all of it yet:
[Not yet true in the service](#not-yet-true-in-the-service) lists every
difference, and each one stays on that list until the code that closes it merges.

## Principle

The quest system holds the context that the leader agent and worker agents need
to plan and follow through toward the owner's goals. Everything else stays out.

The board is mainly agent memory. In the owner's words: "without understanding
context, it is too hard for agents to come up with a reasonable plan".

## What it is for

- A leader or worker agent with a fresh context reads one quest, picks a
  reasonable next step and finishes it. Nobody has to explain the quest again.
- The leader agent manages what it has in flight with workers and other
  executors, so that no ball is dropped.

A field, a row or a rule belongs here only when it serves one of these two.

## Terms

Goal → Quest → Objective → run.

| Term | What it is |
| --- | --- |
| Goal | A direction the owner confirmed, years long. |
| Quest | One piece of a goal with a finish line, a reason and a date. |
| Objective | One step of a quest: an outcome and a check. |
| run | One attempt by one executor on one objective. |

## Simpler than before

The design adds one thing: a computed finished-but-open list, and a wake that
delivers each new row to the session that owns it. Everything else on this page
removes a rule or turns a refusal into a warning.

It adds no lease, timer, cap, expiry job, grading tier or approval gate, and no
new path that closes work without the leader. A proposal that needs one of
these is outside this design.

One automatic close exists today and stays: the Dealer supervisor closes an
objective when it confirms the merged delivery. Whether it goes is decided
after the proof of concept, from its report (see [Completion](#completion)).

## Quests

**Clarify first.** Before work starts, the leader writes the finish line, the
why and the date, and asks the owner for a yes. A tiny quest is fine. The
owner's guidance is "don't make it too strict".

The yes is the owner's answer, recorded on the quest. It is not a state and
not a gate: work on a quest that has no yes yet is never refused, and the work
view says the yes is missing.

**`misc` is the exception.** It holds only small tasks that the owner asks for
or approves. Work that needs more than one step gets a quest.

**A quest is open or closed.**

| The quest is | How | What it means |
| --- | --- | --- |
| active | The leader creates it. | Work proceeds. |
| paused | The leader or the owner pauses it, with a reason. The leader tells the owner. | Kept, and nobody works on it. It stays off the finished-but-open list. |
| closed as done | The finish line is met. | Closed with one line of evidence. |
| closed as dropped | The owner agrees to drop it. | Closed with the reason. |

Pause is the only addition here, and it is one stored reason. Drop is a word
on the close that exists today. Closing a quest does not touch its objectives:
any that are still open show on the finished-but-open list, and the leader
cancels them.

**The date.** A quest that passes its date shows on the finished-but-open
list. The leader gives it a new date with a reason, or asks the owner whether
to drop it.

**Ongoing duties are quests too.** A duty gets a finish line that can be
measured over a window. Example: the known issues are solved, and then seven
days pass with no new bug.

**Quests that exist today stay active.** Where one has no finish line, the
leader drafts it and asks the owner once. Nothing is migrated or re-approved.

## Objectives

Objectives are the steps of a quest, and the list changes as the leader learns.

- **Discovery first.** A new quest often starts with one objective to find out
  what is needed. More objectives are added from what it finds.
- **Issues go to their module's quest.** An issue found in a module becomes an
  objective on the quest for that module, not on the quest that happened to find it.
- **Dependencies are allowed.** An objective may depend on others. Among the
  objectives that are not blocked, the leader picks the next step freely, as in
  a backlog. The stored order is a suggestion.
- **No next mover is required.** An objective does not have to name who moves
  it next.

**What becomes an objective.** Only work that outlasts the turn.

| Situation | Objective? |
| --- | --- |
| The leader promises something in chat that it will not finish in this reply | Yes, created before the reply is sent |
| A worker's result lists a leftover | No. It stays in the run result until the leader promotes it |
| A message to another leader | No. It travels through the host's wake delivery and inbox |
| An objective hits a problem: a failed run, a held ticket, a missing answer | No new row. The problem is a state of that objective |

## The quest manager

**Sessions own quests.** Each leader session has one or more assigned quests
and drives every one of them to close. It keeps each quest until the quest is
closed or paused. On every look it covers four things for those quests:

1. Work in flight: what is running, and what has returned.
2. Health: problems on its objectives.
3. Plan gaps: what the finish line needs that no objective covers.
4. New requests that belong to the quest.

These four are the leader's habit. The service stores nothing for them.

**The main session handles the rest.** It takes generic intake and misc. It
routes new work to the session that owns the quest, or drafts a new quest. It
takes over the quests of a session that has ended.

A session owns its quests as a working assignment. It is not a lock: the
leader still owns every quest, and no write is refused because of the session
it comes from.

**Automatic session management is future scope.** The host would open, assign
and retire sessions per quest, so that sessions do not mix context. It has no
design yet.

A coding queue such as Dealer is one executor among others. It reports like
any executor and stays a separate concept from the quest manager.

## Completion

Finished work left open has been the largest loss, and checks that refused a
true close the second. Work closed too early was rare. So closing is easy,
noticing is computed, and nothing refuses.

1. **The leader closes an objective.** It closes in the turn it sees the
   outcome is true, with one line of evidence. A run that ended, a merge, a
   file, an answer or a date puts the objective on the list in rule 3, and the
   leader closes it from there. One automatic close stays beside this: the
   Dealer supervisor closes an objective when it confirms the merged delivery.
   Leader-only closing, where that merge also only puts the objective on the
   list, is what the proof of concept tries.
2. **Close on the objective's own outcome, never on a stand-in.** "The parent
   merged" or "the deploy shipped" can suggest a close and cannot make one.
   When the outcome is "live" or "the owner is happy with it", the objective
   stays open and names that wait.
3. **One computed finished-but-open list.** The service works it out from
   stored state on each read: an open objective whose run ended, whose linked
   work merged, whose file exists, whose owner answered or whose wait date
   passed; an open objective on a closed quest; and an active quest whose
   objectives are all closed or whose date passed. The host sends each new row
   once, as a wake, to the session that owns the objective. The leader clears
   a row with a close, or with one line on why not. The list is a prompt and
   never a lock.
4. **The quest is checked at every objective close.** The leader answers two
   questions: is the finish line met now, and if not, what is the next step?
   The leader closes a finished quest with evidence and tells the owner. The
   owner's word reopens it.
5. **An owner answer, a close and a cancel are never refused.** A check that
   is false or cannot be evaluated leaves a warning on the record, and the
   close stands. The other rules about waits, such as a wait with no ask or no
   date, also only warn. One bad field on one objective never stops another
   objective.
6. **Done stays done.** Only the leader or the owner reopens. A late run end,
   a lost run or a scheduled pass never moves a closed objective.

The rule has no list of accepted evidence sources, no step that belongs to one
executor and no grade that a close must reach. Each of these caused refused
closes before.

**Proof of concept first.** The list (NOT-1913), its wake (NOT-1914) and a
daily report on how rows were handled (NOT-1915) run for seven days beside the
lists the work view has today. The report compares against the completion
baseline measured before the change. If finished work stops being left open,
the older lists that the new one covers are deleted. If it does not, the list
is removed and this section is rewritten.

The proof of concept tests leader-only closing: every signal puts the
objective on the list, the row is pushed as a wake, and the leader closes.
The Dealer supervisor's automatic close keeps running through it. Removing
that close is a separate, later step, taken only if the report shows that
leader-only closing works.

## What is stored

**On the quest**

- The finish line, the why and the date.
- The owner's decisions and answers, including the yes.
- For each open stance that bears on the quest: a link and a one-line
  position. The stance itself stays in the knowledge store.
- A pause reason, while it is paused.
- Its objectives, with their dependencies.

**On each objective**

- The outcome and the check.
- The status.
- The closing evidence line, with links when they exist. A pull request is
  optional.

**Kept out**

| Not stored here | Where it lives |
| --- | --- |
| Run logs | The run executor |
| Chat transcripts | The chat |
| Messages between leaders | The host's wake delivery and inbox |
| The text of a stance | The knowledge store |
| Raw worker leftovers | The run result, until the leader promotes one |

## Board

The first screen stays as it is. More detail sits behind a click. The board
shows no cost and no agent per objective.

## Where the rules live

The quest service keeps these rules. It already owns admission, state
transitions and closure (see Owns in the [architecture](../ARCHITECTURE.md)),
so no module boundary changes. A caller such as a host only wires commands to
the service and delivers wakes, and a leader's instructions explain the model
without enforcing it.

The service refuses a request only when it cannot store it faithfully: a caller
outside its scope, a malformed body, a version conflict, or a new dependency on
a missing objective or one that closes a cycle. Every rule on this page that
needs judgment returns a warning and shows in the work view.

## Not yet true in the service

As of runtime 0.3.1. Each row leaves this table in the pull request that closes it.

**To remove**

| Design | Today |
| --- | --- |
| Wait rules only warn | A write that breaks `ask_required`, `ask_needs_owner_wait`, `check_by_required` or `stale_ask` is refused with 422 |
| A check that names no link only warns | A write to an objective with `done_tier` `merged` is refused with 422 when its check names no ticket or pull request |
| Leftovers stay in the run result until promoted | Recording a result creates one objective per leftover line |
| A message to another leader is not an objective | A request is stored as an objective with `form: request` under `misc` |
| Done stays done | A run end that arrives after a close has moved closed objectives back to review |
| One finished-but-open list | The work view lists due checks, blocked rows, candidates, status reviews and quest-close rows separately. The ones the new list covers go after the proof of concept |

**To add**

| Design | Today |
| --- | --- |
| One computed finished-but-open list, sent as a wake | None of today's lists reads ended runs or merged linked work as "finished but open" (NOT-1913, NOT-1914, NOT-1915) |
| A quest stores its why and the owner's yes | A quest has `done_when` and `by`. The why is stored on the goal only |
| A quest can be paused with a reason | A quest is `active` or `done` |
| A quest can close as dropped | A quest closes as `done` only |
| A quest stores a link and one line per open stance | Stances are not linked from a quest |

**Planned after the proof of concept**

| Design | Today |
| --- | --- |
| Only the leader closes, with no automatic close | The Dealer supervisor closes an objective when it confirms the merged delivery. This stays. It is removed only if the proof-of-concept report shows that leader-only closing works |

**Future scope, no design yet**

| Idea | Today |
| --- | --- |
| The host opens, assigns and retires sessions per quest | The leader and the owner decide which session works which quest |

See also [objective status invariants](status-invariants.md) for the stored
wait fields and the reviews derived from them.

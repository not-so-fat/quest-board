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

## Quests

**Clarify first.** The leader clarifies a quest before it starts work. A tiny
quest is fine. The owner's guidance is "don't make it too strict".

**`misc` is the exception.** It holds only small tasks that the owner asks for
or approves. Work that needs more than one step gets a quest.

**Lifecycle.**

| State | How it starts | What it means |
| --- | --- | --- |
| draft | The leader writes the finish line, the why and the date. | Proposed. The owner has not said yes. |
| active | The owner says yes. | Work proceeds. |
| paused | The leader or the owner pauses it, with a reason. | Kept, and nobody works on it. |
| done | The finish line is met. | Closed with one line of evidence. |
| dropped | The owner agrees to drop it. | Closed, and its open objectives are canceled in the same step. |

The owner's yes is a soft gate: "don't make it too strict to have bug to stop
you to do anything". Work started on a draft quest is reported and never refused.

**The date.** When a quest reaches its date and is not done, the leader either
gives it a new date with a reason, or asks the owner whether to drop it.
A quest never stays active past its date in silence.

**Ongoing duties are quests too.** A duty gets a finish line that can be
measured over a window. Example: the known issues are solved, and then seven
days pass with no new bug.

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
| A one-call hand-off, such as a request to another leader | No |
| An objective hits a problem: a failed run, a held ticket, a missing answer | No new row. The problem is a state of that objective |

## The quest manager

A leader session manages its quests. It keeps each quest until the quest is
complete or explicitly paused. On every look at a quest it covers four things:

1. Work in flight: what is running, and what has returned.
2. Health: problems on its objectives.
3. Plan gaps: what the finish line needs that no objective covers.
4. New requests that belong to the quest.

Naming one session per quest is future scope. A coding queue such as Dealer is
one executor among others. It reports like any executor and stays a separate
concept from the quest manager.

## Completion

Finished work left open has been the largest loss, and checks that refused a
true close the second. Work closed too early was rare. So closing is easy,
noticing is computed, and nothing refuses.

1. **The leader closes an objective in the turn it sees the outcome is true.**
   One line of evidence is enough: a run result, a merge, a file, the owner's
   answer, or a fact the leader read. An executor reports and never closes.
2. **Close on the objective's own outcome, never on a stand-in.** "The parent
   merged" or "the deploy shipped" can suggest a close and cannot make one.
   When the outcome is "live" or "the owner is happy with it", the objective
   stays open and names that wait.
3. **Every leader turn starts from a computed finished-but-open list.** The
   service works it out from stored state: a run ended, linked work merged, a
   file exists, the owner answered, or a wait's date passed. The leader clears
   the list in that turn, with a close or one line on why not. The list is a
   prompt and never a lock.
4. **The quest is checked at every objective close.** The leader answers two
   questions: is the finish line met now, and if not, what is the next step?
   An active quest with nothing running and no named wait is itself on the
   list in rule 3. The leader closes the quest with evidence and tells the
   owner. The owner's word reopens it.
5. **No check ever refuses.** A check that cannot be evaluated changes nothing:
   the close goes through and the record says "not checked" with the reason.
   A check that was evaluated and is false is recorded as "checked and false",
   and the close still stands. One bad field on one objective never stops
   another objective.
6. **Done stays done.** Only the leader or the owner reopens. A late run end,
   a lost run or a scheduled pass never moves a closed objective.

The rule has no list of accepted evidence sources and no step that belongs to
one executor. Both caused refused closes before.

## What is stored

**On the quest**

- The finish line, the why and the date.
- The owner's decisions and answers.
- Open stances that bear on the quest.
- Its objectives, with their dependencies.

**On each objective**

- The outcome and the check.
- The status.
- A short result summary, with links when they exist. A pull request is optional.

**Kept out**

| Not stored here | Where it lives |
| --- | --- |
| Run logs | The run executor |
| Chat transcripts | The chat |
| Messages between leaders | The message transport |
| Raw worker leftovers | The run result, until the leader promotes one |

## Board

The first screen stays as it is. More detail sits behind a click. The board
shows no cost and no agent per objective.

## Where the rules live

The quest service keeps these rules. It already owns admission, state
transitions and closure (see Owns in the [architecture](../ARCHITECTURE.md)),
so no module boundary changes. A caller such as a host only wires commands to
the service, and a leader's instructions explain the model without enforcing it.

The service refuses a request only when it cannot store it faithfully: a caller
outside its scope, a malformed body, a version conflict, or a dependency on a
missing objective or a cycle. Every rule on this page that needs judgment is a
soft gate. It returns a warning and shows in the work view.

## Not yet true in the service

As of runtime 0.3.0. Each row leaves this table in the pull request that closes it.

| Design | Today |
| --- | --- |
| No check refuses a close | An unmet `file`, `merged` or `url` check refuses a `done` close with 422 `done_check_unmet` |
| Quests start as draft and become active on the owner's yes | A quest is created `active`. There is no draft or paused state |
| A quest stores its why | A quest has `done_when` and `by`. The why is stored on the goal only |
| Dropping a quest cancels its open objectives in one step | A quest closes as `done` only, and its objectives are untouched |
| A quest past its date is re-dated with a reason or raised to the owner | The work view carries the quest's date, and nothing flags a quest that has passed it |
| Leftovers stay in the run result until promoted | Recording a result creates one objective per leftover line |
| A request to another leader is not an objective | A request is stored as an objective with `form: request` under `misc` |
| One computed finished-but-open list | The work view lists due checks, blocked rows, candidates, status reviews and quest-close rows separately. None of them reads ended runs or merged linked work as "finished but open" |
| The quest is checked at every objective close | The record response does not return the quest's finish line or its remaining objectives |
| Done stays done | A run end that arrives after a close has moved closed objectives back to review |
| The objective carries a short result summary with links | The closing evidence line is free text among the other evidence lines |
| One read gives a fresh agent a whole quest | Quest fields, answers, stances and objectives come from separate reads |
| The board shows no cost per objective | Objective and quest rows show a cost line |

See also [objective status invariants](status-invariants.md) for the stored
wait fields and the reviews derived from them.

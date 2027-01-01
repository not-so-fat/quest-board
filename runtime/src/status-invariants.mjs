// NOT-1768: the one invariant table for quest objective status.
//
// Objective status (waiting_on, ask/asked_at, check_by, depends_on)
// is stored once and never re-derived from evidence. This module is
// the single place that derives status reviews from a stored row
// plus one read snapshot (the objectives, events, attempts, claims
// and results captured in that read). Every reader — the work view,
// the asks view, the board snapshot/journal and admission
// evaluation — calls here; no reader keeps its own copy of a status
// predicate. Reviews are computed on each read: nothing is stored,
// there is no timer, and reads never mutate a stored row.
//
// The contract (codes, predicates, how each clears, which surface
// shows it) is docs/status-invariants.md.

import { ptDateOfTimestamp } from './clock.mjs';

const DONE_OR_CANCELED = new Set(['done', 'canceled']);
const DUE_WAITING = new Set(['owner', 'other', 'run']);
const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_PART_RE = /[T ]\d{1,2}:\d{2}/;

export function isOpenObjective(obj) {
  return Boolean(obj) && !DONE_OR_CANCELED.has(obj.status);
}

export function waitingOnOf(obj) {
  if (obj == null || obj.waiting_on == null) return null;
  const w = String(obj.waiting_on).trim().toLowerCase();
  return w === '' ? null : w;
}

export function hasConcreteAsk(obj) {
  return typeof obj?.ask === 'string' && obj.ask.trim() !== '';
}

export function askTimeOf(obj) {
  return obj?.asked_at || (obj?.extra ?? {}).ask_updated || null;
}

// PT calendar date (YYYY-MM-DD) of a check_by value, or null. The
// stored form is a date string; a datetime is read by its PT date.
export function checkByDateOf(value) {
  return ptDateOfTimestamp(value);
}

function todayOf(snapOrToday) {
  if (typeof snapOrToday === 'string') return snapOrToday;
  if (snapOrToday && typeof snapOrToday === 'object') {
    if (typeof snapOrToday.today === 'string') return snapOrToday.today;
    if (typeof snapOrToday.todayIso === 'function') return snapOrToday.todayIso();
  }
  return null;
}

// check_by is today or earlier (PT). Independent of waiting_on,
// reported, blockers and dispatch eligibility.
export function isPastCheckBy(obj, snapOrToday) {
  const today = todayOf(snapOrToday);
  const checkBy = checkByDateOf(obj?.check_by);
  return Boolean(today && checkBy && checkBy <= today);
}

// The pre-existing due-wait shape used for tiering (NOT-1623): a past
// check_by with any named wait other than none. Kept distinct from
// the check_due review predicate below, which restricts the wait
// and the status exactly as the invariant table states.
export function hasDueWait(obj, snapOrToday) {
  const waiting = waitingOnOf(obj);
  return isPastCheckBy(obj, snapOrToday)
    && waiting !== null && waiting !== 'none';
}

// check_due: check_by due, waiting on owner/other/run, and the row
// is not on hold, done or canceled.
export function isCheckDue(obj, snapOrToday) {
  if (!obj || ['hold', 'done', 'canceled'].includes(obj.status)) return false;
  if (!DUE_WAITING.has(waitingOnOf(obj))) return false;
  return isPastCheckBy(obj, snapOrToday);
}

// ---------- timestamp handling for ask_superseded ----------

// Instant milliseconds for a datetime value, or null for a
// date-only/unparseable value. Numeric values are epoch seconds
// (the repository parseDt convention).
function instantMs(value) {
  if (value == null) return null;
  if (typeof value === 'number' && Number.isFinite(value)) return value * 1000;
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isNaN(ms) ? null : ms;
  }
  const text = String(value).trim();
  if (DATE_ONLY_RE.test(text) || !TIME_PART_RE.test(text)) return null;
  const ms = Date.parse(text.replace(/Z$/, '+00:00').replace(/^(\d{4}-\d{2}-\d{2}) /, '$1T'));
  return Number.isNaN(ms) ? null : ms;
}

// Something is newer than the ask when both sides carry a
// timestamp and it is strictly later, otherwise when both carry a
// PT calendar date and it is strictly later.
export function isNewerThanAsk(askRaw, otherRaw) {
  const askMs = instantMs(askRaw);
  const otherMs = instantMs(otherRaw);
  if (askMs != null && otherMs != null) return otherMs > askMs;
  const askDate = ptDateOfTimestamp(askRaw);
  const otherDate = ptDateOfTimestamp(otherRaw);
  if (askDate && otherDate) return otherDate > askDate;
  return false;
}

// ---------- read snapshot normalization ----------

// Accept the shapes the readers already carry (WorkCtx, the attempt
// evaluation context, or a plain snapshot object) and normalize
// them once: by-id map, events/attempts grouped by objective,
// evidence set, results list, today (PT), unreadable ids.
const normalizedCache = new WeakMap();

export function normalizeStatusSnapshot(input) {
  if (input == null || typeof input !== 'object') {
    return normalizeStatusSnapshot({});
  }
  if (input._isStatusSnapshot) return input;
  const cached = normalizedCache.get(input);
  if (cached) return cached;

  const byId = input.byId instanceof Map
    ? input.byId
    : new Map();
  const objectives = Array.isArray(input.objectives)
    ? input.objectives
    : [...byId.values()];
  if (!(input.byId instanceof Map)) {
    for (const o of objectives) if (o && o.id && !byId.has(o.id)) byId.set(o.id, o);
  }

  const eventsByObj = new Map();
  const rawEvents = input.eventsByObj instanceof Map
    ? [...input.eventsByObj.values()].flat()
    : input.eventsByObjectiveId instanceof Map
      ? [...input.eventsByObjectiveId.values()].flat()
      : Array.isArray(input.objectiveEvents) ? input.objectiveEvents : [];
  for (const ev of rawEvents) {
    if (!ev || ev.objective_id == null) continue;
    const list = eventsByObj.get(ev.objective_id) ?? [];
    list.push(ev);
    eventsByObj.set(ev.objective_id, list);
  }

  const attemptsByObj = input.attemptsByObj instanceof Map
    ? input.attemptsByObj
    : new Map();
  if (!(input.attemptsByObj instanceof Map)) {
    for (const a of input.attempts ?? []) {
      if (!a || a.objective_id == null) continue;
      const list = attemptsByObj.get(a.objective_id) ?? [];
      list.push(a);
      attemptsByObj.set(a.objective_id, list);
    }
  }

  const evidenceIds = new Set(input.evidenceIds ?? []);
  for (const [oid, list] of eventsByObj) {
    if (list.some((ev) => ev.kind === 'evidence')) evidenceIds.add(oid);
  }
  for (const o of objectives) {
    if (o?.extra?.evidence) evidenceIds.add(o.id);
  }

  const results = Array.isArray(input.results)
    ? input.results
    : input.resultsByRun instanceof Map
      ? [...input.resultsByRun.values()]
      : [];

  const unreadableObjectiveIds = new Set(input.unreadableObjectiveIds ?? []);
  for (const e of input.eventErrors ?? []) {
    const id = e?.objective_id || e?.id;
    if (id) unreadableObjectiveIds.add(id);
  }

  const snap = {
    _isStatusSnapshot: true,
    today: todayOf(input),
    objectives,
    byId,
    eventsByObj,
    attemptsByObj,
    claims: Array.isArray(input.claims) ? input.claims : [],
    results,
    evidenceIds,
    unreadableObjectiveIds,
  };
  normalizedCache.set(input, snap);
  return snap;
}

function eventsFor(snap, objectiveId, kind = null) {
  return (snap.eventsByObj.get(objectiveId) ?? [])
    .filter((ev) => kind == null || ev.kind === kind);
}

// ---------- newer answers / results (ask_superseded) ----------

function answerTimeOf(evOrAnswer) {
  if (evOrAnswer == null) return null;
  if (typeof evOrAnswer === 'string') return evOrAnswer;
  return evOrAnswer.at || evOrAnswer.created_at || evOrAnswer.extra?.date
    || evOrAnswer.date || null;
}

export function hasNewerAnswer(obj, snapInput) {
  const snap = normalizeStatusSnapshot(snapInput);
  const asked = askTimeOf(obj);
  if (asked == null) return false;
  for (const ev of eventsFor(snap, obj.id, 'answer')) {
    if (isNewerThanAsk(asked, answerTimeOf(ev))) return true;
  }
  for (const source of [obj.extra?.answers, obj.answers]) {
    for (const ans of source ?? []) {
      if (isNewerThanAsk(asked, answerTimeOf(ans))) return true;
    }
  }
  return false;
}

export function linkedRunsFor(obj, snapInput) {
  const snap = normalizeStatusSnapshot(snapInput);
  const runs = [];
  const add = (run) => {
    if (run && !runs.includes(run)) runs.push(run);
  };
  for (const a of snap.attemptsByObj.get(obj.id) ?? []) add(a.run);
  for (const c of snap.claims) {
    if (c.objective_id === obj.id) add(c.run);
  }
  add(obj.run);
  const extra = obj.extra ?? {};
  for (const field of ['run', 'last_run', 'current_run']) add(extra[field]);
  return runs;
}

function resultTimeOf(rec) {
  if (!rec || typeof rec !== 'object') return null;
  const result = rec.result && typeof rec.result === 'object' ? rec.result : {};
  const extra = rec.extra && typeof rec.extra === 'object' ? rec.extra : {};
  return rec.received_at || rec.stored_at || rec.created_at || rec.at
    || result.received_at || result.completed_at || result.at
    || extra.received_at || extra.date || null;
}

export function linkedResultsFor(obj, snapInput) {
  const snap = normalizeStatusSnapshot(snapInput);
  const runs = new Set(linkedRunsFor(obj, snap));
  const attemptIds = new Set((snap.attemptsByObj.get(obj.id) ?? []).map((a) => a.id));
  return snap.results.filter((rec) => {
    if (!rec || typeof rec !== 'object') return false;
    if (runs.has(rec.run) || attemptIds.has(rec.run)) return true;
    const result = rec.result && typeof rec.result === 'object' ? rec.result : {};
    const extra = rec.extra && typeof rec.extra === 'object' ? rec.extra : {};
    const keys = [extra.idempotency_key, extra.attempt_id,
      result.idempotency_key, result.attempt_id];
    if (keys.some((k) => k != null && (attemptIds.has(k) || runs.has(k)))) return true;
    if (runs.has(result.run) || attemptIds.has(result.run)) return true;
    return [rec.objective_id, extra.objective_id, result.objective_id]
      .some((v) => v != null && v === obj.id);
  });
}

export function hasNewerResult(obj, snapInput) {
  const snap = normalizeStatusSnapshot(snapInput);
  const asked = askTimeOf(obj);
  if (asked == null) return false;
  return linkedResultsFor(obj, snap)
    .some((rec) => isNewerThanAsk(asked, resultTimeOf(rec)));
}

// ask_superseded: an open owner ask with something newer than the
// ask on the same objective — an answer, or a stored result of a
// linked run. When the objective's events could not be read the
// answer side is unknown; the read names that in diagnostics and
// this predicate stays false rather than guessing.
export function isAskSuperseded(obj, snapInput) {
  if (!isOpenObjective(obj)) return false;
  if (waitingOnOf(obj) !== 'owner' || !hasConcreteAsk(obj)) return false;
  const snap = normalizeStatusSnapshot(snapInput);
  if (snap.unreadableObjectiveIds.has(obj.id)) return false;
  return hasNewerAnswer(obj, snap) || hasNewerResult(obj, snap);
}

// Fail-closed supersession check: when an objective's events could
// not be read, an otherwise-owner-request ask cannot be verified as
// un-superseded. That is not a guessed ask_superseded review; it is
// the ask_unverifiable indication the board entry carries so every
// snapshot-only surface (the journal) suppresses the ask too.
export function isAskUnverifiable(obj, snapInput = null) {
  if (!isOpenObjective(obj)) return false;
  if (waitingOnOf(obj) !== 'owner' || !hasConcreteAsk(obj)) return false;
  if (obj.ask_unverifiable === true) return true;
  if (snapInput == null) return false;
  const snap = normalizeStatusSnapshot(snapInput);
  return snap.unreadableObjectiveIds.has(obj.id);
}

// An owner request is exactly: open, waiting_on owner, a concrete
// ask, and not superseded. A board snapshot entry may carry the
// review codes computed server-side (`status_reviews`); when it
// does, those codes decide supersession on snapshot-only surfaces
// (the board journal) without a second predicate. A snapshot entry
// may also carry `ask_unverifiable` (events unreadable on the server
// read): supersession is unknown there, so the ask fails closed.
export function isOwnerRequest(obj, snapInput = null) {
  if (!isOpenObjective(obj)) return false;
  if (waitingOnOf(obj) !== 'owner' || !hasConcreteAsk(obj)) return false;
  if (obj.ask_unverifiable === true) return false;
  if (Array.isArray(obj.status_reviews)) {
    if (obj.status_reviews.includes('ask_superseded')
      || obj.status_reviews.includes('owner_wait_without_ask')
      || obj.status_reviews.includes('ask_without_owner_wait')) return false;
  }
  if (snapInput == null) return true;
  const snap = normalizeStatusSnapshot(snapInput);
  if (snap.unreadableObjectiveIds.has(obj.id)) return false;
  return !isAskSuperseded(obj, snap);
}

// ---------- dependencies ----------

// Walk every reachable dependency (transitively) and report each
// problem once, in traversal order, with the dependency id it
// attaches to. Kinds: missing, canceled, done_without_evidence,
// not_done (dispatch still blocks on it, but it is not a review),
// cycle. Messages are the long-standing depReasons strings.
export function dependencyProblems(obj, snapInput) {
  const snap = normalizeStatusSnapshot(snapInput);
  const problems = [];
  const seen = new Set();
  const visiting = [];
  const visit = (nodeId) => {
    if (visiting.includes(nodeId)) {
      problems.push({
        dependencyId: nodeId, kind: 'cycle',
        message: `depends_on cycle detected at ${nodeId}`,
      });
      return;
    }
    if (seen.has(nodeId)) return;
    seen.add(nodeId);
    visiting.push(nodeId);
    const node = snap.byId.get(nodeId);
    if (!node) {
      problems.push({
        dependencyId: nodeId, kind: 'missing',
        message: `depends_on ${nodeId} missing`,
      });
    } else {
      if (node.status === 'canceled') {
        problems.push({
          dependencyId: nodeId, kind: 'canceled',
          message: `depends_on ${nodeId} invalid (canceled)`,
        });
      } else if (node.status !== 'done') {
        problems.push({
          dependencyId: nodeId, kind: 'not_done',
          message: `depends_on ${nodeId} not done`,
        });
      } else if (!snap.evidenceIds.has(nodeId)) {
        problems.push({
          dependencyId: nodeId, kind: 'done_without_evidence',
          message: `depends_on ${nodeId} done without evidence`,
        });
      }
      for (const dep of node.depends_on ?? []) visit(dep);
    }
    visiting.pop();
  };
  for (const dep of obj?.depends_on ?? []) visit(dep);
  const byMessage = new Map();
  for (const p of problems) if (!byMessage.has(p.message)) byMessage.set(p.message, p);
  return [...byMessage.values()];
}

// Broken for review purposes: canceled, missing, done without
// evidence, or part of a cycle. Simply not done yet is not broken.
export function isBrokenProblem(problem) {
  return problem.kind !== 'not_done';
}

export function brokenDependencies(obj, snapInput) {
  return dependencyProblems(obj, snapInput).filter(isBrokenProblem);
}

// The dispatch dep-reason strings (including not-done), shared by
// the work view and admission so neither keeps its own traversal.
export function depReasonsFromSnapshot(snapInput, obj) {
  return dependencyProblems(obj, snapInput).map((p) => p.message);
}

// NOT-1769/NOT-1927: the write side of the same table. Every
// objective write passes through one commit function
// (lifecycle.mjs `commitObjectiveWrite`) that runs these rules
// against the merged row:
//   ask_required        waiting_on owner needs a concrete ask
//   ask_needs_owner_wait a concrete ask needs waiting_on owner
//   check_by_required   waiting_on owner/other needs check_by
//   stale_ask           an ask older than an answer cannot be kept
//   dependency_invalid  no new edge to a missing/canceled objective,
//                       and no edge that closes a cycle
// The wait rules warn by name instead of refusing (the write
// stands; the work view recomputes the codes); only
// dependency_invalid refuses. (The merged-tier named-link rule,
// merged_check_unresolvable, warns the same way from lifecycle /
// settle validation.) A legacy row that already violates a wait
// rule accepts any write, warned where a status field is touched;
// the ask/check_by rules guard open rows, as the read-side
// invariants do. Canceling an objective others depend on is not a
// write to the dependents: their rows are left alone and the read
// side reports `dependency_broken`.
export const STATUS_WRITE_FIELDS = Object.freeze([
  'ask', 'asked_at', 'waiting_on', 'check_by', 'status', 'depends_on',
]);

export const STATUS_WRITE_CODES = Object.freeze([
  'ask_required',
  'ask_needs_owner_wait',
  'check_by_required',
  'stale_ask',
  'dependency_invalid',
]);

// The first invalid edge in `record.depends_on`, or null. `getById`
// resolves one objective id to its stored row (or null). An edge is
// invalid when its target is missing or canceled, or when the target
// can already reach this objective (the edge would close a cycle,
// including a self-edge).
export function dependencyEdgeProblem(record, getById) {
  for (const dep of record?.depends_on ?? []) {
    if (dep === record?.id) {
      return {
        dependencyId: dep, kind: 'cycle',
        message: `depends_on ${dep} closes a cycle`,
      };
    }
    const node = getById(dep);
    if (!node) {
      return {
        dependencyId: dep, kind: 'missing',
        message: `depends_on ${dep} missing`,
      };
    }
    if (node.status === 'canceled') {
      return {
        dependencyId: dep, kind: 'canceled',
        message: `depends_on ${dep} invalid (canceled)`,
      };
    }
    const seen = new Set();
    const stack = [...(node.depends_on ?? [])];
    while (stack.length) {
      const cur = stack.pop();
      if (cur === record?.id) {
        return {
          dependencyId: dep, kind: 'cycle',
          message: `depends_on ${dep} closes a cycle`,
        };
      }
      if (seen.has(cur)) continue;
      seen.add(cur);
      const next = getById(cur);
      if (next) stack.push(...(next.depends_on ?? []));
    }
  }
  return null;
}

// ---------- the invariant table ----------

export const STATUS_REVIEW_CODES = Object.freeze([
  'owner_wait_without_ask',
  'ask_without_owner_wait',
  'ask_superseded',
  'check_due',
  'dependency_broken',
]);

const codeOrder = new Map(STATUS_REVIEW_CODES.map((c, i) => [c, i]));

export const STATUS_INVARIANTS = Object.freeze([
  Object.freeze({
    code: 'owner_wait_without_ask',
    fix: 'Record a concrete ask with asked_at, or stop waiting on the owner.',
    summary: (o) => `${o.id} waits on the owner without a concrete ask`,
    grouped: false,
    check: (o) => isOpenObjective(o) && waitingOnOf(o) === 'owner' && !hasConcreteAsk(o),
  }),
  Object.freeze({
    code: 'ask_without_owner_wait',
    fix: 'Set waiting_on to owner while the ask is outstanding, or clear the stored ask.',
    summary: (o) => `${o.id} carries an ask but is not waiting on the owner`,
    grouped: false,
    check: (o) => isOpenObjective(o) && hasConcreteAsk(o) && waitingOnOf(o) !== 'owner',
  }),
  Object.freeze({
    code: 'ask_superseded',
    fix: 'Ask again with a new asked_at if owner input is still needed, or clear the ask.',
    summary: (o) => `${o.id} has an answer or run result newer than its owner ask`,
    grouped: false,
    check: (o, snap) => isAskSuperseded(o, snap),
  }),
  Object.freeze({
    code: 'check_due',
    fix: 'Do the check now, then move check_by forward or record the outcome.',
    summary: (o) => `${o.id} is due for a check (check_by ${o.check_by})`,
    grouped: false,
    check: (o, snap) => isCheckDue(o, snap),
  }),
  Object.freeze({
    code: 'dependency_broken',
    fix: 'Repair or replace the broken dependency, or remove the depends_on edge.',
    summary: (group, ids) => `Dependency ${group} is broken and blocks ${ids.length} objective(s)`,
    grouped: true,
    check: (o, snap) => isOpenObjective(o) && brokenDependencies(o, snap).length > 0,
  }),
]);

const invariantByCode = new Map(STATUS_INVARIANTS.map((i) => [i.code, i]));

// Compute every review for one read snapshot. `objectives` scopes
// the rows considered (the caller applies its route/visibility
// rule first; a grouped dependency review then lists only the
// scoped dependents and is omitted when none are in scope).
// Deterministic order: invariant code order above, then group,
// then first objective id.
export function computeStatusReviews(snapInput, { objectives = null } = {}) {
  const snap = normalizeStatusSnapshot(snapInput);
  const rows = (objectives ?? snap.objectives).filter((o) => o && o.id);
  const reviews = [];
  for (const inv of STATUS_INVARIANTS) {
    if (inv.grouped) continue;
    for (const o of rows) {
      if (inv.check(o, snap)) {
        reviews.push({
          code: inv.code, group: String(o.id), objective_ids: [String(o.id)],
          summary: inv.summary(o), fix: inv.fix,
        });
      }
    }
  }
  const depInv = invariantByCode.get('dependency_broken');
  const byDependency = new Map();
  for (const o of rows) {
    if (!isOpenObjective(o)) continue;
    for (const problem of brokenDependencies(o, snap)) {
      const entry = byDependency.get(problem.dependencyId)
        ?? { objectiveIds: new Set(), kinds: new Set() };
      entry.objectiveIds.add(String(o.id));
      entry.kinds.add(problem.kind);
      byDependency.set(problem.dependencyId, entry);
    }
  }
  for (const [group, entry] of byDependency) {
    const ids = [...entry.objectiveIds].sort();
    reviews.push({
      code: 'dependency_broken', group: String(group), objective_ids: ids,
      summary: depInv.summary(group, ids), fix: depInv.fix,
    });
  }
  reviews.sort((a, b) => (codeOrder.get(a.code) - codeOrder.get(b.code))
    || (a.group < b.group ? -1 : a.group > b.group ? 1 : 0)
    || (a.objective_ids[0] < b.objective_ids[0] ? -1 : a.objective_ids[0] > b.objective_ids[0] ? 1 : 0));
  return reviews;
}

// Review codes for one objective, in invariant order (including
// dependency_broken when any reachable dependency is broken).
export function statusReviewCodesForObjective(obj, snapInput) {
  const snap = normalizeStatusSnapshot(snapInput);
  const codes = [];
  for (const inv of STATUS_INVARIANTS) {
    if (inv.check(obj, snap)) codes.push(inv.code);
  }
  return codes;
}

// Invert a computed review list into objective_id -> [codes], in
// invariant order. Used by the board snapshot entries.
export function reviewCodesByObjective(reviews) {
  const byId = new Map();
  for (const r of reviews) {
    for (const oid of r.objective_ids) {
      const list = byId.get(oid) ?? [];
      list.push(r.code);
      byId.set(oid, list);
    }
  }
  for (const list of byId.values()) {
    list.sort((a, b) => codeOrder.get(a) - codeOrder.get(b));
  }
  return byId;
}

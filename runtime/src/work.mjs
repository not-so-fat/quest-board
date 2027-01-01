// Serve-mode work view, asks, objective context and board reads.
//
// Port of the read projections in src/quest_service/work.py
// (ServeHandlers.getWork / getAsks / getObjectiveContext / listClaims
// and the _Ctx evaluator) and ServiceHandlers.getBoard in
// service.py. Admission writes (claimObjective, createAttempt and
// the attempt transitions) stay stubbed in handlers.mjs; this
// module is read-only and never mutates the repository.
//
// Every handler runs inside ONE repo.atomic() read transaction:
// the revision and every collection the projection needs are
// captured up front, and all ranking/filtering then runs over
// those captured records only. A write that lands after the
// capture cannot leak into the response or move its revision;
// the next read sees it (a fresh signal changes the next read).
// The Node server dispatches handlers synchronously, so no other
// request can interleave mid-handler either way.

import { freezeRecord, isImmutableRecord } from './python-json.mjs';
import { ApiError } from './errors.mjs';
import { isValidSessionLabel } from './session-label.mjs';
import { questLeadOf, workLeadOf, routeForLead } from './quest-lead.mjs';
import { isStaleByUpdatedAt } from './settle.mjs';
import {
  invalidRowDiagnostic, partitionStoredRows, renderedEntryErrors, storedRowErrors,
} from './stored-validation.mjs';
// NOT-1752: the work view shares admission's terminal run-state set
// (including 'lost') and its attempt-evidence check, so the work
// view and claim agree that ended runs leave no in-flight blocker.
import { RESOLVED_ATTEMPT_STATES, TERMINAL_RUN_STATES, runEndedByAttemptEvidence } from './attempt.mjs';
// NOT-1768: status predicates (owner request, due check, dependency
// traversal, status reviews) live in one invariant table; this
// module only scopes rows and renders them.
import {
  askTimeOf, computeStatusReviews, depReasonsFromSnapshot,
  hasDueWait, isAskUnverifiable, isCheckDue, isNewerThanAsk, isOwnerRequest,
  isPastCheckBy, linkedResultsFor, normalizeStatusSnapshot,
  hasNewerAnswer, reviewCodesByObjective, waitingOnOf,
} from './status-invariants.mjs';
import { checkNamesRef, readable } from './lifecycle.mjs';
import { nextPtMidnightMs } from './clock.mjs';

export { TERMINAL_RUN_STATES };

export const ATTEMPT_TTL_SECONDS = 3600;
// A stored run or dealer-issue signal only authorizes treating its
// subject as ended/cleared while it is fresh: observed within this
// window of the read clock (the same 3600s horizon as the attempt
// TTL). A missing, stale or unobserved (no observed_at) terminal
// signal stays unknown and cannot clear the in-flight/dealer
// blocker or authorize dispatch; a fresh signal pushed afterwards
// changes the next read.
export const RUN_SIGNAL_TTL_SECONDS = 3600;
const FALLBACK_CLIENTS = ['codex', 'cursor', 'muse', 'claude'];
const ANY_CLIENT_ORDER = ['codex', 'claude'];
const LIVE_RUN_STATES = new Set([
  'running', 'live', 'pending', 'accepted', 'uncertain',
  'active', 'in-flight', 'inflight', 'queued', 'open',
]);
const GONE_STATES = new Set([
  'gone', 'dead', 'confirmed_gone', 'confirmed-gone', 'ended',
  'canceled', 'cancelled',
]);
const DATE_RE = /(\d{4}-\d{2}-\d{2})/;

const publicRows = new WeakMap();
const boardRows = new WeakMap();

export function cleanRecord(record) {
  if (publicRows.has(record)) return publicRows.get(record);
  if (record == null) return record;
  const out = {};
  for (const [k, v] of Object.entries(structuredClone(record))) {
    if (!k.startsWith('_')) out[k] = v;
  }
  if (isImmutableRecord(record)) publicRows.set(record, freezeRecord(out));
  return out;
}

function parseDt(value) {
  if (value == null) return null;
  if (typeof value === 'number' && Number.isFinite(value)) {
    return new Date(value * 1000);
  }
  if (value instanceof Date) return value;
  const text = String(value).trim();
  const ms = Date.parse(text.replace(/Z$/, '+00:00'));
  if (!Number.isNaN(ms)) return new Date(ms);
  const m = DATE_RE.exec(text);
  if (!m) return null;
  const dMs = Date.parse(`${m[1]}T00:00:00Z`);
  return Number.isNaN(dMs) ? null : new Date(dMs);
}

function parseDateStr(value) {
  if (!value) return null;
  const m = DATE_RE.exec(String(value));
  if (!m) return null;
  const [y, mo, d] = m[1].split('-').map(Number);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) {
    return null;
  }
  return m[1];
}

function idDate(oid) {
  const m = DATE_RE.exec(oid ?? '');
  return m ? m[1] : null;
}

function signalBody(signal) {
  const b = signal?.body;
  return b && typeof b === 'object' && !Array.isArray(b) ? b : {};
}

function signalStateOf(signal) {
  const b = signalBody(signal);
  const state = b.state || b.status || b.phase;
  return state ? String(state).toLowerCase() : null;
}

// A client-cap signal reporting used >= limit has exhausted its
// plan window even when the producer did not also set a capped
// flag: the service holds the client exactly as the board's
// tools derivation reads the same counters (tack.tools.v1).
function exhaustedByNumbers(body) {
  const usedRaw = body.used ?? body.usage_used ?? body.used_units;
  const limitRaw = body.limit ?? body.usage_limit ?? body.limit_units;
  if (usedRaw == null || limitRaw == null) return false;
  const used = Number(usedRaw);
  const limit = Number(limitRaw);
  return Number.isFinite(used) && Number.isFinite(limit) && limit > 0 && used >= limit;
}

// Capture one consistent read snapshot inside a single atomic
// transaction. repo.atomic joins an outer transaction when the
// caller already opened one (nested calls join, as in Python).
export function captureReadSnapshot(repo, leader = null, boardOnly = false) {
  return repo.atomic(() => {
    const objectives = repo.projectionRows?.('objectives') ?? repo.listObjectives();
    const revision = repo.revision;
    const goals = repo.listGoals();
    const quests = repo.listQuests();
    const attempts = repo.projectionRows?.('attempts') ?? repo.listAttempts();
    const claims = repo.projectionRows?.('claims') ?? repo.listClaims();
    let results = null;
    try {
      results = typeof repo.listResults === 'function' ? (repo.projectionRows?.('results') ?? repo.listResults()) : null;
    } catch {
      results = null;
    }
    const signals = (repo.projectionRows?.('signals') ?? repo.listSignals());
    const objectiveEvents = [];
    // NOT-1768 failure mode: events that cannot be read for one
    // objective are captured by id and named in diagnostics by the
    // readers, never silently treated as a clean empty history.
    const eventErrors = [];
    if (repo.projectionRows) {
      try {
        for (const ev of repo.projectionRows('objective_events') ?? []) {
          objectiveEvents.push(ev);
        }
      } catch (e) {
        for (const o of objectives) {
          eventErrors.push({ objective_id: o.id, message: String(e?.message ?? e) });
        }
      }
    } else {
      for (const o of objectives) {
        try {
          objectiveEvents.push(...(repo.listObjectiveEvents(o.id) ?? []));
        } catch (e) {
          eventErrors.push({ objective_id: o.id, message: String(e?.message ?? e) });
        }
      }
    }
    const focusRec = leader ? repo.getFocus(leader) : null;
    const autoStartRec = leader ? repo.getSetting('auto_start', leader) : null;
    const focusHistoryRec = leader ? repo.getSetting('focus_history', leader) : null;
    // NOT-1913: journal events ride the same captured snapshot so
    // finished_open can see leader writes (objective.updated /
    // objective.recorded / quest.updated) and quest creation without
    // a second read. Adapters without listEvents read as empty. A
    // failed read is captured with its cause and named in the work
    // response diagnostics: the finished_open list is then partial
    // (leader touches may be missing), never silently so.
    let journalEvents = [];
    let journalError = null;
    try {
      journalEvents = typeof repo.listEvents === 'function' ? (repo.listEvents() ?? []) : [];
    } catch (e) {
      journalEvents = [];
      journalError = String(e?.message ?? e);
    }
    return {
      revision, objectives, goals, quests, attempts, claims, results,
      signals, objectiveEvents, eventErrors, focusRec, autoStartRec, focusHistoryRec,
      journalEvents, journalError,
    };
  });
}

class WorkCtx {
  constructor(repo, clock, snap, leader) {
    this.repo = repo;
    this.clock = clock;
    this.leader = leader;
    this.revision = snap.revision;
    this.today = clock.todayIso();
    this.nowDt = parseDt(clock.nowIso());
    // NOT-1709: objectives that fail the Objective schema are left
    // out of every projection built on this context and reported in
    // `diagnostics` (this leader's rows only), so one invalid stored
    // row cannot break the work/asks/board lists. Evaluation over
    // the remaining rows is unchanged; a dependency on an omitted
    // row reads as a missing dependency.
    const objParts = partitionStoredRows('objective', snap.objectives);
    this.objectives = objParts.valid;
    this.diagnostics = partitionStoredRows(
      'objective',
      snap.objectives.filter((o) => leader == null || o.leader === leader),
    ).diagnostics;
    this.byId = new Map(this.objectives.map((o) => [o.id, o]));
    this.goals = new Map(snap.goals.map((g) => [g.id, g]));
    this.quests = new Map(snap.quests.map((q) => [q.id, q]));
    this.attempts = snap.attempts;
    this.attemptsById = new Map(this.attempts.map((a) => [a.id, a]));
    this.attemptsByObj = new Map();
    for (const a of this.attempts) {
      const list = this.attemptsByObj.get(a.objective_id) ?? [];
      list.push(a);
      this.attemptsByObj.set(a.objective_id, list);
    }
    this.claims = snap.claims;
    this.resultsByRun = new Map();
    this.resultsListed = snap.results != null;
    if (this.resultsListed) {
      for (const rec of snap.results) {
        if (rec && typeof rec === 'object' && rec.run != null) {
          this.resultsByRun.set(rec.run, rec);
        }
      }
    }
    this.signalsByKind = new Map();
    for (const s of snap.signals) {
      const list = this.signalsByKind.get(s.kind) ?? [];
      list.push(s);
      this.signalsByKind.set(s.kind, list);
    }
    this.runSignals = new Map((this.signalsByKind.get('run') ?? []).map((s) => [s.key, s]));
    this.sessionSignals = new Map((this.signalsByKind.get('session') ?? []).map((s) => [s.key, s]));
    this.objectiveEvents = snap.objectiveEvents;
    this.journalEvents = snap.journalEvents ?? [];
    this.journalError = snap.journalError ?? null;
    this.eventErrors = snap.eventErrors ?? [];
    this.focusRec = snap.focusRec;
    this.autoStartSetting = snap.autoStartRec;
    this.cappedClients = this._cappedClients();
    this.evidenceIds = new Set();
    for (const ev of this.objectiveEvents) {
      if (ev.kind === 'evidence') this.evidenceIds.add(ev.objective_id);
    }
    for (const o of this.objectives) {
      if (o.extra?.evidence) this.evidenceIds.add(o.id);
    }
  }

  _cappedClients() {
    const capped = new Set();
    for (const s of this.signalsByKind.get('client-cap') ?? []) {
      const body = signalBody(s);
      const client = s.key || body.client;
      if (!client) continue;
      const untilRaw = body.until || body.capped_until || body.until_at || body.blocked_until;
      if (untilRaw != null) {
        const untilDt = parseDt(untilRaw);
        if (untilDt && this.nowDt && untilDt.getTime() > this.nowDt.getTime()) {
          capped.add(client);
        } else if (untilDt && parseDateStr(untilRaw) != null
          && String(untilRaw).slice(0, 10) >= this.today
          && String(untilRaw).length <= 10) {
          capped.add(client);
        }
        continue;
      }
      if (body.cap != null || body.capped || body.disabled
        || body.slots === 0 || ['capped', 'full', 'blocked', 'exhausted'].includes(signalStateOf(s))
        || exhaustedByNumbers(body)) {
        capped.add(client);
      }
    }
    return capped;
  }

  sessionSignal(sessionId) {
    if (!sessionId) return null;
    const direct = this.sessionSignals.get(sessionId);
    if (direct) return direct;
    for (const s of this.signalsByKind.get('session') ?? []) {
      const body = signalBody(s);
      if ([body.session, body.id, body.key].includes(sessionId)) return s;
    }
    return null;
  }

  sessionIsMain(sessionId) {
    const sig = this.sessionSignal(sessionId);
    if (!sig) return false;
    const body = signalBody(sig);
    return Boolean(body.main || body.is_main || body.verified_main
      || body.is_verified_main || body.role === 'main');
  }

  sessionConfirmedGone(sessionId) {
    const sig = this.sessionSignal(sessionId);
    if (!sig) return false;
    const body = signalBody(sig);
    if (body.confirmed_gone || body.gone_confirmed) return true;
    if (body.gone === true) return true;
    return GONE_STATES.has(signalStateOf(sig));
  }

  focusFor(leader) {
    // The snapshot captures focus for the request leader; the
    // context reader's leader is that same leader (objectives are
    // leader-scoped before evaluation). A captured absence is an
    // empty focus: never reread the repository here, or a focus
    // written after the snapshot transaction ended could re-tier
    // and reorder a response that still carries the earlier
    // captured revision. No focus was captured for any other
    // leader either, so it likewise reads as empty in this snapshot.
    if (leader === this.leader && this.focusRec) {
      return [...(this.focusRec.focus ?? [])];
    }
    return [];
  }

  autoStartRec(leader) {
    if (leader === this.leader && this.autoStartSetting) return this.autoStartSetting;
    if (leader === this.leader) return { leader, enabled: true, version: 1 };
    const rec = this.repo.getSetting('auto_start', leader);
    return rec ?? { leader, enabled: true, version: 1 };
  }

  attemptExpired(attempt) {
    if (!attempt || !['pending', 'uncertain'].includes(attempt.state)) return false;
    const created = parseDt(attempt.created_at || attempt.updated_at);
    if (!created || !this.nowDt) return false;
    return (this.nowDt.getTime() - created.getTime()) / 1000 > ATTEMPT_TTL_SECONDS;
  }

  unresolvedAttempts(objectiveId) {
    const out = [];
    for (const a of this.attemptsByObj.get(objectiveId) ?? []) {
      if (['pending', 'uncertain'].includes(a.state) && !this.attemptExpired(a)) out.push(a);
      else if (a.state === 'accepted') out.push(a);
    }
    return out;
  }

  signalFresh(sig) {
    if (!sig || !this.nowDt) return false;
    const observed = parseDt(sig.observed_at);
    if (!observed) return false;
    const ageSeconds = (this.nowDt.getTime() - observed.getTime()) / 1000;
    return ageSeconds >= 0 && ageSeconds <= RUN_SIGNAL_TTL_SECONDS;
  }

  runSignalFresh(sig) {
    return this.signalFresh(sig);
  }

  runEnded(run, objective = null) {
    if (!run) return false;
    if (objective) {
      const last = objective.extra?.last_run_end;
      if (last && typeof last === 'object' && last.run === run) return true;
      // NOT-1752 shared attempt evidence: a resolved owning attempt,
      // or a later resolved attempt on the same objective superseding
      // this run, ends it even when the only run signal is an old
      // 'running' (or absent) and last_run_end names a different run.
      if (runEndedByAttemptEvidence(this, objective, run)) return true;
    }
    const sig = this.runSignals.get(run);
    if (sig) return this.runSignalFresh(sig) && TERMINAL_RUN_STATES.has(signalStateOf(sig));
    return false;
  }

  linkedRuns(obj) {
    const runs = [];
    for (const a of this.attemptsByObj.get(obj.id) ?? []) {
      if (a.run && !runs.includes(a.run)) runs.push(a.run);
    }
    for (const c of this.claims) {
      if (c.objective_id === obj.id && c.run && !runs.includes(c.run)) runs.push(c.run);
    }
    const extra = obj.extra ?? {};
    for (const field of ['run', 'last_run', 'current_run']) {
      if (extra[field] && !runs.includes(extra[field])) runs.push(extra[field]);
    }
    return runs;
  }

  runInflight(obj) {
    const inflight = [];
    const unknown = [];
    for (const run of this.linkedRuns(obj)) {
      if (this.runEnded(run, obj)) continue;
      if (!this.runSignalFresh(this.runSignals.get(run))) unknown.push(run);
      inflight.push(run);
    }
    return { inflight, unknown };
  }

  resultForRun(run) {
    if (run == null) return null;
    const rec = this.resultsByRun.get(run);
    if (rec != null || this.resultsListed) return rec ?? null;
    try { return this.repo.getResult(run) ?? null; } catch { return null; }
  }

  static resultMatchesAttempt(rec, attemptId) {
    if (!attemptId) return false;
    if (rec.run === attemptId) return true;
    const extra = rec.extra ?? {};
    const result = rec.result && typeof rec.result === 'object' ? rec.result : {};
    return [extra.idempotency_key, extra.attempt_id,
      result.idempotency_key, result.attempt_id].includes(attemptId);
  }

  hasCurrentResult(obj) {
    const attempts = this.attemptsByObj.get(obj.id) ?? [];
    if (attempts.length > 0) {
      const latest = attempts[attempts.length - 1];
      for (const rec of this.resultsByRun.values()) {
        if (WorkCtx.resultMatchesAttempt(rec, latest.id)) return true;
      }
      if (this.resultForRun(latest.run) != null) return true;
      for (const claim of this.claims) {
        if (claim.objective_id !== obj.id) continue;
        if (claim.attempt_id !== latest.id) continue;
        if (this.resultForRun(claim.run) != null) return true;
      }
      return false;
    }
    for (const rec of this.resultsByRun.values()) {
      const result = rec.result;
      if (!result || typeof result !== 'object') continue;
      const extra = rec.extra ?? {};
      if ([result.ledger, result.objective_id, extra.objective_id].includes(obj.id)) return true;
    }
    const lastEnd = obj.extra?.last_run_end;
    if (lastEnd && typeof lastEnd === 'object'
      && this.resultForRun(lastEnd.run) != null) return true;
    for (const claim of this.claims) {
      if (claim.objective_id === obj.id
        && this.resultForRun(claim.run) != null) return true;
    }
    return false;
  }

  claimActive(claim) {
    const obj = this.byId.get(claim.objective_id);
    if (obj && ['done', 'canceled'].includes(obj.status)) return false;
    const attempt = this.attemptsById.get(claim.attempt_id || '');
    if (attempt) {
      if (['failed', 'complete'].includes(attempt.state)) return false;
      if (['pending', 'uncertain'].includes(attempt.state) && this.attemptExpired(attempt)) return false;
      const run = claim.run || attempt.run;
      if (run && this.runEnded(run, obj)) return false;
      return true;
    }
    if (claim.run && this.runEnded(claim.run, obj)) return false;
    return true;
  }

  activeClaims() {
    return this.claims.filter((c) => this.claimActive(c));
  }

  dealerInfo(obj) {
    const field = obj.dealer_issue;
    const matched = [];
    for (const s of this.signalsByKind.get('dealer-issue') ?? []) {
      const body = signalBody(s);
      if (s.key === field || s.key === obj.id
        || (field && s.key === field)
        || body.objective_id === obj.id
        || (field && body.dealer_issue === field)
        || (field && body.issue === field)) {
        matched.push(s);
      }
    }
    // Only a fresh terminal dealer signal clears the link. A stale
    // or unobserved (no observed_at) matched signal stays unknown
    // and blocks a fresh start exactly like a missing one: an old
    // stored 'done' must not authorize dispatch (mirrors runEnded).
    const fresh = matched.filter((s) => this.signalFresh(s));
    const stale = fresh.length !== matched.length;
    const states = fresh.map((s) => signalStateOf(s));
    const dealerTerminal = new Set([...TERMINAL_RUN_STATES,
      'merged', 'closed', 'done', 'gone', 'confirmed_gone', 'confirmed-gone']);
    const terminal = matched.length > 0 && !stale
      && states.every((s) => dealerTerminal.has(s));
    const live = states.some((s) => s == null || LIVE_RUN_STATES.has(s));
    const linked = Boolean(field || matched.length > 0);
    const blocks = linked && (live || matched.length === 0 || stale);
    const unknown = Boolean(stale || (field && matched.length === 0));
    return {
      linked, blocksFresh: Boolean(blocks && !terminal), live, unknown, terminal, signals: matched,
    };
  }

  depReasons(obj) {
    // Shared traversal (NOT-1768): every reachable descendant must
    // exist, be done (never canceled) and carry evidence for a
    // fresh start; the review side of the same traversal (broken
    // dependencies) lives in status-invariants.mjs too.
    return depReasonsFromSnapshot(this.statusSnapshot(), obj);
  }

  // The one read snapshot the status invariant table evaluates:
  // valid objectives only (an invalid dependency reads as missing,
  // exactly as the diagnostics note), captured events, attempts,
  // claims and stored results, with unreadable-event objectives
  // named so supersession never guesses from a partial history.
  statusSnapshot() {
    if (this._statusSnap) return this._statusSnap;
    this._statusSnap = normalizeStatusSnapshot({
      today: this.today,
      objectives: this.objectives,
      byId: this.byId,
      evidenceIds: this.evidenceIds,
      objectiveEvents: this.objectiveEvents,
      attemptsByObj: this.attemptsByObj,
      claims: this.claims,
      results: [...this.resultsByRun.values()],
      unreadableObjectiveIds: this.eventErrors.map((e) => e.objective_id),
    });
    return this._statusSnap;
  }

  otherOpenKeyHolders(obj) {
    const holders = [];
    const myKeys = new Set(obj.keys ?? []);
    if (myKeys.size === 0) return holders;
    for (const other of this.objectives) {
      if (other.id === obj.id) continue;
      if (['done', 'canceled'].includes(other.status)) continue;
      const shared = [...myKeys].filter((k) => (other.keys ?? []).includes(k)).sort();
      for (const k of shared) holders.push([k, other]);
    }
    return holders;
  }

  objectiveEventsFor(objectiveId, kind = null) {
    return this.objectiveEvents.filter(
      (e) => e.objective_id === objectiveId && (kind == null || e.kind === kind),
    );
  }

  // ----- NOT-1913: finished-but-open -----
  // Read-only union of facts the work view already derives. Signal
  // freshness (the 3600s dispatch horizon) deliberately does not
  // apply here: a terminal signal observed hours ago is exactly a
  // missed completion the leader must still see, with `since` taken
  // from the stored fact itself. `since` is the newest qualifying
  // fact time, so a leader write after it clears the row and a
  // later fact can put it back with a later since.
  finishedRunEndMs(obj) {
    const cands = [];
    const push = (v) => { const ms = finishedInstantMs(v); if (ms != null) cands.push(ms); };
    const last = obj.extra?.last_run_end;
    if (last && typeof last === 'object') push(last.at);
    for (const run of this.linkedRuns(obj)) {
      const sig = this.runSignals.get(run);
      if (sig && TERMINAL_RUN_STATES.has(signalStateOf(sig))) push(sig.observed_at);
      const rec = this.resultForRun(run);
      if (rec) { const ms = finishedResultMs(rec); if (ms != null) cands.push(ms); }
    }
    for (const rec of linkedResultsFor(obj, this.statusSnapshot())) {
      const ms = finishedResultMs(rec);
      if (ms != null) cands.push(ms);
    }
    return cands.length ? Math.max(...cands) : null;
  }

  runEndedFinished(run, obj) {
    if (!run) return false;
    const last = obj.extra?.last_run_end;
    if (last && typeof last === 'object' && last.run === run) return true;
    const sig = this.runSignals.get(run);
    if (sig && TERMINAL_RUN_STATES.has(signalStateOf(sig))) return true;
    return this.resultForRun(run) != null;
  }

  liveAttemptFinished(obj) {
    for (const a of this.attemptsByObj.get(obj.id) ?? []) {
      if (['pending', 'uncertain'].includes(a.state) && !this.attemptExpired(a)) return true;
      if (a.state === 'accepted') {
        if (!a.run || !this.runEndedFinished(a.run, obj)) return true;
      }
    }
    return false;
  }

  dealerDoneMs(obj) {
    // dealer_done is only the signal for the objective's own
    // dealer_issue: a signal keyed by (or naming) the objective id
    // that dealerInfo also matches for dispatch purposes counts
    // here only when it actually names that dealer_issue.
    const field = obj.dealer_issue;
    if (!field) return null;
    const cands = [];
    for (const s of this.signalsByKind.get('dealer-issue') ?? []) {
      const body = signalBody(s);
      if (!(s.key === field || body.dealer_issue === field
        || body.issue === field)) continue;
      if (!['done', 'merged'].includes(signalStateOf(s))) continue;
      for (const v of [s.observed_at, body.done_at, body.merged_at, body.completed_at, body.at]) {
        const ms = finishedInstantMs(v);
        if (ms != null) { cands.push(ms); break; }
      }
    }
    return cands.length ? Math.max(...cands) : null;
  }

  ownerAnswerMs(obj) {
    // Fail closed when events could not be read (the diagnostics
    // note names the objective): no answer is guessed from a
    // partial history, matching the status invariants.
    if (this.eventErrors.some((e) => e.objective_id === obj.id)) return null;
    // No concrete-ask gate: the normal answer write clears the
    // stored ask when it records the answer (lifecycle.mjs
    // answerObjective), so requiring one here would drop exactly
    // the rows this reason exists for. The ask time survives as
    // asked_at (falling back to the ask_updated stamp the answer
    // write leaves), and a row still needs an answer newer than
    // that ask time — an objective that was never asked has no
    // ask time and no row.
    const asked = askTimeOf(obj);
    if (asked == null) return null;
    const raws = [];
    for (const ev of this.objectiveEventsFor(obj.id, 'answer')) {
      raws.push(ev.at || ev.created_at || ev.extra?.date || ev.date);
    }
    for (const source of [obj.extra?.answers, obj.answers]) {
      for (const ans of source ?? []) {
        raws.push(typeof ans === 'string' ? ans
          : (ans?.at || ans?.created_at || ans?.extra?.date || ans?.date));
      }
    }
    const cands = raws
      .filter((raw) => raw != null && isNewerThanAsk(asked, raw))
      .map((raw) => finishedInstantMs(raw))
      .filter((ms) => ms != null);
    return cands.length ? Math.max(...cands) : null;
  }

  leaderTouchMs(obj, includeAnswers = true) {
    const cands = [];
    const push = (v) => { const ms = finishedInstantMs(v); if (ms != null) cands.push(ms); };
    for (const ev of this.objectiveEventsFor(obj.id)) {
      if (ev.kind === 'evidence' && !isSettlementEvidence(ev)) {
        const ms = finishedEventMs(ev);
        if (ms != null) cands.push(ms);
      } else if (ev.kind === 'answer' && includeAnswers) {
        const ms = finishedEventMs(ev);
        if (ms != null) cands.push(ms);
      }
    }
    for (const je of this.journalEvents) {
      if (je.entity_id !== obj.id) continue;
      if (['objective.updated', 'objective.recorded'].includes(je.type)) push(je.at);
      else if (je.type === 'objective.answer' && includeAnswers) push(je.at);
    }
    push(obj.updated_at);
    push(obj.extra?.updated_at);
    return cands.length ? Math.max(...cands) : null;
  }

  touchedAtOrAfter(obj, sinceMs, includeAnswers = true) {
    const touch = this.leaderTouchMs(obj, includeAnswers);
    return touch != null && touch >= sinceMs;
  }

  // NOT-1932: when a quest closed (done or dropped), for the
  // quest_closed finished-but-open row. The journal close events are
  // the primary fact; the stored close dates cover rows closed
  // before journal capture. Newest wins so a reopen-then-close-again
  // quest rows from its latest close, matching the newest-fact rule
  // of every other row. The quest's own update stamp is never a
  // close fact: an unrelated edit to a closed quest must not move
  // `since` or restore a row a leader touch already dismissed.
  questClosedMs(quest) {
    const cands = [];
    const push = (v) => { const ms = finishedInstantMs(v); if (ms != null) cands.push(ms); };
    const pushDate = (v) => {
      const d = parseDateStr(v);
      if (d) cands.push(Date.parse(`${d}T00:00:00Z`));
      else push(v);
    };
    for (const je of this.journalEvents) {
      if (je.entity_id !== quest.id) continue;
      if (['quest.closed', 'quest.dropped'].includes(je.type)) push(je.at);
    }
    pushDate(quest.done);
    pushDate(quest.extra?.closed_date);
    pushDate(quest.extra?.done_date);
    return cands.length ? Math.max(...cands) : null;
  }

  finishedObjectiveRows(obj) {
    if (['done', 'canceled'].includes(obj.status)) return [];
    const objQuest = obj.quest && obj.quest !== 'misc' ? this.quests.get(obj.quest) : null;
    // NOT-1932: a paused quest stays off the finished-but-open list
    // entirely — nobody works on it, so its objectives row nothing
    // there either. Resume restores the rows from their stored facts.
    if (objQuest && objQuest.state === 'paused') return [];
    const rows = [];
    const add = (reason, ms, detail) => rows.push({
      kind: 'objective', id: obj.id, reason, _ms: ms, detail,
    });
    const runMs = this.finishedRunEndMs(obj);
    if (runMs != null && !this.touchedAtOrAfter(obj, runMs)) {
      add('run_ended', runMs, `a run ended for ${obj.id} and it is still open`);
    }
    const dealerMs = this.dealerDoneMs(obj);
    if (dealerMs != null && !this.touchedAtOrAfter(obj, dealerMs)) {
      add('dealer_done', dealerMs, `dealer signal says done or merged for ${obj.id} and it is still open`);
    }
    // The triggering answer is the fact, not a leader touch, so
    // answers never clear this row; evidence, a record or an
    // update at/after the answer do.
    const answerMs = this.ownerAnswerMs(obj);
    if (answerMs != null && !this.touchedAtOrAfter(obj, answerMs, false)) {
      add('owner_answered', answerMs, `owner answered ${obj.id} and it is still open`);
    }
    const checkDate = parseDateStr(obj.check_by);
    if (checkDate && checkDate <= this.today) {
      const ms = Date.parse(`${checkDate}T00:00:00Z`);
      if (!Number.isNaN(ms) && !this.touchedAtOrAfter(obj, ms)) {
        add('wait_date_passed', ms, `check_by passed for ${obj.id} and it is still open`);
      }
    }
    // NOT-1932: an open objective on a closed quest (done or dropped)
    // is finished-but-open for leader action; closing the quest
    // touched no objective, so the row stands until the leader
    // writes to the objective or the quest reopens.
    if (objQuest && (objQuest.state === 'done' || objQuest.state === 'dropped')) {
      const ms = this.questClosedMs(objQuest);
      if (ms != null && !this.touchedAtOrAfter(obj, ms)) {
        add('quest_closed', ms, `${obj.id} is open on closed quest ${objQuest.id}`);
      }
    }
    return rows;
  }

  questCloseMs(obj) {
    const cands = [];
    const push = (v) => { const ms = finishedInstantMs(v); if (ms != null) cands.push(ms); };
    const extra = obj.extra ?? {};
    for (const v of [extra.done_date, extra.done_at, extra.closed_at,
      extra.canceled_at, extra.cancelled_at, obj.updated_at, extra.updated_at]) {
      push(v);
    }
    for (const je of this.journalEvents) {
      if (je.entity_id !== obj.id) continue;
      if (je.type === 'objective.recorded'
        && ['done', 'canceled'].includes(je.body?.status)) push(je.at);
      else if (je.type === 'objective.interrupted_grade' && je.body?.outcome === 'done') push(je.at);
    }
    return cands.length ? Math.max(...cands) : null;
  }

  questCreationMs(quest) {
    const preferred = [];
    const push = (list, v) => { const ms = finishedInstantMs(v); if (ms != null) list.push(ms); };
    push(preferred, quest.created_at);
    push(preferred, quest.extra?.created_at);
    push(preferred, quest.extra?.date);
    for (const je of this.journalEvents) {
      if (je.entity_id === quest.id && je.type === 'quest.created') push(preferred, je.at);
    }
    for (const h of quest.extra?.history ?? []) push(preferred, h?.at);
    if (preferred.length) return Math.min(...preferred);
    const rest = [];
    push(rest, quest.updated_at);
    push(rest, quest.extra?.updated_at);
    return rest.length ? Math.min(...rest) : null;
  }

  questTouchMs(quest) {
    const cands = [];
    for (const je of this.journalEvents) {
      if (je.entity_id !== quest.id || je.type !== 'quest.updated') continue;
      // NOT-1932: a pause/resume/reopen transition write (its fields
      // carry `state`) is the leader changing eligibility, not
      // dismissing the row — resume restores finished-but-open
      // eligibility from the stored facts, so it must not clear them.
      if (Array.isArray(je.body?.fields) && je.body.fields.includes('state')) continue;
      const ms = finishedInstantMs(je.at);
      if (ms != null) cands.push(ms);
    }
    return cands.length ? Math.max(...cands) : null;
  }

  finishedQuestRows(quest) {
    const state = quest.state ?? 'active';
    if (state !== 'active') return [];
    const rows = [];
    const inQuest = this.objectives.filter(
      (o) => o.leader === quest.leader && o.quest === quest.id,
    );
    const openObjs = inQuest.filter((o) => !['done', 'canceled'].includes(o.status));
    const namedWait = (o) => {
      const w = waitingOnOf(o);
      return (w != null && w !== 'none') || Boolean(parseDateStr(o.check_by) || o.check_by);
    };
    const idle = openObjs.length === 0
      || openObjs.every((o) => !this.liveAttemptFinished(o) && !namedWait(o));
    if (idle) {
      const cands = [];
      for (const o of inQuest) {
        if (['done', 'canceled'].includes(o.status)) {
          const cm = this.questCloseMs(o);
          if (cm != null) cands.push(cm);
        }
        const rm = this.finishedRunEndMs(o);
        if (rm != null) cands.push(rm);
      }
      let sinceMs = cands.length ? Math.max(...cands) : this.questCreationMs(quest);
      if (sinceMs == null) {
        const acts = [];
        for (const o of inQuest) {
          for (const v of [o.updated_at, o.extra?.updated_at]) {
            const ms = finishedInstantMs(v);
            if (ms != null) acts.push(ms);
          }
          for (const a of this.attemptsByObj.get(o.id) ?? []) {
            for (const v of [a.created_at, a.updated_at]) {
              const ms = finishedInstantMs(v);
              if (ms != null) acts.push(ms);
            }
          }
        }
        sinceMs = acts.length ? Math.min(...acts)
          : (this.nowDt ? this.nowDt.getTime() : null);
      }
      if (sinceMs != null) {
        const touch = this.questTouchMs(quest);
        if (touch == null || touch < sinceMs) {
          rows.push({
            kind: 'quest', id: quest.id, reason: 'quest_idle', _ms: sinceMs,
            detail: `quest ${quest.id} is idle and still open`,
          });
        }
      }
    }
    const byDate = parseDateStr(quest.by);
    if (byDate && byDate < this.today) {
      const sinceMs = Date.parse(`${byDate}T00:00:00Z`) + 86400000;
      const touch = this.questTouchMs(quest);
      if (touch == null || touch < sinceMs) {
        rows.push({
          kind: 'quest', id: quest.id, reason: 'quest_past_date', _ms: sinceMs,
          detail: `quest ${quest.id} is past its by date and still open`,
        });
      }
    }
    return rows;
  }

  finishedOpen(visibleObjs, leader) {
    const rows = [];
    for (const o of visibleObjs) rows.push(...this.finishedObjectiveRows(o));
    for (const q of this.quests.values()) {
      if (q.leader === leader) rows.push(...this.finishedQuestRows(q));
    }
    rows.sort((a, b) => (a._ms - b._ms)
      || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
      || (a.reason < b.reason ? -1 : a.reason > b.reason ? 1 : 0));
    return rows.map(({ _ms, ...row }) => ({ ...row, since: finishedFmtUtc(_ms) }))
      .map(({ kind, id, reason, since, detail }) => ({ kind, id, reason, since, detail }));
  }
}

// NOT-1913 time helpers: instants in epoch ms, rendered as
// whole-second ISO-8601 UTC (the Python mirror renders identically).
function finishedInstantMs(value) {
  const d = parseDt(value);
  return d && !Number.isNaN(d.getTime()) ? d.getTime() : null;
}

function finishedFmtUtc(ms) {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function finishedEventMs(ev) {
  return finishedInstantMs(ev.at || ev.created_at || ev.extra?.date || ev.date);
}

function finishedResultMs(rec) {
  const result = rec?.result && typeof rec.result === 'object' ? rec.result : {};
  const extra = rec?.extra && typeof rec.extra === 'object' ? rec.extra : {};
  return finishedInstantMs(
    rec?.received_at || rec?.stored_at || rec?.created_at || rec?.at
    || result.received_at || result.completed_at || result.at
    || extra.received_at || extra.date,
  );
}

// Evidence lines settlement itself appends (run-end, record and
// interrupted-grade lines) are system facts, not a leader saying
// why the row stays open, so they never clear a finished_open row.
// Settlement marks its lines with a recorded origin at write time;
// the leader evidence endpoint accepts arbitrary text, so the
// wording of a line must never decide this — a leader line reading
// "run-end review pending" still clears, and only the recorded
// origin distinguishes the two.
function isSettlementEvidence(ev) {
  if (!ev || typeof ev !== 'object') return false;
  return ev.origin === 'settlement' || ev._origin === 'settlement'
    || ev.extra?.origin === 'settlement';
}

function eventErrorDiagnostics(eventErrors) {
  return (eventErrors ?? []).map((e) => ({
    id: e.objective_id,
    objective_id: e.objective_id,
    kind: 'objective',
    code: 'objective_events_unreadable',
    path: '/',
    message: `objective events could not be read: ${e.message}`,
    errors: [{ path: '/', message: e.message }],
  }));
}

// NOT-1913: a failed journal read makes finished_open partial
// (leader record/update touches and quest touches/creation may be
// missing), so the read names its cause here instead of silently
// returning rows as if every touch had been seen.
function journalErrorDiagnostics(journalError) {
  if (!journalError) return [];
  return [{
    id: null,
    kind: 'journal',
    code: 'journal_events_unreadable',
    path: '/',
    message: `journal events could not be read: ${journalError}`,
    errors: [{ path: '/', message: journalError }],
  }];
}

function callerOf(ectx, token, explicitLabel = undefined) {
  const isAdmin = (token?.scopes ?? []).includes('admin');
  // HF-1 (NOT-1695): an explicit ?session= label wins over any legacy
  // token session (even old main metadata) — main-ness is then derived
  // from the label's own signal, never inferred from the token. With
  // no label (undefined) the legacy token-bound caller is preserved
  // unchanged. A present query label is validated like a JSON body
  // label: a malformed or empty value is refused, never accepted and
  // never falling back to the token session.
  const explicitMode = explicitLabel !== undefined;
  if (explicitMode && !isValidSessionLabel(explicitLabel)) {
    throw new ApiError(422, 'validation_failed',
      'session must be an opaque runtime:id label', 'session');
  }
  const session = explicitMode ? explicitLabel : (token?.session ?? null);
  return {
    session,
    explicitMode,
    isMain: session ? ectx.sessionIsMain(session) : false,
    adminNoSession: Boolean(!explicitMode && session == null && isAdmin),
    isAdmin,
  };
}

function legacyVisible(ectx, obj, caller) {
  if (caller.adminNoSession) return true;
  const session = caller.session;
  if (session == null) return false;
  const target = obj.session;
  if (caller.explicitMode) {
    // Labelled (Quest-mode) caller: its own chat plus the unlabeled
    // shared pool. Main is never inferred — a blank row is not main's,
    // and another chat's row never releases to a labelled caller.
    if (!target) return true;
    return target === session;
  }
  if (target && target === session) return true;
  if (!target) return caller.isMain;
  return Boolean(caller.isMain && ectx.sessionConfirmedGone(target));
}

function questRoute(ectx, obj, caller) {
  const quest = obj.quest ? ectx.quests.get(obj.quest) : null;
  const { present, lead } = workLeadOf(obj, quest, id => ectx.sessionConfirmedGone(id), caller.explicitMode);
  return routeForLead({
    present, lead,
    leadEnded: lead ? ectx.sessionConfirmedGone(lead) : false,
    callerSession: caller.session,
    callerIsMain: caller.isMain,
    adminNoSession: caller.adminNoSession,
  });
}

function visible(ectx, obj, caller) {
  const route = questRoute(ectx, obj, caller);
  if (route.present) return route.visible;
  return legacyVisible(ectx, obj, caller);
}

function isUptime(obj) {
  for (const k of obj.keys ?? []) {
    const s = String(k);
    if (s.startsWith('box:') || s.startsWith('uptime:') || s === 'uptime' || s === 'box') return true;
  }
  if ((obj.extra ?? {}).kind === 'uptime' || obj.form === 'uptime') return true;
  const text = `${obj.title ?? ''} ${obj.label ?? ''}`.toLowerCase();
  return ['uptime', 'outage', 'incident'].some((w) => text.includes(w));
}

function tierOf(ectx, obj, focus) {
  if (obj.status === 'review') return 0;
  // NOT-1623/NOT-1768: only a due *waiting* item is a tier-0 handle
  // row (shared due-wait predicate); a merely overdue ordinary
  // active item keeps its normal tier.
  if (hasDueWait(obj, ectx.today)) return 0;
  if (isUptime(obj)) return 1;
  if (focus.includes(obj.quest)) return 2;
  return 3;
}

function assignedClient(ectx, obj, tier) {
  if (tier === 0 && obj.status === 'review') return null;
  const preferred = obj.client;
  const capped = ectx.cappedClients;
  let order;
  if (preferred && preferred !== 'any') {
    if (!capped.has(preferred)) return preferred;
    const chains = {
      codex: ['cursor', 'muse', 'claude'],
      claude: ['cursor', 'muse', 'codex'],
      cursor: ['codex', 'muse', 'claude'],
      muse: ['codex', 'cursor', 'claude'],
    };
    order = chains[preferred] ?? FALLBACK_CLIENTS;
  } else if (preferred === 'any') {
    order = [...ANY_CLIENT_ORDER, ...FALLBACK_CLIENTS.filter((c) => !ANY_CLIENT_ORDER.includes(c))];
  } else {
    order = FALLBACK_CLIENTS;
  }
  for (const c of order) {
    if (!capped.has(c) && c !== preferred) return c;
  }
  return null;
}

function goalFor(ectx, obj) {
  const quest = ectx.quests.get(obj.quest || '') ?? null;
  const goalId = obj.goal_id || (quest ? quest.goal_id : null);
  const goal = goalId ? (ectx.goals.get(goalId) ?? null) : null;
  return { goal, goalId, quest };
}

function evaluate(ectx, obj, focus) {
  const blockers = []; // [code, message]
  const unknowns = [];
  const block = (code, msg) => {
    if (!blockers.some(([c, m]) => c === code && m === msg)) blockers.push([code, msg]);
  };
  const status = obj.status;
  const { goal, goalId, quest } = goalFor(ectx, obj);

  if (status === 'hold') block('on_hold', `${obj.id} is on hold`);
  if (['done', 'canceled'].includes(status)) {
    block('validation_failed', `${obj.id} is ${status}`);
  }
  if (obj.handed_over && !(obj.extra ?? {}).accepted_at) {
    block('handed_over', `${obj.id} is handed over`);
  }

  if (quest && (quest.state === 'done' || quest.state === 'dropped')) {
    block('closed_quest', `quest ${quest.id} is closed`);
  } else if (quest && quest.state === 'paused') {
    // NOT-1932: a paused quest is kept and nobody works on it; its
    // objectives leave the candidates until the leader resumes it.
    block('paused_quest', `quest ${quest.id} is paused`);
  } else if (obj.quest && obj.quest !== 'misc' && !quest) {
    block('invalid_quest', `quest ${obj.quest} is missing`);
  }
  if (goalId) {
    // A no-goal reason (NOT-1622) never bypasses missing-goal
    // eligibility; the row stays visible with its reason preserved.
    if (!goal) block('invalid_quest', `goal ${goalId} is missing`);
    else if (goal.state !== 'active') block('invalid_quest', `goal ${goalId} is not active`);
  }

  const tier = tierOf(ectx, obj, focus);
  const isReview = status === 'review';
  const waitingOn = obj.waiting_on;
  const isWaiting = waitingOn != null && waitingOn !== 'none';
  // NOT-1768: the due side of a handle row is the shared check_due
  // predicate, scoped to active rows as before (dispatch unchanged).
  const dueHandle = Boolean(status === 'active' && isCheckDue(obj, ectx.today));
  const handle = Boolean(isReview || dueHandle);

  if (!isReview) {
    if (status !== 'active' && !['hold', 'done', 'canceled'].includes(status)) {
      block('not_auto_startable', `status ${status} is not a fresh start`);
    }
    if (isWaiting && !dueHandle) block('not_auto_startable', `waiting_on: ${waitingOn}`);
    // NOT-1664: a stored waiting_on 'none' carrying the implicit
    // marker (extra.waiting_on_implicit) is imported, not authored:
    // it does not establish that nobody is waited on, so fresh work
    // fails closed at every tier. Clearing the marker (explicit
    // none) restores eligibility. Review returns keep their
    // bypass above, preserving return handling.
    const extra0 = obj.extra ?? {};
    if (waitingOn != null && String(waitingOn).trim().toLowerCase() === 'none'
      && extra0.waiting_on_implicit === true) {
      block('not_auto_startable', 'waiting_on: none (implicit)');
    }
  }

  const extra = obj.extra ?? {};
  let skipToday = Boolean(obj.skip);
  for (const f of ['skip_date', 'skip_until', 'skip_on']) {
    if (extra[f] && String(extra[f]).slice(0, 10) >= ectx.today) skipToday = true;
  }
  if (skipToday) block('not_auto_startable', 'skipped for today (PT date)');

  for (const reason of ectx.depReasons(obj)) block('blocked_dependency', reason);

  const dealer = ectx.dealerInfo(obj);
  if (dealer.blocksFresh) block('not_auto_startable', 'dealer-linked: no fresh start');
  if (dealer.unknown) unknowns.push('dealer-issue');

  const { inflight: inflightRuns, unknown: unknownRuns } = ectx.runInflight(obj);
  for (const run of inflightRuns) {
    if (unknownRuns.includes(run)) {
      block('not_auto_startable', `run ${run} in flight (run signal unknown)`);
      if (!unknowns.includes('run')) unknowns.push('run');
    } else {
      block('not_auto_startable', `run ${run} in flight`);
    }
  }

  const unresolved = ectx.unresolvedAttempts(obj.id);
  for (const a of unresolved) block('attempt_unresolved', `unresolved attempt ${a.id}`);

  for (const [key, holder] of ectx.otherOpenKeyHolders(obj)) {
    block('key_conflict', `key ${key} held by ${holder.id}`);
  }

  const myKeys = new Set(obj.keys ?? []);
  for (const claim of ectx.activeClaims()) {
    if (myKeys.has(claim.key) && claim.objective_id !== obj.id) {
      block('key_conflict', `key ${claim.key} claimed by ${claim.objective_id}`);
    }
  }

  const autoReasons = [];
  if (obj.action_class !== 'internal') {
    if (obj.action_class == null) autoReasons.push('missing action_class');
    else autoReasons.push(`action_class ${obj.action_class} is not internal`);
  }
  if (dealer.linked && !dealer.terminal && !autoReasons.includes('dealer-linked')) {
    autoReasons.push('dealer-linked');
  }
  for (const r of ectx.depReasons(obj)) {
    if (!autoReasons.includes(r)) autoReasons.push(r);
  }
  const autoRec = ectx.autoStartRec(obj.leader);
  if (!autoRec.enabled) autoReasons.push('auto-start stopped');
  if (isReview) autoReasons.push('status review is returned to handle');
  if (dueHandle) autoReasons.push(`waiting_on: ${waitingOn} (due check to handle)`);
  let assigned = assignedClient(ectx, obj, tier);
  if (handle) assigned = null;
  if (assigned == null && !handle) autoReasons.push('no client available');

  let reason;
  if (tier === 0 && isReview) reason = 'return to handle';
  else if (tier === 0) reason = 'due check';
  else if (tier === 1) reason = 'box uptime';
  else if (tier === 2) reason = 'focused quest';
  else reason = 'eligible';

  return {
    blockers, tier, reason,
    action: handle ? 'handle' : 'start',
    handle,
    assignedClient: assigned,
    auto: autoReasons.length === 0,
    autoReasons,
    unknowns,
    dealer,
    goal, quest, goalId,
    unresolved,
    inflightRuns,
  };
}

function sortKeyOf(obj, ev, focus) {
  const tier = ev.tier;
  const focusIdx = tier === 2 && focus.includes(obj.quest) ? focus.indexOf(obj.quest) : 0;
  // Earliest valid date among the objective check and its goal
  // review: a later check_by must not hide an earlier goal review
  // (NOT-1666). Missing/invalid dates do not count; undated last.
  const effDates = [parseDateStr(obj.check_by), parseDateStr(ev.goal?.review_date)]
    .filter((d) => d != null);
  const eff = effDates.length ? effDates.reduce((a, b) => (a < b ? a : b)) : '9999-12-31';
  const idDt = idDate(obj.id) || '9999-12-31';
  let prio = ev.goal ? ev.goal.priority : null;
  // Python: isinstance(prio, int) and not bool. A staged/imported
  // arbitrary-precision int arrives as BigInt and is an integer for
  // ordering purposes; only number priorities need the integer
  // check. Mixed BigInt/number keys compare numerically in JS
  // relational operators, so no conversion (which would round) is
  // needed.
  if (typeof prio !== 'bigint' && (!Number.isInteger(prio) || typeof prio === 'boolean')) prio = 9999;
  return [tier, focusIdx, eff, idDt, prio, obj.id];
}

function compareKeys(a, b) {
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] < b[i]) return -1;
    if (a[i] > b[i]) return 1;
  }
  return 0;
}

function isStale(ectx, obj) {
  const refs = [];
  for (const raw of [obj.check_by, obj.asked_at, idDate(obj.id)]) {
    const d = parseDateStr(raw);
    if (d) refs.push(d);
  }
  if (refs.length === 0) return false;
  const todayD = parseDateStr(ectx.today);
  if (!todayD) return false;
  const min = refs.reduce((a, b) => (a < b ? a : b));
  const days = (Date.parse(`${todayD}T00:00:00Z`) - Date.parse(`${min}T00:00:00Z`)) / 86400000;
  return days > 7;
}

// quest_close rows from captured records (settle.py parity, as in
// handlers.questCloseRows but over the read snapshot). Staleness is
// the shared NOT-1665 predicate: every non-held open member last
// updated at least seven PT calendar days ago (held members do not
// affect sibling age; held-only quests stay open without a row).
export function questCloseRowsFromSnapshot(quests, objectives, leader, today) {
  const rows = [];
  for (const quest of quests) {
    if (quest.leader !== leader) continue;
    const qid = quest.id;
    if (!qid || qid === 'misc' || quest.state !== 'active') continue;
    const inQuest = objectives.filter((o) => o.leader === leader && o.quest === qid);
    const open = inQuest.filter((o) => !['done', 'canceled'].includes(o.status));
    const nonHeld = open.filter((o) => o.status !== 'hold');
    let reason;
    if (open.length === 0) reason = 'no_open';
    else if (nonHeld.length
      && nonHeld.every((o) => isStaleByUpdatedAt(o, today))) reason = 'stale';
    else if (open.every((o) => o.status === 'review')) reason = 'verification';
    else continue;
    rows.push({
      id: qid, quest_id: qid, quest: qid, leader,
      state: quest.state ?? null, reason,
      done_when: quest.done_when ?? null,
      objective_ids: inQuest.map((o) => o.id),
      open_objective_ids: open.map((o) => o.id),
    });
  }
  return rows;
}

// NOT-1932: a quest carries a recorded owner yes when `owner_yes`
// holds an answer (object, bare string, or legacy true). The yes is
// a notice only — never a gate — so this predicate only feeds the
// missing-answer list in the work view.
export function hasRecordedOwnerYes(quest) {
  const yes = quest?.owner_yes;
  if (typeof yes === 'string') return yes.trim().length > 0;
  if (yes === true) return true;
  if (yes && typeof yes === 'object' && !Array.isArray(yes)) {
    const answer = yes.answer ?? yes.owner_quote;
    return typeof answer === 'string' && answer.trim().length > 0;
  }
  return false;
}

export function answeredAfterAsk(ectx, obj) {
  // Compatibility wrapper (NOT-1768): the answer side of
  // ask_superseded, from the shared invariant module.
  const snap = typeof ectx.statusSnapshot === 'function'
    ? ectx.statusSnapshot() : ectx;
  return hasNewerAnswer(obj, snap);
}

// NOT-1927: named write warnings recomputed from the stored row on
// each work read, in the same vocabulary the write path warns with
// (lifecycle.mjs). The wait/merged predicates mirror the write
// validation exactly (readable ask/check_by, open-row guards); the
// stale side uses the shared newer-answer predicate and stays
// silent when the objective's events could not be read (named in
// diagnostics instead). Existing `status_reviews` are unchanged —
// this list names the write-rule codes, including check_by_required
// and merged_check_unresolvable, which have no review code.
const WRITE_WARNING_ORDER = [
  'stale_ask', 'check_by_required', 'ask_required',
  'ask_needs_owner_wait', 'merged_check_unresolvable',
];

export function objectiveWriteWarnings(ectx, obj) {
  const warnings = [];
  const warn = (code, message) => warnings.push({ code, message });
  const open = !['done', 'canceled'].includes(obj.status);
  const waitingOn = waitingOnOf(obj);
  if (readable(obj.ask) && !ectx.eventErrors.some((e) => e.objective_id === obj.id)
    && hasNewerAnswer(obj, ectx.statusSnapshot())) {
    warn('stale_ask',
      'ask is still set but a newer answer exists; clear ask instead of asking again');
  }
  if (open && ['owner', 'other'].includes(waitingOn) && !readable(obj.check_by)) {
    warn('check_by_required', 'waiting_on owner/other needs check_by');
  }
  if (open && waitingOn === 'owner' && !readable(obj.ask)) {
    warn('ask_required', 'waiting_on owner needs a concrete ask');
  }
  if (open && readable(obj.ask) && waitingOn !== 'owner') {
    warn('ask_needs_owner_wait', 'a concrete ask needs waiting_on owner');
  }
  if (open && obj.done_tier === 'merged' && !checkNamesRef(obj)) {
    warn('merged_check_unresolvable',
      'done_tier merged needs a done_check naming a ticket, PR or Dealer link');
  }
  return warnings;
}

export function workWriteWarnings(ectx, objectives) {
  const rows = [];
  for (const obj of objectives) {
    for (const w of objectiveWriteWarnings(ectx, obj)) {
      rows.push({
        code: w.code, group: String(obj.id), objective_id: obj.id,
        objective_ids: [String(obj.id)], message: w.message,
      });
    }
  }
  const order = new Map(WRITE_WARNING_ORDER.map((c, i) => [c, i]));
  rows.sort((a, b) => (a.objective_id < b.objective_id ? -1 : a.objective_id > b.objective_id ? 1 : 0)
    || (order.get(a.code) - order.get(b.code)));
  return rows;
}

// ----- GET /work (serve) -----
export function serveGetWork(repo, clock, leader, token, explicitLabel = undefined) {
  const snap = captureReadSnapshot(repo, leader);
  const ectx = new WorkCtx(repo, clock, snap, leader);
  const caller = callerOf(ectx, token, explicitLabel);
  const focus = ectx.focusFor(leader);
  const objs = ectx.objectives.filter((o) => o.leader === leader);
  const visibleObjs = objs.filter((o) => visible(ectx, o, caller));

  const evals = new Map();
  const candidates = [];
  const blocked = [];
  for (const o of visibleObjs) {
    if (['done', 'canceled'].includes(o.status)) continue;
    const ev = evaluate(ectx, o, focus);
    evals.set(o.id, ev);
    const unknowns = [...ev.unknowns];
    if (caller.session && !ectx.sessionSignal(caller.session) && !unknowns.includes('session')) {
      unknowns.push('session');
    }
    if (ev.blockers.length > 0) {
      blocked.push({
        id: o.id, objective_id: o.id,
        objective: cleanRecord(o),
        reason: ev.blockers[0][1],
        reasons: ev.blockers.map(([, m]) => m),
        blockers: ev.blockers.map(([c, m]) => ({ code: c, reason: m })),
        unknowns,
      });
    } else {
      const route = questRoute(ectx, o, caller);
      candidates.push([sortKeyOf(o, ev, focus), {
        id: o.id, objective_id: o.id,
        objective: cleanRecord(o),
        tier: ev.tier, reason: ev.reason,
        action: ev.action,
        reasons: [ev.reason],
        assigned_client: ev.assignedClient,
        client: ev.assignedClient,
        auto: ev.auto,
        auto_reasons: [...ev.autoReasons],
        unknowns,
        check_by: o.check_by ?? null,
        session: o.session ?? null,
        // NOT-1689: the effective route that selected this row
        // (live Quest lead, main fallback, or legacy session gate).
        lead: route.present ? route.lead : null,
        route: route.mode,
      }]);
    }
  }
  candidates.sort(([a], [b]) => compareKeys(a, b));
  const candidateEntries = candidates.map(([, c]) => c);
  blocked.sort((a, b) => (a.objective_id < b.objective_id ? -1 : a.objective_id > b.objective_id ? 1 : 0));

  const byRank = (list) => [...list].sort((a, b) => {
    const ea = evals.get(a.id) ?? evaluate(ectx, a, focus);
    const eb = evals.get(b.id) ?? evaluate(ectx, b, focus);
    return compareKeys(sortKeyOf(a, ea, focus), sortKeyOf(b, eb, focus));
  });

  const openVisible = visibleObjs.filter((o) => !['done', 'canceled'].includes(o.status));
  // `returned` is narrower than review status: only a review row
  // whose current attempt has a stored result has returned
  // (NOT-1624); other review rows stay in candidates/groups.
  const returned = byRank(openVisible.filter(
    (o) => o.status === 'review' && ectx.hasCurrentResult(o),
  )).map(cleanRecord);
  const dueChecks = byRank(openVisible.filter(
    (o) => isPastCheckBy(o, ectx.today),
  )).map(cleanRecord);

  const byIdSort = (list) => [...list].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const missing = byIdSort(openVisible.filter((o) => o.action_class == null))
    .map((o) => ({ id: o.id, objective_id: o.id, objective: cleanRecord(o) }));
  const handovers = byIdSort(openVisible.filter(
    (o) => o.handed_over && !(o.extra ?? {}).accepted_at,
  )).map(cleanRecord);
  const misc = byIdSort(openVisible.filter((o) => o.quest === 'misc')).map(cleanRecord);

  const group = (list) => byIdSort(list).map((o) => ({
    id: o.id, objective_id: o.id,
    objective: cleanRecord(o),
    stale: isStale(ectx, o),
  }));

  const needsMe = openVisible.filter((o) => o.status === 'review'
    || waitingOnOf(o) === 'owner'
    || o.ask
    || (o.handed_over && !(o.extra ?? {}).accepted_at));
  const inFlight = openVisible.filter((o) => {
    const ev = evals.get(o.id) ?? evaluate(ectx, o, focus);
    return ev.unresolved.length > 0 || ev.inflightRuns.length > 0 || waitingOnOf(o) === 'run';
  });
  const groups = {
    'needs-me': group(needsMe),
    'in-flight': group(inFlight),
    // left-to-do is the planned/fresh-work mark: tier-0 handle rows
    // keep their returned/due/needs-me marks instead.
    'left-to-do': group(candidateEntries
      .filter((c) => c.action !== 'handle')
      .map((c) => ectx.byId.get(c.objective_id))
      .filter(Boolean)),
    'needs-verification': group(openVisible.filter((o) => o.status === 'review')),
  };

  const runUnknown = openVisible.some((o) => ectx.linkedRuns(o).some(
    (run) => !ectx.runEnded(run, o) && !ectx.runSignalFresh(ectx.runSignals.get(run)),
  ));
  const dealerUnknown = openVisible.some(
    (o) => ectx.dealerInfo(o).unknown,
  );
  const sessionUnknown = Boolean(caller.session && !ectx.sessionSignal(caller.session));
  const clientcapUnknown = !(ectx.signalsByKind.get('client-cap') ?? []).length;
  const signalStatus = {
    session: sessionUnknown ? 'unknown' : 'known',
    run: runUnknown ? 'unknown' : 'known',
    'dealer-issue': dealerUnknown ? 'unknown' : 'known',
    'client-cap': clientcapUnknown ? 'unknown' : 'known',
  };
  const unknownInputs = Object.entries(signalStatus)
    .filter(([, v]) => v === 'unknown').map(([k]) => k);

  const autoRec = ectx.autoStartRec(leader);
  const autoEnabled = Boolean(autoRec.enabled ?? true);
  const activeClaims = ectx.activeClaims().filter((c) => c.leader === leader);
  // Invalid claim/attempt rows are omitted from the lists and named
  // in diagnostics alongside the invalid objectives (NOT-1709).
  const claimParts = partitionStoredRows('claim', activeClaims);
  const attemptParts = partitionStoredRows(
    'attempt', ectx.attempts.filter((a) => a.leader === leader));
  const diagnostics = [
    ...ectx.diagnostics, ...claimParts.diagnostics, ...attemptParts.diagnostics,
    ...eventErrorDiagnostics(ectx.eventErrors),
    ...journalErrorDiagnostics(ectx.journalError),
  ];
  // NOT-1768: read-derived status reviews, scoped by the same
  // route rule as every other listed row (Quest lead, else main) —
  // the caller only sees reviews for objectives visible to them,
  // and a grouped dependency review lists only those objectives.
  const statusReviews = computeStatusReviews(ectx.statusSnapshot(), { objectives: visibleObjs });
  // NOT-1927: named write warnings for the same visible rows, in
  // write-rule codes (details in objectiveWriteWarnings). Absent
  // when clean so healthy work responses keep their frozen shape.
  const writeWarnings = workWriteWarnings(ectx, visibleObjs);

  // NOT-1932: quests with no recorded owner yes, as a notice only.
  // Active and paused quests carry it (resume restores the work);
  // closed quests do not; `misc` is not a quest and never rows here.
  const missingOwnerYes = [...snap.quests]
    .filter((q) => q.leader === leader && q.id !== 'misc'
      && (q.state ?? 'active') !== 'done' && (q.state ?? 'active') !== 'dropped'
      && !hasRecordedOwnerYes(q))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((q) => ({
      id: q.id, quest_id: q.id, quest: q.id, leader,
      reason: 'owner_yes_missing',
      detail: `quest ${q.id} has no recorded owner yes`,
    }));

  const body = {
    leader,
    revision: ectx.revision,
    session: caller.session,
    main: Boolean(caller.isMain),
    is_main: Boolean(caller.isMain),
    objectives: byIdSort(objs).map(cleanRecord),
    claims: [...claimParts.valid]
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)).map(cleanRecord),
    attempts: attemptParts.valid
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).map(cleanRecord),
    returned,
    due_checks: dueChecks,
    finished_open: ectx.finishedOpen(visibleObjs, leader),
    missing_owner_yes: missingOwnerYes,
    status_reviews: statusReviews,
    candidates: candidateEntries,
    blocked,
    missing_action_class: missing,
    handovers_to_accept: handovers,
    miscellaneous: misc,
    quest_close: questCloseRowsFromSnapshot(snap.quests, ectx.objectives, leader, ectx.today),
    quest_closes: [],
    groups,
    auto_start: {
      leader, enabled: autoEnabled, stopped: !autoEnabled,
      version: autoRec.version ?? 1,
    },
    signal_status: signalStatus,
    signals_unknown: unknownInputs,
    unknown_inputs: unknownInputs,
    unknown_signals: [...unknownInputs],
    capped_clients: [...ectx.cappedClients].sort(),
  };
  if (diagnostics.length) body.diagnostics = diagnostics;
  if (writeWarnings.length) body.warnings = writeWarnings;
  return [200, body, {}];
}

// ----- GET /asks (serve) -----
export function serveGetAsks(repo, clock, leader, token, explicitLabel = undefined) {
  const snap = captureReadSnapshot(repo, leader);
  const ectx = new WorkCtx(repo, clock, snap, leader);
  const caller = callerOf(ectx, token, explicitLabel);
  const asks = [];
  for (const o of ectx.objectives) {
    if (o.leader !== leader) continue;
    // NOT-1768: an owner request is exactly the shared predicate —
    // open, waiting_on owner, a concrete ask, not superseded by a
    // newer answer or linked-run result. Stored ask text on
    // none/other waits is history, not a prompt.
    if (!isOwnerRequest(o, ectx.statusSnapshot())) continue;
    if (!visible(ectx, o, caller)) continue;
    const reported = Boolean(o.reported);
    asks.push({
      id: o.id, objective_id: o.id,
      label: o.label ?? null,
      ask: o.ask,
      asked_at: o.asked_at ?? null,
      check_by: o.check_by ?? null,
      reported,
      not_yet_reported: !reported,
      unreported: !reported,
      objective: cleanRecord(o),
    });
  }
  asks.sort((a, b) => {
    const ka = a.asked_at || '';
    const kb = b.asked_at || '';
    if (ka !== kb) return ka < kb ? -1 : 1;
    return a.objective_id < b.objective_id ? -1 : a.objective_id > b.objective_id ? 1 : 0;
  });
  const asksBody = { leader, revision: ectx.revision, asks };
  const asksDiagnostics = [...ectx.diagnostics, ...eventErrorDiagnostics(ectx.eventErrors)];
  if (asksDiagnostics.length) asksBody.diagnostics = asksDiagnostics;
  return [200, asksBody, {}];
}

// ----- GET objective context (serve) -----
// Leader-scoped (the boundary the existing serve projection and
// its contract cases freeze: a cross-leader read is 404, never the
// other leader's record), carrying the work.py dispatchable
// verdict, finish line, parent/deps resolution and grades.
export function serveGetObjectiveContext(repo, clock, leader, oid) {
  const snap = captureReadSnapshot(repo, leader);
  const ectx = new WorkCtx(repo, clock, snap, leader);
  const record = ectx.byId.get(oid) ?? null;
  if (!record) {
    // Prior handler wire value for a missing objective (Python
    // getObjectiveContext / objectiveOr404): names the id.
    throw new ApiError(404, 'not_found', `objective ${oid} not found`, 'id');
  }
  if (leader && record.leader !== leader) {
    // Cross-leader stays the frozen generic 404 (NOT-1650 contract
    // case serve-objective-context-cross-leader-404).
    throw new ApiError(404, 'not_found', 'objective not found', 'id');
  }
  const focus = ectx.focusFor(record.leader);
  const ev = evaluate(ectx, record, focus);
  const reasons = ev.blockers.map(([, m]) => m);
  const dispatchable = reasons.length === 0;
  const parent = record.parent && ectx.byId.has(record.parent)
    ? cleanRecord(ectx.byId.get(record.parent)) : null;
  const deps = (record.depends_on ?? [])
    .filter((d) => ectx.byId.has(d)).map((d) => cleanRecord(ectx.byId.get(d)));
  const quest = ev.quest;
  const body = {
    objective: cleanRecord(record),
    goal: ev.goal ? cleanRecord(ev.goal) : null,
    quest: quest ? cleanRecord(quest) : null,
    finish_line: quest ? (quest.done_when ?? null) : null,
    deadline: quest ? (quest.by ?? null) : null,
    done_check: record.done_check ?? null,
    parent,
    evidence: ectx.objectiveEventsFor(oid, 'evidence').map(cleanRecord),
    answers: ectx.objectiveEventsFor(oid, 'answer').map(cleanRecord),
    grades: ectx.objectiveEventsFor(oid, 'grade').map(cleanRecord),
    attempts: [...(ectx.attemptsByObj.get(oid) ?? [])]
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).map(cleanRecord),
    claims: ectx.activeClaims().filter((c) => c.objective_id === oid).map(cleanRecord),
    depends_on: deps,
    dispatchable,
    dispatchable_reasons: [...reasons],
    reasons: [...reasons],
    verdict: { dispatchable, reasons: [...reasons] },
    auto: ev.auto,
    auto_reasons: [...ev.autoReasons],
    tier: ev.tier,
    unknowns: [...ev.unknowns],
  };
  return [200, body, {}];
}

// ----- GET /claims (serve): active claims only -----
export function serveListClaims(repo, clock, token, key) {
  const snap = captureReadSnapshot(repo, null);
  const ectx = new WorkCtx(repo, clock, snap, null);
  const leader = (token?.scopes ?? []).includes('admin') ? null : (token?.leader ?? null);
  const selected = ectx.activeClaims()
    .filter((c) => (leader == null || c.leader === leader) && (key == null || c.key === key));
  const { valid, diagnostics } = partitionStoredRows('claim', selected);
  const items = valid.map(cleanRecord);
  items.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const body = { items, revision: ectx.revision };
  if (diagnostics.length) body.diagnostics = diagnostics;
  return [200, body, {}];
}

// ----- board snapshot signal projection -----
// The snapshot carries only the signal fields a board reader may
// act on. For client-cap signals that is the subscription
// readiness the tools page derives (tack.tools.v1): plan, usage
// counters, cap/disconnect facts and both clocks — the
// informational reset_at and the service-recognized hold-until
// (until/capped_until/until_at/blocked_until). Everything else on
// the stored body (a credential a producer recorded there, for
// one) is dropped here, server-side, so it can never reach a
// snapshot consumer. State/status/phase are NOT projected into
// the body: entry.state is the freshness-aware projected state.
// Session rows additionally carry the body's memory value and the
// tool naming fields local health is keyed by.
const CLIENT_CAP_BODY_FIELDS = [
  'tool', 'client', 'label', 'name', 'plan', 'subscription', 'plan_name',
  'used', 'usage_used', 'used_units', 'limit', 'usage_limit', 'limit_units',
  'capped', 'disabled', 'connected', 'disconnected', 'slots', 'cap',
  'until', 'capped_until', 'until_at', 'blocked_until',
  'reset_at', 'resets_at', 'resetAt',
];
const SESSION_BODY_FIELDS = ['tool', 'client', 'label', 'name'];

function scalarBodyFields(body, fields) {
  const out = {};
  for (const name of fields) {
    const value = body[name];
    if (value === undefined || value === null) continue;
    if (typeof value === 'string' || typeof value === 'boolean'
      || (typeof value === 'number' && Number.isFinite(value))) {
      out[name] = value;
    }
  }
  return Object.keys(out).length ? out : null;
}

export function projectBoardSignal(sig, state) {
  const entry = {
    kind: sig.kind ?? null, key: sig.key ?? null,
    state: state ?? null,
    observed_at: sig.observed_at ?? null,
  };
  const b = sig.body && typeof sig.body === 'object' && !Array.isArray(sig.body) ? sig.body : {};
  if (sig.kind === 'client-cap') {
    const projected = scalarBodyFields(b, CLIENT_CAP_BODY_FIELDS);
    // The service holds a client whenever body.cap is non-null —
    // including object, array and empty-string values the scalar
    // projection drops or keeps verbatim. Carry only the fact's
    // presence as a safe boolean, never the raw cap value.
    const withCap = b.cap !== null && b.cap !== undefined
      ? { ...(projected || {}), cap: true } : projected;
    if (withCap) entry.body = withCap;
  }
  if (sig.kind === 'session') {
    // Session rows on the journal show memory alongside lifecycle
    // (NOT-1686): carry the signal body's memory value when the
    // producer recorded one, else null (rendered "unknown").
    const mem = b.memory ?? b.memory_bytes ?? b.memory_mb ?? null;
    entry.memory = typeof mem === 'string' && mem ? mem
      : typeof mem === 'number' && Number.isFinite(mem) ? String(mem)
      : null;
    const projected = scalarBodyFields(b, SESSION_BODY_FIELDS);
    if (projected) entry.body = projected;
  }
  return entry;
}

// ----- GET /board (serve) -----
// Port of ServiceHandlers.getBoard: one read transaction over
// committed state plus stored signals at one revision.

// NOT-1887: per-objective run cost from its attempts' stored
// `cost_usd` (settle run-end). A run counts once it has ended
// (resolved attempt state) or carries stored cost fields — a
// still-running attempt is not yet a cost datapoint. Known runs
// carry a finite number >= 0 (any JSON number spelling); every
// other counted run is unknown, so `usd` stays null — never a
// fabricated 0 — until a run reports a cost.
function finiteCost(value) {
  const v = value instanceof Number ? value.valueOf() : value;
  if (typeof v === 'bigint') {
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : NaN;
  }
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : NaN;
}

// Within one objective, each run counts once, however many of its
// attempts name it: run-end
// stores the run's cost on every attempt linked to that run, and
// nothing enforces a unique run id across resolved attempts, so
// summing per attempt would show one run's dollars (and run
// counts) twice. Attempts naming one run collapse to that run:
// a known cost on any of them is the run's cost (the first known
// one wins), otherwise the run is unknown.
export function costOfAttempts(attempts) {
  const byRun = new Map();
  for (const att of attempts ?? []) {
    if (!att || !att.run) continue;
    const counted = RESOLVED_ATTEMPT_STATES.has(att.state)
      || 'cost_usd' in att || 'usage' in att;
    if (!counted) continue;
    const value = finiteCost(att.cost_usd);
    const existing = byRun.get(att.run);
    if (!existing) {
      byRun.set(att.run, { known: !Number.isNaN(value), value });
    } else if (!existing.known && !Number.isNaN(value)) {
      existing.known = true;
      existing.value = value;
    }
  }
  let usd = 0;
  let known = 0;
  let unknown = 0;
  for (const run of byRun.values()) {
    if (run.known) { usd += run.value; known += 1; }
    else unknown += 1;
  }
  return { usd: known ? usd : null, known_runs: known, unknown_runs: unknown };
}

function runCount(value) {
  const v = value instanceof Number ? value.valueOf() : value;
  if (typeof v === 'bigint') return v >= 0n ? Number(v) : 0;
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : 0;
}

// Sum objective-shaped costs (quest totals): usd sums the known
// amounts (null only when no objective has a known run).
export function sumObjectiveCosts(costs) {
  let usd = 0;
  let known = 0;
  let unknown = 0;
  for (const cost of costs ?? []) {
    if (!cost || typeof cost !== 'object') continue;
    const value = finiteCost(cost.usd);
    if (!Number.isNaN(value)) usd += value;
    known += runCount(cost.known_runs);
    unknown += runCount(cost.unknown_runs);
  }
  return { usd: known ? usd : null, known_runs: known, unknown_runs: unknown };
}
export function serveGetBoard(repo, clock, leader, ifNoneMatch, timing = {}) {
  const snap = captureReadSnapshot(repo, leader, true);
  const revision = snap.revision;
  const etag = `"${revision}"`;
  const goals = snap.goals.filter((g) => g.leader === leader);
  // NOT-1709: invalid objective rows are omitted from the board
  // and named in diagnostics, never breaking the board list. Goal
  // headers are judged against the stored Goal schema (the serve
  // projection omits unmapped states, so a bogus stored state
  // would slip past BoardGoal undiagnosed) and quest entries
  // against the BoardQuest schema the board response nests them
  // under — id pattern included, since the final response
  // validates it and keeping such a quest would 503 the board.
  const quests = snap.quests.filter((q) => q.leader === leader);
  const objParts = partitionStoredRows(
    'objective', snap.objectives.filter((o) => o.leader === leader));
  const objectives = objParts.valid;
  // NOT-1887: cost per objective from the captured attempts, and
  // per quest as the sum over its objectives (same shape).
  const attemptsByObjective = new Map();
  for (const att of snap.attempts ?? []) {
    if (!att?.objective_id) continue;
    const list = attemptsByObjective.get(att.objective_id) ?? [];
    list.push(att);
    attemptsByObjective.set(att.objective_id, list);
  }
  const costByObjective = new Map(
    objectives.map((o) => [o.id, costOfAttempts(attemptsByObjective.get(o.id) ?? [])]),
  );
  // One consistent sum rule (NOT-1887): within an objective a run
  // counts once (costOfAttempts dedupes by run id), and the quest
  // total is the sum over its objectives' aggregates — exactly what
  // journalModel renders from those same per-objective costs, so
  // the snapshot quest cost and the page quest total always agree,
  // even when one run is named by attempts on two objectives.
  const questCost = (questId) => sumObjectiveCosts(
    objectives.filter((o) => o.quest === questId).map((o) => costByObjective.get(o.id)),
  );
  const diagnostics = [...objParts.diagnostics, ...eventErrorDiagnostics(snap.eventErrors)];
  // NOT-1768: each board objective entry carries its status review
  // codes (optional; absent when clean) from the shared invariant
  // table, so the journal's owner-request mark and this snapshot
  // can never disagree. Computed over the captured snapshot only.
  const boardStatusSnap = normalizeStatusSnapshot({
    today: clock.todayIso(),
    objectives,
    byId: new Map(objectives.map((o) => [o.id, o])),
    objectiveEvents: snap.objectiveEvents,
    attempts: snap.attempts ?? [],
    claims: snap.claims ?? [],
    results: snap.results ?? [],
    unreadableObjectiveIds: (snap.eventErrors ?? []).map((e) => e.objective_id),
  });
  const reviewCodes = reviewCodesByObjective(
    computeStatusReviews(boardStatusSnap, { objectives }));
  const signals = snap.signals.filter((s) => s.leader === leader || s.leader == null);
  const focusSetting = snap.focusHistoryRec ?? {};
  const focusRec = snap.focusRec ?? {};
  const sigBy = new Map(signals.map((s) => [JSON.stringify([s.kind, s.key]), s]));
  // Board signal states are freshness-aware like the work reads: a
  // missing, stale or unobserved (no observed_at) signal reports
  // 'unknown' instead of its stored state, so an old terminal
  // signal never reads as current on the live board either.
  const nowDt = parseDt(clock.nowIso());
  const signalFresh = (sig) => {
    if (!sig || !nowDt) return false;
    const observed = parseDt(sig.observed_at);
    if (!observed) return false;
    const ageSeconds = (nowDt.getTime() - observed.getTime()) / 1000;
    return ageSeconds >= 0 && ageSeconds <= RUN_SIGNAL_TTL_SECONDS;
  };
  const leadSignal = (lead) => signals.find((s) => {
    if (s.kind !== 'session') return false;
    const b = s.body && typeof s.body === 'object' && !Array.isArray(s.body) ? s.body : {};
    return [s.key, b.session, b.id, b.key].includes(lead);
  });
  // The public ETag is revision-only. Any client may still hold a
  // pre-midnight image while a check is due, even after another
  // client refreshed. Reuse the encoded image, but send its body.
  // NOT-1924: the same holds when a Quest lead's live session signal
  // has aged out of its freshness window -- a cached `running` lead
  // must revalidate in full and read `unknown`, never 304.
  timing.hasDueReview = Array.from(reviewCodes.values()).some(
    (codes) => codes.includes('check_due'));
  const hasStaleLead = quests.some((quest) => {
    const { lead } = questLeadOf(quest);
    if (!lead) return false;
    const sig = leadSignal(lead);
    if (!sig || signalFresh(sig)) return false;
    const b = sig.body && typeof sig.body === 'object' && !Array.isArray(sig.body) ? sig.body : {};
    const rawState = String(b.state || b.status || b.phase || '').toLowerCase();
    if (b.confirmed_gone || b.gone_confirmed || b.gone === true
      || GONE_STATES.has(rawState)) return false;
    return LIVE_RUN_STATES.has(rawState) || b.alive === true || b.live === true;
  });
  if (ifNoneMatch === etag && !timing.hasDueReview && !hasStaleLead) {
    return [304, {}, { ETag: etag }];
  }

  timing.nextSignalChange = Infinity;
  for (const sig of signals) {
    const start = parseDt(sig.observed_at)?.getTime();
    const end = start + RUN_SIGNAL_TTL_SECONDS * 1000 + 1;
    if (start > nowDt) timing.nextSignalChange = Math.min(timing.nextSignalChange, start);
    else if (end > nowDt) timing.nextSignalChange = Math.min(timing.nextSignalChange, end);
  }
  // The review codes depend on today's PT date, so the cached board
  // projection (the dispatcher's image cache expires at
  // nextSignalChange) must also expire at the next PT midnight.
  if (nowDt) {
    timing.nextSignalChange = Math.min(
      timing.nextSignalChange, nextPtMidnightMs(nowDt.getTime()));
  }

  const signalState = (kind, key) => {
    if (!key) return 'unknown';
    const sig = sigBy.get(JSON.stringify([kind, key]));
    if (sig == null || !signalFresh(sig)) return 'unknown';
    const b = sig.body && typeof sig.body === 'object' ? sig.body : {};
    return String(b.state || b.status || 'known');
  };

  const objectiveSignal = (obj) => {
    const run = obj.run || obj.extra?.run;
    if (run) return signalState('run', run);
    if (obj.dealer_issue) return signalState('dealer-issue', obj.dealer_issue);
    return 'unknown';
  };

  // NOT-1924: the Quest owner for the board -- the lead chat wakes
  // go to (normalized through questLeadOf, so a legacy extra.lead
  // counts) plus its state from the Sessions signals captured
  // above. Confirmed-gone evidence reads `ended` however old the
  // signal is (an ended chat does not un-end; the routing rules in
  // quest-lead.mjs treat it the same way). A live state needs a
  // fresh signal, exactly like every other board signal state: a
  // stale or unobserved session, or a state we cannot read as
  // live, is `unknown` -- never a fabricated `running`. No lead
  // is unowned: lead and lead_state both null.
  const questLead = (quest) => {
    const { lead } = questLeadOf(quest);
    if (!lead) return { lead: null, lead_state: null };
    const sig = leadSignal(lead);
    if (!sig) return { lead, lead_state: 'unknown' };
    const b = sig.body && typeof sig.body === 'object' && !Array.isArray(sig.body) ? sig.body : {};
    const rawState = String(b.state || b.status || b.phase || '').toLowerCase();
    if (b.confirmed_gone || b.gone_confirmed || b.gone === true
      || GONE_STATES.has(rawState)) {
      return { lead, lead_state: 'ended' };
    }
    if (!signalFresh(sig)) return { lead, lead_state: 'unknown' };
    if (LIVE_RUN_STATES.has(rawState) || b.alive === true || b.live === true) {
      return { lead, lead_state: 'running' };
    }
    return { lead, lead_state: 'unknown' };
  };

  const objectiveEntry = (obj) => {
    const state = objectiveSignal(obj);
    const codes = reviewCodes.get(String(obj.id)) ?? [];
    // Fail closed when the objective's events are unreadable: no
    // ask_superseded code is guessed, but the entry carries the
    // ask_unverifiable indication so snapshot-only readers (the
    // journal) do not present the ask as an owner request.
    const unverifiable = isAskUnverifiable(obj, boardStatusSnap);
    const cost = costByObjective.get(obj.id) ?? { usd: null, known_runs: 0, unknown_runs: 0 };
    const sameCost = (c) => c && c.usd === cost.usd
      && c.known_runs === cost.known_runs && c.unknown_runs === cost.unknown_runs;
    const cached = boardRows.get(obj);
    const cachedCodes = cached?.status_reviews ?? [];
    if (cached && cached.signal_state === state
      && (cached.ask_unverifiable === true) === unverifiable
      && sameCost(cached.cost)
      && cachedCodes.length === codes.length
      && cachedCodes.every((c, i) => c === codes[i])) return cached;
    const oe = { ...cleanRecord(obj) };
    if (oe.detail == null) delete oe.detail;
    oe.signal_state = state;
    oe.cost = cost;
    delete oe.status_reviews;
    delete oe.ask_unverifiable;
    if (codes.length) oe.status_reviews = [...codes];
    if (unverifiable) oe.ask_unverifiable = true;
    if (isImmutableRecord(obj)) boardRows.set(obj, freezeRecord(oe));
    return oe;
  };

  const doneEntry = (obj) => {
    const de = { id: obj.id, title: obj.title };
    if (typeof obj.extra?.done_date === 'string') de.date = obj.extra.done_date;
    return de;
  };

  const evidenceByObjective = new Map();
  for (const ev of snap.objectiveEvents) {
    if (ev.kind !== 'evidence') continue;
    const list = evidenceByObjective.get(ev.objective_id) ?? [];
    list.push(ev);
    evidenceByObjective.set(ev.objective_id, list);
  }

  // Latest-activity stamp per quest (NOT-1686): the journal orders
  // quests by latest activity, so the board projection carries it
  // as `updated` -- computed here from recorded activity (the
  // quest's own stored stamp, its objectives' ask/done stamps, and
  // their objective events), never recomputed in the page. Quests
  // with no recorded activity carry no `updated`.
  const activityByObjective = new Map();
  for (const ev of snap.objectiveEvents) {
    const at = ev.at || ev.created_at || ev.extra?.date;
    if (typeof at === 'string' && at) {
      const list = activityByObjective.get(ev.objective_id) ?? [];
      list.push(at);
      activityByObjective.set(ev.objective_id, list);
    }
  }
  const questUpdated = (quest) => {
    const stamps = [];
    const push = (v) => { if (typeof v === 'string' && v) stamps.push(v); };
    push(quest.updated);
    push(quest.extra?.updated);
    push(quest.extra?.last_activity);
    for (const obj of objectives) {
      if (obj.quest !== quest.id) continue;
      push(obj.asked_at);
      push(obj.extra?.ask_updated);
      push(obj.extra?.done_date);
      for (const at of activityByObjective.get(obj.id) ?? []) push(at);
    }
    if (!stamps.length) return null;
    return stamps.reduce((best, v) => {
      const bt = Date.parse(best);
      const vt = Date.parse(v);
      if (!Number.isNaN(bt) && !Number.isNaN(vt)) return vt > bt ? v : best;
      return v > best ? v : best;
    });
  };

  const goalStates = { active: 'active', inactive: 'paused', done: 'done', paused: 'paused' };
  const boardGoals = [];
  for (const goal of goals) {
    const entry = { id: goal.id, title: goal.title };
    if (typeof goal.why === 'string') entry.why = goal.why;
    if (Number.isInteger(goal.priority) || typeof goal.priority === 'bigint') entry.priority = goal.priority;
    const mapped = goalStates[goal.state];
    if (mapped) entry.state = mapped;
    if (typeof goal.banner === 'string') entry.banner = goal.banner;
    if (typeof goal.color === 'string') entry.color = goal.color;
    const storedGoalErrors = storedRowErrors('goal', goal);
    const goalErrors = storedGoalErrors.length
      ? storedGoalErrors : renderedEntryErrors('BoardGoal', entry);
    if (goalErrors.length) {
      diagnostics.push(invalidRowDiagnostic('goal', goal, goalErrors));
      continue;
    }
    const qentries = [];
    for (const quest of quests) {
      if (quest.goal_id !== goal.id) continue;
      const qe = cleanRecord(quest);
      delete qe.detail;
      qe.status = quest.state === undefined ? 'active' : quest.state;
      qe.group = (quest.state === 'done' || quest.state === 'dropped') ? 'done' : 'left-to-do';
      qe.signal_state = signalState('run', quest.id);
      const evBodies = [];
      for (const obj of objectives) {
        if (obj.quest !== quest.id) continue;
        for (const ev of evidenceByObjective.get(obj.id) ?? []) {
          if (typeof ev.body === 'string') evBodies.push(ev.body);
        }
      }
      qe.evidence = evBodies.slice(0, 20);
      const updated = questUpdated(quest);
      if (updated) qe.updated = updated;
      qe.cost = questCost(quest.id);
      const owner = questLead(quest);
      qe.lead = owner.lead;
      qe.lead_state = owner.lead_state;
      const storedQuestErrors = storedRowErrors('quest', quest);
      const questErrors = storedQuestErrors.length
        ? storedQuestErrors : renderedEntryErrors('BoardQuest', qe);
      if (questErrors.length) {
        diagnostics.push(invalidRowDiagnostic('quest', quest, questErrors));
        continue;
      }
      qentries.push(qe);
    }
    entry.quests = qentries;
    const oentries = [];
    const doneEntries = [];
    for (const obj of objectives) {
      if (obj.goal_id !== goal.id) continue;
      oentries.push(objectiveEntry(obj));
      if (obj.status === 'done') doneEntries.push(doneEntry(obj));
    }
    entry.objectives = oentries;
    entry.done = doneEntries;
    boardGoals.push(entry);
  }
  // Goal-less objectives belong on the board in the snapshot-only
  // unlinked bucket; appended only when unlinked rows exist, so
  // every objective id appears exactly once.
  const goalIds = new Set(boardGoals.map((g) => g.id));
  const unlinked = objectives.filter((o) => !goalIds.has(o.goal_id));
  if (unlinked.length > 0) {
    const bucketId = goalIds.has('none') ? `${leader}/none` : 'none';
    boardGoals.push({
      id: bucketId,
      title: 'No goal',
      unlinked: true,
      quests: [],
      objectives: unlinked.map(objectiveEntry),
      done: unlinked.filter((o) => o.status === 'done').map(doneEntry),
    });
  }
  const body = {
    schema: 'quest-board-snapshot/1',
    generated_at: clock.nowIso(),
    leader, revision,
    goals: boardGoals,
    focus: focusRec.focus ?? [],
    focus_diagnostics: focusSetting.diagnostics ?? [],
    signals: [],
    signal_state: signals.length === 0 || !signals.every(signalFresh) ? 'unknown' : 'known',
  };
  if (diagnostics.length) body.diagnostics = diagnostics;
  for (const sig of signals) {
    body.signals.push(projectBoardSignal(sig, signalState(sig.kind, sig.key)));
  }
  return [200, body, { ETag: etag }];
}

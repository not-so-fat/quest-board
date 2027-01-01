// Admission and attempt transitions (NOT-1656), ported from
// src/quest_service/work.py ServeHandlers against the repository
// interface only. This is the shared module settlement reuses:
// `preflightCommon` holds the hold / closed-quest / structural /
// dependency refusals, and `releaseRunClaims` /
// `releaseClaimsForAttempt` are the claim-release primitives
// (settle.release_run_claims parity).
//
// Amended rules preserved verbatim from work.py: claims carry no
// token and there is no claim TTL — a key claim belongs to its
// attempt, then to the run that attempt's accept records, and ends
// when the attempt fails/completes, when its run ends, or when the
// item closes. Only *unaccepted* attempts (pending/uncertain) expire
// after ATTEMPT_TTL_SECONDS; an accepted attempt never expires by
// time. The acting session is the caller's explicit `session` label
// when supplied, else the token session (HF-1, NOT-1695), and
// `claim` opens a manual attempt while `createAttempt` is the only
// automatic admission.

import { ApiError } from './errors.mjs';
// NOT-1768: dependency traversal, due-check and owner-request
// predicates come from the shared status invariant table; admission
// evaluation only adds its session/claim/run blockers on top.
import {
  depReasonsFromSnapshot, hasDueWait, isCheckDue, isOwnerRequest, waitingOnOf,
} from './status-invariants.mjs';
import { workLeadOf, maybeLogQuestTakeover, routeForLead } from './quest-lead.mjs';
import { hasExplicitSession, sessionLabelOf } from './session-label.mjs';

export const ATTEMPT_TTL_SECONDS = 3600;
export const FALLBACK_CLIENTS = Object.freeze(['codex', 'cursor', 'muse', 'claude']);
export const ANY_CLIENT_ORDER = Object.freeze(['codex', 'claude']);
// One shared terminal run-state set (NOT-1752), including 'lost':
// Runner reports a lost run after heartbeat expiry, and admission
// must recognize it without waiting for an older settlement signal.
// work.mjs imports this same set object so the work view and claim
// admission can never drift apart on what counts as ended.
export const TERMINAL_RUN_STATES = new Set([
  'complete', 'completed', 'done', 'failed', 'failure',
  'canceled', 'cancelled', 'ended', 'error', 'lost',
]);
// Attempt states that resolve an attempt (and therefore end its run).
export const RESOLVED_ATTEMPT_STATES = new Set(['complete', 'failed']);
const LIVE_RUN_STATES = new Set([
  'running', 'live', 'pending', 'accepted', 'uncertain',
  'active', 'in-flight', 'inflight', 'queued', 'open',
]);
const GONE_STATES = new Set([
  'gone', 'dead', 'confirmed_gone', 'confirmed-gone', 'ended',
  'canceled', 'cancelled',
]);
const DATE_RE = /(\d{4}-\d{2}-\d{2})/;

export function clean(record) {
  if (record == null) return record;
  const out = {};
  for (const [k, v] of Object.entries(structuredClone(record))) {
    if (!k.startsWith('_')) out[k] = v;
  }
  return out;
}

// ---------- small helpers (work.py parity) ----------

export function parseDt(value) {
  if (value == null) return null;
  if (typeof value === 'number' && Number.isFinite(value)) {
    return new Date(value * 1000);
  }
  if (value instanceof Date) return value;
  const text = String(value).trim();
  const ms = Date.parse(text.replace('Z', '+00:00'));
  if (!Number.isNaN(ms)) return new Date(ms);
  const m = DATE_RE.exec(text);
  if (!m) return null;
  const dms = Date.parse(`${m[1]}T00:00:00Z`);
  return Number.isNaN(dms) ? null : new Date(dms);
}

function parseDateStr(value) {
  if (!value) return null;
  const m = DATE_RE.exec(String(value));
  return m ? m[1] : null;
}

function idDate(oid) {
  const m = DATE_RE.exec(oid ?? '');
  return m ? m[1] : null;
}

export function nextAttemptId(existingIds, oid) {
  const prefix = `${oid}/A`;
  const nums = new Set();
  for (const raw of existingIds) {
    const m = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\d+)$`).exec(raw ?? '');
    if (m) nums.add(Number(m[1]));
  }
  let n = 1;
  while (nums.has(n)) n += 1;
  return `${prefix}${n}`;
}

function titleTokens(title) {
  return new Set(String(title ?? '').toLowerCase().match(/[a-z0-9]+/g) ?? []);
}

function titleOverlap(a, b) {
  const ta = titleTokens(a);
  const tb = titleTokens(b);
  if (!ta.size || !tb.size) return 0;
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter += 1;
  const jaccard = inter / (ta.size + tb.size - inter);
  const overlap = inter / Math.min(ta.size, tb.size);
  return Math.max(jaccard, overlap);
}

function signalBody(signal) {
  const body = signal?.body;
  return body && typeof body === 'object' && !Array.isArray(body) ? body : {};
}

function signalState(signal) {
  const body = signalBody(signal);
  const state = body.state || body.status || body.phase;
  return state ? String(state).toLowerCase() : null;
}

// Same exhausted-by-numbers rule as work.mjs _cappedClients: a
// client-cap body reporting used >= limit holds the client even
// without an explicit capped flag.
function exhaustedByNumbers(body) {
  const usedRaw = body.used ?? body.usage_used ?? body.used_units;
  const limitRaw = body.limit ?? body.usage_limit ?? body.limit_units;
  if (usedRaw == null || limitRaw == null) return false;
  const used = Number(usedRaw);
  const limit = Number(limitRaw);
  return Number.isFinite(used) && Number.isFinite(limit) && limit > 0 && used >= limit;
}

// ---------- evaluation context (one consistent read) ----------

export function buildContext(repo, clock) {
  const objectives = repo.projectionRows?.('objectives') ?? repo.listObjectives();
  const byId = new Map(objectives.map((o) => [o.id, o]));
  const attempts = repo.projectionRows?.('attempts') ?? repo.listAttempts();
  const attemptsById = new Map(attempts.map((a) => [a.id, a]));
  const attemptsByObj = new Map();
  for (const a of attempts) {
    if (!attemptsByObj.has(a.objective_id)) attemptsByObj.set(a.objective_id, []);
    attemptsByObj.get(a.objective_id).push(a);
  }
  const claims = repo.projectionRows?.('claims') ?? repo.listClaims();
  const signals = repo.projectionRows?.('signals') ?? repo.listSignals();
  const signalsByKind = new Map();
  for (const s of signals) {
    if (!signalsByKind.has(s.kind)) signalsByKind.set(s.kind, []);
    signalsByKind.get(s.kind).push(s);
  }
  const ctx = {
    repo,
    clock,
    today: clock.todayIso(),
    nowDt: parseDt(clock.nowIso()),
    objectives,
    byId,
    goals: new Map(repo.listGoals().map((g) => [g.id, g])),
    quests: new Map(repo.listQuests().map((q) => [q.id, q])),
    attempts,
    attemptsById,
    attemptsByObj,
    claims,
    signalsByKind,
    runSignals: new Map((signalsByKind.get('run') ?? []).map((s) => [s.key, s])),
    sessionSignals: new Map((signalsByKind.get('session') ?? []).map((s) => [s.key, s])),
    resultsByRun: new Map(),
    evidenceIds: new Set(),
  };
  ctx.resultsListed = false;
  try {
    const listed = repo.listResults();
    if (listed != null) {
      ctx.resultsListed = true;
      for (const rec of listed) {
        if (rec && typeof rec === 'object' && rec.run != null) ctx.resultsByRun.set(rec.run, rec);
      }
    }
  } catch { /* fall back to getResult per run */ }
  ctx.objectiveEvents = [];
  ctx.unreadableObjectiveIds = [];
  for (const o of objectives) {
    // Evidence feeds depReasons; answers feed the shared
    // owner-request/supersession predicate. A kind-specific read
    // failure keeps the previous evidence behavior (that objective
    // simply contributes no events of the failed kind) while the
    // objective is named unreadable so supersession fails closed.
    const seenEvents = new Set();
    let failed = false;
    for (const kind of ['evidence', 'answer']) {
      let events = [];
      try { events = repo.listObjectiveEvents(o.id, kind) ?? []; } catch { failed = true; events = []; }
      for (const ev of events) {
        const key = ev?.id ?? ev;
        if (seenEvents.has(key)) continue;
        seenEvents.add(key);
        ctx.objectiveEvents.push(ev);
        if (ev?.kind === 'evidence') ctx.evidenceIds.add(o.id);
      }
    }
    if (failed) ctx.unreadableObjectiveIds.push(o.id);
    if (o.extra?.evidence) ctx.evidenceIds.add(o.id);
  }
  ctx.cappedClients = cappedClients(ctx);
  return ctx;
}

function cappedClients(ctx) {
  const capped = new Set();
  for (const s of ctx.signalsByKind.get('client-cap') ?? []) {
    const body = signalBody(s);
    const client = s.key || body.client;
    if (!client) continue;
    const untilRaw = body.until ?? body.capped_until ?? body.until_at ?? body.blocked_until;
    if (untilRaw != null) {
      const untilDt = parseDt(untilRaw);
      if (untilDt && ctx.nowDt && untilDt > ctx.nowDt) capped.add(client);
      else if (untilDt && parseDateStr(untilRaw) && String(untilRaw).slice(0, 10) >= ctx.today && String(untilRaw).length <= 10) {
        capped.add(client);
      }
      continue;
    }
    if (body.cap != null || body.capped || body.disabled || body.slots === 0
      || ['capped', 'full', 'blocked', 'exhausted'].includes(signalState(s))
      || exhaustedByNumbers(body)) {
      capped.add(client);
    }
  }
  return capped;
}

export function sessionSignal(ctx, sessionId) {
  if (!sessionId) return null;
  const direct = ctx.sessionSignals.get(sessionId);
  if (direct) return direct;
  for (const s of ctx.signalsByKind.get('session') ?? []) {
    const body = signalBody(s);
    if ([body.session, body.id, body.key].includes(sessionId)) return s;
  }
  return null;
}

export function sessionIsMain(ctx, sessionId) {
  const sig = sessionSignal(ctx, sessionId);
  if (!sig) return false;
  const body = signalBody(sig);
  return Boolean(body.main || body.is_main || body.verified_main || body.is_verified_main || body.role === 'main');
}

export function sessionConfirmedGone(ctx, sessionId) {
  const sig = sessionSignal(ctx, sessionId);
  if (!sig) return false;
  const body = signalBody(sig);
  if (body.confirmed_gone || body.gone_confirmed) return true;
  if (body.gone === true) return true;
  return GONE_STATES.has(signalState(sig));
}

export function sessionIsLive(ctx, sessionId) {
  const sig = sessionSignal(ctx, sessionId);
  if (!sig) return false;
  if (sessionConfirmedGone(ctx, sessionId)) return false;
  const state = signalState(sig);
  if (LIVE_RUN_STATES.has(state) || state === 'live') return true;
  const body = signalBody(sig);
  return Boolean(body.alive || body.live);
}

export function focusFor(ctx, leader) {
  const rec = ctx.repo.getFocus(leader);
  return rec ? [...(rec.focus ?? [])] : [];
}

export function autoStartRec(ctx, leader) {
  const rec = ctx.repo.getSetting('auto_start', leader);
  if (rec == null) return { leader, enabled: true, version: 1 };
  return rec;
}

export function attemptExpired(ctx, attempt) {
  if (!attempt || !['pending', 'uncertain'].includes(attempt.state)) return false;
  const created = parseDt(attempt.created_at ?? attempt.updated_at);
  if (!created || !ctx.nowDt) return false;
  return (ctx.nowDt - created) / 1000 > ATTEMPT_TTL_SECONDS;
}

export function unresolvedAttempts(ctx, objectiveId) {
  const out = [];
  for (const a of ctx.attemptsByObj.get(objectiveId) ?? []) {
    if (['pending', 'uncertain'].includes(a.state) && !attemptExpired(ctx, a)) out.push(a);
    else if (a.state === 'accepted') out.push(a);
  }
  return out;
}

// Canonical attempt order (NOT-1752): by attempt number in the id
// (`<objective>/A<n>`), never by storage/iteration order and never
// lexicographically (A10 follows A9). Unnumbered ids fall back to
// creation time, then id, so ordering stays total and deterministic.
function attemptOrdinal(attempt) {
  const m = /\/A(\d+)$/.exec(attempt?.id ?? '');
  return m ? Number(m[1]) : null;
}

export function compareAttemptsCanonical(a, b) {
  const ao = attemptOrdinal(a);
  const bo = attemptOrdinal(b);
  if (ao != null && bo != null && ao !== bo) return ao - bo;
  if ((ao == null) !== (bo == null)) return ao == null ? 1 : -1;
  const at = parseDt(a?.created_at ?? a?.updated_at)?.getTime();
  const bt = parseDt(b?.created_at ?? b?.updated_at)?.getTime();
  if (at != null && bt != null && at !== bt) return at - bt;
  const ai = String(a?.id ?? '');
  const bi = String(b?.id ?? '');
  return ai < bi ? -1 : ai > bi ? 1 : 0;
}

export function sortAttemptsCanonical(attempts) {
  return [...(attempts ?? [])].sort(compareAttemptsCanonical);
}

// Shared attempt-evidence check (NOT-1752) used by both admission
// (runEnded below) and the work view (work.mjs WorkCtx.runEnded), so
// the two paths agree on which runs have ended. A run has ended by
// attempt evidence when, matching by objective AND run:
// - an attempt on this objective that owns the run (directly, or via
//   a claim for this objective naming the run and that attempt) is
//   resolved (complete/failed), or
// - a later attempt on this objective in canonical order is resolved,
//   superseding the earlier run.
// A resolved attempt on another objective, or for a different run,
// has no effect. Runs with no owning attempt on the objective are
// untouched here (last_run_end and signal checks still apply), and
// unresolved-attempt safeguards are unaffected: an accepted earlier
// attempt still blocks admission as unresolved even when its run is
// superseded.
export function runEndedByAttemptEvidence(ctx, objective, run) {
  if (!run || !objective?.id) return false;
  const attempts = sortAttemptsCanonical(ctx?.attemptsByObj?.get(objective.id) ?? []);
  if (!attempts.length) return false;
  const claims = ctx?.claims ?? [];
  const ownerIndexes = [];
  attempts.forEach((attempt, idx) => {
    const owns = attempt.run === run
      || claims.some((c) => c.objective_id === objective.id && c.run === run
        && c.attempt_id === attempt.id);
    if (owns) ownerIndexes.push(idx);
  });
  if (!ownerIndexes.length) return false;
  if (ownerIndexes.some((i) => RESOLVED_ATTEMPT_STATES.has(attempts[i].state))) return true;
  const lastOwner = Math.max(...ownerIndexes);
  return attempts.slice(lastOwner + 1)
    .some((a) => RESOLVED_ATTEMPT_STATES.has(a.state));
}

export function runEnded(ctx, run, objective = null) {
  if (!run) return false;
  if (objective) {
    const last = objective.extra?.last_run_end;
    if (last && typeof last === 'object' && last.run === run) return true;
    if (runEndedByAttemptEvidence(ctx, objective, run)) return true;
  }
  const sig = ctx.runSignals.get(run);
  if (sig) return TERMINAL_RUN_STATES.has(signalState(sig));
  return false;
}

export function linkedRuns(ctx, obj) {
  const runs = [];
  for (const a of ctx.attemptsByObj.get(obj.id) ?? []) {
    if (a.run && !runs.includes(a.run)) runs.push(a.run);
  }
  for (const c of ctx.claims) {
    if (c.objective_id === obj.id && c.run && !runs.includes(c.run)) runs.push(c.run);
  }
  const extra = obj.extra ?? {};
  for (const field of ['run', 'last_run', 'current_run']) {
    if (extra[field] && !runs.includes(extra[field])) runs.push(extra[field]);
  }
  return runs;
}

export function runInflight(ctx, obj) {
  const inflight = [];
  const unknown = [];
  for (const run of linkedRuns(ctx, obj)) {
    if (runEnded(ctx, run, obj)) continue;
    if (!ctx.runSignals.has(run)) unknown.push(run);
    inflight.push(run);
  }
  return [inflight, unknown];
}

export function claimActive(ctx, claim) {
  const obj = ctx.byId.get(claim.objective_id);
  if (obj && ['done', 'canceled'].includes(obj.status)) return false;
  const attempt = ctx.attemptsById.get(claim.attempt_id || '');
  if (attempt) {
    if (['failed', 'complete'].includes(attempt.state)) return false;
    if (['pending', 'uncertain'].includes(attempt.state) && attemptExpired(ctx, attempt)) return false;
    const run = claim.run || attempt.run;
    if (run && runEnded(ctx, run, obj)) return false;
    return true;
  }
  const run = claim.run;
  if (run && runEnded(ctx, run, obj)) return false;
  return true;
}

export function activeClaims(ctx) {
  return ctx.claims.filter((c) => claimActive(ctx, c));
}

export function dealerInfo(ctx, obj) {
  const field = obj.dealer_issue;
  const matched = [];
  for (const s of ctx.signalsByKind.get('dealer-issue') ?? []) {
    const body = signalBody(s);
    if (s.key === field || s.key === obj.id
      || (field && s.key === field)
      || body.objective_id === obj.id
      || (field && body.dealer_issue === field)
      || (field && body.issue === field)) {
      matched.push(s);
    }
  }
  const states = matched.map((s) => signalState(s));
  const dealerTerminal = new Set([...TERMINAL_RUN_STATES, 'merged', 'closed', 'done', 'gone', 'confirmed_gone', 'confirmed-gone']);
  const terminal = matched.length > 0 && states.every((s) => dealerTerminal.has(s));
  const live = states.some((s) => s == null || LIVE_RUN_STATES.has(s));
  const linked = Boolean(field || matched.length);
  const blocks = linked && (live || matched.length === 0);
  return {
    linked,
    blocksFresh: Boolean(blocks && !terminal),
    live,
    unknown: Boolean(field && matched.length === 0),
    terminal,
    signals: matched,
  };
}

export function depReasons(ctx, obj) {
  // Shared traversal (NOT-1768), mirroring work.mjs: every
  // reachable descendant must exist, be done (never canceled) and
  // carry evidence — a done parent does not clear a
  // done-but-unevidenced (or missing/unfinished/canceled/cyclic)
  // descendant. Admission fails closed on any reason.
  return depReasonsFromSnapshot(ctx, obj);
}

export function waitingOnImplicit(obj) {
  // Stored 'none' plus the implicit marker is imported, not
  // authored (NOT-1664): it never establishes a fresh-start wait.
  return waitingOnOf(obj) === 'none'
    && (obj.extra ?? {}).waiting_on_implicit === true;
}

export function otherOpenKeyHolders(ctx, obj) {
  const holders = [];
  const myKeys = new Set(obj.keys ?? []);
  if (!myKeys.size) return holders;
  for (const other of ctx.objectives) {
    if (other.id === obj.id) continue;
    if (['done', 'canceled'].includes(other.status)) continue;
    const shared = [...myKeys].filter((k) => (other.keys ?? []).includes(k)).sort();
    for (const k of shared) holders.push([k, other]);
  }
  return holders;
}

function isUptime(obj) {
  for (const k of obj.keys ?? []) {
    const ks = String(k);
    if (ks.startsWith('box:') || ks.startsWith('uptime:') || ks === 'uptime' || ks === 'box') return true;
  }
  const extra = obj.extra ?? {};
  if (extra.kind === 'uptime' || obj.form === 'uptime') return true;
  const text = `${obj.title ?? ''} ${obj.label ?? ''}`.toLowerCase();
  return ['uptime', 'outage', 'incident'].some((w) => text.includes(w));
}

export function tierOf(ctx, obj, focus) {
  if (obj.status === 'review') return 0;
  if (hasDueWait(obj, ctx.today)) return 0;
  if (isUptime(obj)) return 1;
  if (focus.includes(obj.quest)) return 2;
  return 3;
}

export function assignedClient(ctx, obj, tier) {
  if (tier === 0 && obj.status === 'review') return null;
  const preferred = obj.client;
  const capped = ctx.cappedClients;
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

export function goalFor(ctx, obj) {
  const quest = ctx.quests.get(obj.quest || '') ?? null;
  const goalId = obj.goal_id || (quest ? quest.goal_id : null) || null;
  const goal = goalId ? (ctx.goals.get(goalId) ?? null) : null;
  return [goal, goalId, quest];
}

// Intrinsic (session-independent) evaluation of one objective;
// the blocker/auto subset of work.py `_evaluate` admission needs.
export function evaluate(ctx, obj, focus) {
  const blockers = [];
  const unknowns = [];
  const block = (code, msg) => {
    if (!blockers.some(([c, m]) => c === code && m === msg)) blockers.push([code, msg]);
  };
  const status = obj.status;
  const [goal, goalId, quest] = goalFor(ctx, obj);

  if (status === 'hold') block('on_hold', `${obj.id} is on hold`);
  if (['done', 'canceled'].includes(status)) block('validation_failed', `${obj.id} is ${status}`);
  if (obj.handed_over && !obj.extra?.accepted_at) block('handed_over', `${obj.id} is handed over`);

  if (quest && (quest.state === 'done' || quest.state === 'dropped')) block('closed_quest', `quest ${quest.id} is closed`);
  else if (quest && quest.state === 'paused') block('paused_quest', `quest ${quest.id} is paused`);
  else if (obj.quest && obj.quest !== 'misc' && !quest) block('invalid_quest', `quest ${obj.quest} is missing`);
  if (goalId) {
    if (!goal) block('invalid_quest', `goal ${goalId} is missing`);
    else if (goal.state !== 'active') block('invalid_quest', `goal ${goalId} is not active`);
  }

  const tier = tierOf(ctx, obj, focus);
  const isReview = status === 'review';
  const waitingOn = obj.waiting_on;
  const isWaiting = waitingOn != null && waitingOn !== 'none';
  // NOT-1768: shared check_due predicate for the due-handle shape;
  // dispatch eligibility itself is unchanged (active rows only).
  const dueHandle = Boolean(status === 'active' && isCheckDue(obj, ctx.today));
  const handle = Boolean(isReview || dueHandle);
  // Shared owner-request predicate, surfaced for callers; the
  // blocker set below is unchanged (a waiting row blocks unless it
  // is a due handle, review returns aside).
  const ownerRequest = isOwnerRequest(obj, ctx);

  if (!isReview) {
    if (status !== 'active' && !['hold', 'done', 'canceled'].includes(status)) {
      block('not_auto_startable', `status ${status} is not a fresh start`);
    }
    if (isWaiting && !dueHandle) block('not_auto_startable', `waiting_on: ${waitingOn}`);
    if (waitingOnImplicit(obj)) block('not_auto_startable', 'waiting_on: none (implicit)');
  }

  const extra = obj.extra ?? {};
  let skipToday = Boolean(obj.skip);
  for (const f of ['skip_date', 'skip_until', 'skip_on']) {
    if (extra[f] && String(extra[f]).slice(0, 10) >= ctx.today) skipToday = true;
  }
  if (skipToday) block('not_auto_startable', 'skipped for today (PT date)');

  for (const reason of depReasons(ctx, obj)) block('blocked_dependency', reason);

  const dealer = dealerInfo(ctx, obj);
  if (dealer.blocksFresh) block('not_auto_startable', 'dealer-linked: no fresh start');
  if (dealer.unknown && !unknowns.includes('dealer-issue')) unknowns.push('dealer-issue');

  const [inflightRuns, unknownRuns] = runInflight(ctx, obj);
  for (const run of inflightRuns) {
    if (unknownRuns.includes(run)) {
      block('not_auto_startable', `run ${run} in flight (run signal unknown)`);
      if (!unknowns.includes('run')) unknowns.push('run');
    } else {
      block('not_auto_startable', `run ${run} in flight`);
    }
  }

  const unresolved = unresolvedAttempts(ctx, obj.id);
  for (const a of unresolved) block('attempt_unresolved', `unresolved attempt ${a.id}`);

  for (const [key, holder] of otherOpenKeyHolders(ctx, obj)) {
    block('key_conflict', `key ${key} held by ${holder.id}`);
  }

  const myKeys = new Set(obj.keys ?? []);
  for (const claim of activeClaims(ctx)) {
    if (myKeys.has(claim.key) && claim.objective_id !== obj.id) {
      block('key_conflict', `key ${claim.key} claimed by ${claim.objective_id}`);
    }
  }

  const autoReasons = [];
  if (obj.action_class !== 'internal') {
    autoReasons.push(obj.action_class == null
      ? 'missing action_class'
      : `action_class ${obj.action_class} is not internal`);
  }
  if (dealer.linked && !dealer.terminal && !autoReasons.includes('dealer-linked')) {
    autoReasons.push('dealer-linked');
  }
  for (const r of depReasons(ctx, obj)) {
    if (!autoReasons.includes(r)) autoReasons.push(r);
  }
  const rec = autoStartRec(ctx, obj.leader);
  if (!rec.enabled) autoReasons.push('auto-start stopped');
  if (isReview) autoReasons.push('status review is returned to handle');
  if (dueHandle) autoReasons.push(`waiting_on: ${waitingOn} (due check to handle)`);
  let assigned = assignedClient(ctx, obj, tier);
  if (handle) assigned = null;
  if (assigned == null && !handle) autoReasons.push('no client available');

  return {
    blockers, tier, action: handle ? 'handle' : 'start', handle, ownerRequest,
    assignedClient: assigned, auto: autoReasons.length === 0,
    autoReasons, unknowns, dealer, goal, quest, goalId, unresolved, inflightRuns,
  };
}

// ---------- caller / session scope ----------

export function callerInfo(ctx, token, body = null) {
  const isAdmin = (token?.scopes ?? []).includes('admin');
  // HF-1 (NOT-1695): an explicit `session` label in the mutation JSON
  // wins over the token session (even old main metadata); main-ness
  // then derives from the label's signal only. No explicit label
  // keeps the legacy token-bound caller unchanged.
  const explicitMode = hasExplicitSession(body);
  const session = sessionLabelOf(body, token);
  return {
    session,
    explicitMode,
    isMain: session ? sessionIsMain(ctx, session) : false,
    adminNoSession: Boolean(!explicitMode && session == null && isAdmin),
    isAdmin,
  };
}

export function questRouteFor(ctx, obj, caller) {
  const quest = obj.quest ? ctx.quests.get(obj.quest) : null;
  const { present, lead } = workLeadOf(obj, quest, id => sessionConfirmedGone(ctx, id), caller.explicitMode);
  return routeForLead({
    present, lead,
    leadEnded: lead ? sessionConfirmedGone(ctx, lead) : false,
    callerSession: caller.session,
    callerIsMain: caller.isMain,
    adminNoSession: caller.adminNoSession,
  });
}

export function scopeOk(ctx, obj, caller) {
  const route = questRouteFor(ctx, obj, caller);
  if (route.present) return route.visible;
  if (caller.adminNoSession) return true;
  const session = caller.session;
  if (session == null) return false;
  const target = obj.session;
  if (caller.explicitMode) {
    // Labelled caller: its own chat plus the unlabeled shared pool;
    // main is never inferred for blank rows or other chats.
    if (!target) return true;
    return target === session;
  }
  if (target && target === session) return true;
  if (!target) return caller.isMain;
  return Boolean(caller.isMain && sessionConfirmedGone(ctx, target));
}

function otherSessionOverlap(ctx, obj, callerSession) {
  const myTitle = obj.title ?? '';
  for (const other of ctx.objectives) {
    if (other.id === obj.id) continue;
    if (['done', 'canceled'].includes(other.status)) continue;
    const otherSession = other.session;
    if (!otherSession || otherSession === callerSession) continue;
    if (!sessionIsLive(ctx, otherSession)) continue;
    if (titleOverlap(myTitle, other.title ?? '') >= 0.6) return other;
  }
  return null;
}

// ---------- shared preflight (settlement reuses this) ----------

export function preflightCommon(ctx, obj) {
  if (obj.status === 'hold') {
    throw new ApiError(422, 'on_hold', `${obj.id} is on hold`, 'status');
  }
  const [goal, goalId, quest] = goalFor(ctx, obj);
  if (quest && (quest.state === 'done' || quest.state === 'dropped')) {
    throw new ApiError(422, 'closed_quest', `quest ${quest.id} is closed`, 'quest');
  }
  if (quest && quest.state === 'paused') {
    throw new ApiError(422, 'paused_quest', `quest ${quest.id} is paused`, 'quest');
  }
  if (obj.quest && obj.quest !== 'misc' && !quest) {
    throw new ApiError(422, 'invalid_quest', `quest ${obj.quest} is missing`, 'quest');
  }
  if (goalId && !goal && !(obj.quest === 'misc' && obj.no_goal_reason)) {
    throw new ApiError(422, 'invalid_quest', `goal ${goalId} is missing`, 'goal_id');
  }
  if (goal && goal.state !== 'active') {
    throw new ApiError(422, 'invalid_quest', `goal ${goalId} is not active`, 'goal_id');
  }
  const reasons = depReasons(ctx, obj);
  if (reasons.length) {
    throw new ApiError(422, 'blocked_dependency', reasons.join('; '), 'depends_on');
  }
  // NOT-1664: implicit stored 'none' is not an authored wait
  // clearance — refuse fresh admission (manual and automatic)
  // until the marker is cleared. Review returns keep their
  // work-view handling; the marker alone never blocks them here.
  if (obj.status !== 'review' && waitingOnImplicit(obj)) {
    throw new ApiError(422, 'not_auto_startable', 'waiting_on: none (implicit)', 'waiting_on');
  }
  if (['done', 'canceled'].includes(obj.status)) {
    throw new ApiError(422, 'validation_failed', `objective is ${obj.status}`, 'status');
  }
}

// ---------- shared claim release (settlement reuses these) ----------

export function releaseClaimsForAttempt(repo, attemptId) {
  let released = 0;
  // Deleting while iterating a copy: repo.listClaims() already returns clones.
  for (const claim of repo.listClaims()) {
    if (claim.attempt_id === attemptId) {
      repo.deleteClaim(claim.key);
      released += 1;
    }
  }
  return released;
}

export function releaseRunClaims(repo, { objectiveId = null, run = null } = {}) {
  let released = 0;
  for (const claim of repo.listClaims()) {
    if (objectiveId != null && claim.objective_id !== objectiveId) continue;
    if (run != null) {
      let matched = claim.run === run;
      if (!matched && claim.attempt_id) {
        const att = repo.getAttempt(claim.attempt_id);
        matched = Boolean(att && att.run === run);
      }
      if (!matched) continue;
    }
    repo.deleteClaim(claim.key);
    released += 1;
  }
  return released;
}

// Mutating cleanup used only on admission paths (never on reads):
// expire unaccepted attempts older than the TTL and drop claims
// that have ended (attempt failed/complete, run ended, item closed).
export function purgeClaims(repo, clock) {
  const ctx = buildContext(repo, clock);
  const nowIso = clock.nowIso();
  for (const claim of repo.listClaims()) {
    const attempt = claim.attempt_id ? ctx.attemptsById.get(claim.attempt_id) : null;
    let drop = false;
    if (attempt && attemptExpired(ctx, attempt)) {
      const rec = structuredClone(attempt);
      rec.state = 'failed';
      rec.updated_at = nowIso;
      rec.extra = { ...(rec.extra ?? {}), expired: true };
      repo.upsertAttempt(rec);
      drop = true;
    } else if (!claimActive(ctx, claim)) {
      drop = true;
    }
    if (drop) repo.deleteClaim(claim.key);
  }
}

function expireAttemptIfNeeded(repo, clock, attempt) {
  const ctx = buildContext(repo, clock);
  if (!attemptExpired(ctx, attempt)) return null;
  const rec = structuredClone(attempt);
  rec.state = 'failed';
  rec.updated_at = clock.nowIso();
  rec.extra = { ...(rec.extra ?? {}), expired: true };
  const saved = repo.upsertAttempt(rec);
  releaseClaimsForAttempt(repo, attempt.id);
  return saved;
}

// ---------- attempt/claim record helpers ----------

function objectiveOr404Leader(repo, leader, oid) {
  const obj = repo.getObjective(oid);
  if (!obj || (leader && obj.leader !== leader)) {
    throw new ApiError(404, 'not_found', `objective ${oid} not found`, 'id');
  }
  return obj;
}

function createAttemptRecord(repo, clock, obj, kind, run, extra = null) {
  const existing = repo.listAttempts(obj.id).map((a) => a.id);
  const aid = nextAttemptId(existing, obj.id);
  const now = clock.nowIso();
  const recExtra = { idempotency_key: aid };
  if (extra) {
    for (const [k, v] of Object.entries(extra)) if (v) recExtra[k] = v;
  }
  return repo.upsertAttempt({
    id: aid, objective_id: obj.id, leader: obj.leader ?? null,
    kind, state: 'pending', run: run ?? null,
    version: 1, created_at: now, updated_at: now, extra: recExtra,
  });
}

function takeClaims(repo, clock, obj, attempt, keys, extra = null) {
  // Write-site guard (defense in depth behind the admission checks):
  // never upsert-replace another objective's live claim. Automatic
  // admission passes no override, so a requested body.key naming a
  // foreign live key is refused here even if a caller-side check is
  // bypassed; the manual path's explicit override_reason remains the
  // only escape (work.py parity). String-normalized via
  // findClaimConflict, so a numeric stored key cannot be replaced by
  // a string request (or vice versa) at the store layer.
  if (!extra?.override_reason) {
    const conflict = findClaimConflict(repo, clock, obj, keys);
    if (conflict) throwKeyConflict(conflict);
  }
  const out = [];
  for (const k of keys) {
    out.push(repo.upsertClaim({
      key: k, leader: obj.leader ?? null,
      objective_id: obj.id, attempt_id: attempt.id,
      run: attempt.run ?? null,
      created_at: clock.nowIso(), version: 1,
      extra: { ...(extra ?? {}) },
    }));
  }
  return out;
}

function appendAttemptEvent(repo, clock, leader, attempt, kind, oid, keys) {
  repo.appendEvent({
    type: 'attempt.created', leader, entity_id: attempt.id,
    at: clock.nowIso(), body: { kind, objective_id: oid, keys },
  });
}

function setAttemptState(repo, clock, attempt, state, run = null, extra = null) {
  const rec = structuredClone(attempt);
  rec.state = state;
  if (run) rec.run = run;
  rec.updated_at = clock.nowIso();
  if (extra) rec.extra = { ...(rec.extra ?? {}), ...extra };
  return repo.upsertAttempt(rec);
}

function updateClaimRuns(repo, attemptId, run) {
  for (const claim of repo.listClaims()) {
    if (claim.attempt_id === attemptId) {
      repo.upsertClaim({ ...structuredClone(claim), run });
    }
  }
}

// Refuse when any effective key (the objective's keys, or a caller-
// requested body.key replacing them) is held by another open objective
// or covered by another objective's active claim. evaluate() only sees
// obj.keys, so automatic admission must re-check the keys it is about
// to write — otherwise a requested key could upsert-replace a live
// foreign claim while its attempt stays pending. All-or-none: every
// key is checked before any claim is written.
// Keys are string identifiers. Compare string-normalized so a
// non-string requested key (e.g. the number 123 against a live
// claim on '123') cannot slip past the JS-side check and then
// collide/replace the claim at the store layer (SQLite TEXT
// affinity) while the foreign attempt stays pending.
const sameKey = (a, b) => String(a) === String(b);

// First live claim (string-normalized key match) held by another
// objective covering any effective key, or null. Scanning the claim
// records — rather than a point getClaim(k) lookup — is what makes
// a numeric recorded key (456) conflict with a string request
// ('456') and vice versa, on both the memory and SQLite adapters.
function findClaimConflict(repo, clock, obj, keys) {
  if (!keys.length) return null;
  const fresh = buildContext(repo, clock);
  for (const k of keys) {
    for (const claim of fresh.claims) {
      if (!sameKey(claim.key, k) || claim.objective_id === obj.id) continue;
      if (claimActive(fresh, claim)) return [String(k), claim];
    }
  }
  return null;
}

function throwKeyConflict([k, claim]) {
  throw new ApiError(
    409, 'key_conflict',
    `key ${k} is claimed by ${claim.objective_id} (leader ${claim.leader}, attempt ${claim.attempt_id})`,
    'key',
  );
}

function assertKeysFree(repo, clock, obj, keys) {
  if (!keys.length) return;
  const fresh = buildContext(repo, clock);
  const effective = new Set(keys);
  for (const other of fresh.objectives) {
    if (other.id === obj.id) continue;
    if (['done', 'canceled'].includes(other.status)) continue;
    const shared = [...effective]
      .filter((k) => (other.keys ?? []).some((ok) => sameKey(ok, k)))
      .map(String).sort();
    if (shared.length) {
      throw new ApiError(409, 'key_conflict', `key ${shared[0]} held by ${other.id}`, 'key');
    }
  }
  const conflict = findClaimConflict(repo, clock, obj, keys);
  if (conflict) throwKeyConflict(conflict);
}

// A caller-requested claim key must be a string (an absent/empty
// key falls back to the objective's declared keys, as before).
// Refusing other JSON types here keeps a malformed key from being
// written as a claim that collides with a live string key at the
// store layer while missing the conflict check above.
function requestedKeyOrThrow(body) {
  const requested = body.key;
  if (requested && typeof requested !== 'string') {
    throw new ApiError(422, 'validation_failed', 'key must be a string', 'key');
  }
  return requested || null;
}

// Refuse admission when the objective already has an unresolved
// (pending/uncertain-unexpired, or accepted) attempt. Used for the
// early pre-check and — critically — re-run inside the admission
// transaction on a fresh read: two service processes sharing one
// SQLite database can both pass the outside check, after which the
// loser's BEGIN IMMEDIATE transaction must see the winner's
// committed attempt. The in-transaction foreign-key recheck cannot
// catch this, because a same-objective claim is not a foreign
// conflict and would simply be replaced, leaving two pending
// attempts.
function assertNoUnresolvedAttempts(repo, clock, oid) {
  const fresh = buildContext(repo, clock);
  const unresolved = unresolvedAttempts(fresh, oid);
  if (unresolved.length) {
    throw new ApiError(
      409, 'attempt_unresolved',
      `attempt ${unresolved[0].id} is unresolved for ${oid}`,
      'attempt_id',
    );
  }
}

function attemptOr404(repo, ctx) {
  const oid = ctx.params.id;
  const aid = ctx.params.aid;
  const leader = ctx.params.l;
  const attempt = repo.getAttempt(aid);
  // Scope to the path leader, mirroring objectiveOr404Leader on the
  // admission paths: HTTP auth binds the token to the path leader
  // only, so without this a foreign leader's token could transition
  // (and release the claims of) another leader's attempt.
  if (!attempt || attempt.objective_id !== oid
    || (leader && attempt.leader !== leader)) {
    throw new ApiError(404, 'not_found', `attempt ${aid} not found`, 'aid');
  }
  return attempt;
}

const pySession = (v) => (v == null ? 'None' : v);

// ---------- handlers (serve mode) ----------

export function createAttemptHandlers(repo, clock) {
  function claimObjective(ctx) {
    purgeClaims(repo, clock);
    const leader = ctx.params.l;
    const oid = ctx.params.id;
    const body = ctx.body ?? {};
    const obj = objectiveOr404Leader(repo, leader, oid);
    const ectx = buildContext(repo, clock);
    const caller = callerInfo(ectx, ctx.token, body);
    // Hold / quest refusals first: no override of any kind applies.
    preflightCommon(ectx, obj);

    const sessionOverride = body.session_override || body.sessionOverride || null;
    const overrideReason = body.override_reason || body.overrideReason || null;

    if (!scopeOk(ectx, obj, caller) && !sessionOverride) {
      const target = obj.session || 'blank session';
      throw new ApiError(
        409, 'other_session',
        `objective ${oid} belongs to session ${target}; caller session is ${pySession(caller.session)}`,
        'session',
      );
    }
    const overlap = caller.session ? otherSessionOverlap(ectx, obj, caller.session) : null;
    if (overlap && !sessionOverride) {
      throw new ApiError(
        409, 'other_session',
        `title overlaps recent item ${overlap.id} of session ${overlap.session} by 0.6 or more`,
        'session',
      );
    }

    assertNoUnresolvedAttempts(repo, clock, oid);

    const requested = requestedKeyOrThrow(body);
    const keys = requested ? [requested] : ((obj.keys ?? []).length ? [...obj.keys] : [`${oid}-claim`]);
    // All-or-none: every effective key (a requested body.key included)
    // is conflict-checked against live claims before any write, with
    // string-normalized comparison so a numeric recorded key cannot
    // slip past a string request (or vice versa) and then coexist
    // with — or replace, at the store layer — the live foreign claim
    // while its attempt stays pending. An explicit override_reason
    // remains the only escape, as in work.py.
    let conflict = findClaimConflict(repo, clock, obj, keys);
    if (conflict && !overrideReason) throwKeyConflict(conflict);

    const [inflight] = runInflight(ectx, obj);
    if (inflight.length) {
      throw new ApiError(422, 'not_auto_startable', `run ${inflight[0]} in flight`, 'run');
    }

    const extra = {};
    if (sessionOverride) extra.session_override = sessionOverride;
    if (overrideReason) extra.override_reason = overrideReason;
    // One commit: attempt + every claim + event land together or not at all.
    return repo.atomic(() => {
      // Re-check unresolved attempts inside the commit (no override
      // exempts this, mirroring the pre-check) so a competing
      // admission on another connection/process that committed after
      // the pre-check is seen here under BEGIN IMMEDIATE.
      assertNoUnresolvedAttempts(repo, clock, oid);
      // Re-check inside the commit (unless an explicit override
      // reason was given) so a claim landing between the pre-check
      // and this write cannot be replaced while its attempt stays
      // pending — mirroring the automatic path's in-commit check.
      if (!overrideReason) {
        const raced = findClaimConflict(repo, clock, obj, keys);
        if (raced) throwKeyConflict(raced);
      }
      const attempt = createAttemptRecord(repo, clock, obj, 'manual', body.run ?? null, extra);
      const claims = takeClaims(repo, clock, obj, attempt, keys, extra);
      appendAttemptEvent(repo, clock, leader, attempt, 'manual', oid, keys);
      // NOT-1689: a main dispatch under the empty/ended-lead fallback
      // logs the takeover in Quest history (label unchanged).
      if (caller.isMain && questRouteFor(ectx, obj, caller).fallbackMain) {
        maybeLogQuestTakeover(repo, clock, obj.quest, caller.session, 'claim');
      }
      return [200, {
        attempt_id: attempt.id, objective_id: oid,
        key: keys[0], attempt: clean(attempt),
        claims: claims.map(clean),
      }, {}];
    });
  }

  function createAttempt(ctx) {
    purgeClaims(repo, clock);
    const leader = ctx.params.l;
    const oid = ctx.params.id;
    const body = ctx.body ?? {};
    const obj = objectiveOr404Leader(repo, leader, oid);
    const ectx = buildContext(repo, clock);
    const caller = callerInfo(ectx, ctx.token, body);
    const focus = focusFor(ectx, leader);
    const autoRec = autoStartRec(ectx, leader);
    if (!autoRec.enabled) {
      throw new ApiError(409, 'auto_start_stopped', `auto-start is stopped for leader ${leader}`, 'enabled');
    }
    preflightCommon(ectx, obj);

    if (!scopeOk(ectx, obj, caller)) {
      throw new ApiError(
        409, 'other_session',
        `objective ${oid} belongs to session ${pySession(obj.session)}; caller session is ${pySession(caller.session)}`,
        'session',
      );
    }

    assertNoUnresolvedAttempts(repo, clock, oid);

    const ev = evaluate(ectx, obj, focus);
    if (ev.blockers.length) {
      const [code, message] = ev.blockers[0];
      const status = ['key_conflict', 'attempt_unresolved'].includes(code) ? 409 : 422;
      throw new ApiError(status, code, message, 'objective_id');
    }
    if (!ev.auto) {
      throw new ApiError(422, 'not_auto_startable', ev.autoReasons.join('; '), 'action_class');
    }

    const requested = requestedKeyOrThrow(body);
    const keys = requested ? [requested] : [...(obj.keys ?? [])];
    // Check the effective keys (requested body.key included) before
    // writing any claim; re-checked inside the commit so a claim
    // landing between the check and the write cannot be replaced.
    assertKeysFree(repo, clock, obj, keys);
    const attemptExtra = body.runtime ? { runtime: body.runtime } : null;
    return repo.atomic(() => {
      // Re-check unresolved attempts inside the commit (see
      // assertNoUnresolvedAttempts): a competing admission that
      // committed on another connection after the pre-check must
      // refuse here, not create a second pending attempt.
      assertNoUnresolvedAttempts(repo, clock, oid);
      assertKeysFree(repo, clock, obj, keys);
      const attempt = createAttemptRecord(repo, clock, obj, 'automatic', body.run ?? null, attemptExtra);
      if (keys.length) takeClaims(repo, clock, obj, attempt, keys);
      appendAttemptEvent(repo, clock, leader, attempt, 'automatic', oid, keys);
      if (caller.isMain && questRouteFor(ectx, obj, caller).fallbackMain) {
        maybeLogQuestTakeover(repo, clock, obj.quest, caller.session, 'create_attempt');
      }
      return [201, clean(attempt), {}];
    });
  }

  function acceptAttempt(ctx) {
    const attempt = attemptOr404(repo, ctx);
    const body = ctx.body ?? {};
    if (['pending', 'uncertain'].includes(attempt.state)) {
      const expired = expireAttemptIfNeeded(repo, clock, attempt);
      if (expired) {
        throw new ApiError(
          422, 'attempt_expired',
          `attempt ${attempt.id} expired unaccepted after ${ATTEMPT_TTL_SECONDS}s`,
          'attempt_id',
        );
      }
    }
    if (attempt.state === 'accepted') {
      const run = body.run || null;
      if (run && attempt.run && run !== attempt.run) {
        throw new ApiError(422, 'validation_failed', `attempt already accepted with run ${attempt.run}`, 'run');
      }
      return [200, clean(attempt), {}];
    }
    if (['failed', 'complete'].includes(attempt.state)) {
      if (attempt.extra?.expired) {
        throw new ApiError(422, 'attempt_expired', `attempt ${attempt.id} expired unaccepted`, 'attempt_id');
      }
      throw new ApiError(422, 'validation_failed', `attempt is ${attempt.state}`, 'state');
    }
    const run = body.run || attempt.run || null;
    return repo.atomic(() => {
      const saved = setAttemptState(repo, clock, attempt, 'accepted', run);
      if (run) updateClaimRuns(repo, attempt.id, run);
      return [200, clean(saved), {}];
    });
  }

  function uncertainAttempt(ctx) {
    const attempt = attemptOr404(repo, ctx);
    if (attempt.state === 'uncertain') return [200, clean(attempt), {}];
    if (attempt.state !== 'pending') {
      throw new ApiError(422, 'validation_failed', `attempt is ${attempt.state}`, 'state');
    }
    const expired = expireAttemptIfNeeded(repo, clock, attempt);
    if (expired) {
      throw new ApiError(422, 'attempt_expired', `attempt ${attempt.id} expired unaccepted`, 'attempt_id');
    }
    return [200, clean(setAttemptState(repo, clock, attempt, 'uncertain')), {}];
  }

  function failAttempt(ctx) {
    const attempt = attemptOr404(repo, ctx);
    if (attempt.state === 'failed') return [200, clean(attempt), {}];
    if (attempt.state === 'complete') {
      throw new ApiError(422, 'validation_failed', 'attempt is complete', 'state');
    }
    return repo.atomic(() => {
      const saved = setAttemptState(repo, clock, attempt, 'failed');
      releaseClaimsForAttempt(repo, attempt.id);
      return [200, clean(saved), {}];
    });
  }

  function completeAttempt(ctx) {
    const attempt = attemptOr404(repo, ctx);
    if (attempt.state === 'complete') return [200, clean(attempt), {}];
    if (attempt.state === 'failed') {
      throw new ApiError(422, 'validation_failed', 'attempt is failed', 'state');
    }
    if (attempt.state !== 'accepted') {
      throw new ApiError(
        422, 'attempt_not_accepted',
        'complete requires an accepted run (launch or reconcile first)',
        'state',
      );
    }
    return repo.atomic(() => {
      const saved = setAttemptState(repo, clock, attempt, 'complete');
      releaseClaimsForAttempt(repo, attempt.id);
      return [200, clean(saved), {}];
    });
  }

  function reconcileAttempt(ctx) {
    const attempt = attemptOr404(repo, ctx);
    const body = ctx.body ?? {};
    if (attempt.state === 'accepted') return [200, clean(attempt), {}];
    if (['failed', 'complete'].includes(attempt.state)) {
      throw new ApiError(422, 'validation_failed', `attempt is ${attempt.state}`, 'state');
    }
    const explicitRun = body.run || null;
    let results = [];
    try { results = repo.listResults() ?? []; } catch { results = []; }
    const byRun = new Map(results.map((r) => [r.run, r]));
    const candidates = [];
    for (const k of [attempt.id, explicitRun, attempt.run]) {
      if (k && byRun.has(k) && !candidates.includes(byRun.get(k))) candidates.push(byRun.get(k));
    }
    if (!candidates.length) candidates.push(...results);
    let matched = null;
    for (const rec of candidates) {
      const result = rec.result && typeof rec.result === 'object' ? rec.result : {};
      const extra = rec.extra && typeof rec.extra === 'object' ? rec.extra : {};
      if (rec.run === attempt.id
        || extra.idempotency_key === attempt.id
        || extra.attempt_id === attempt.id
        || result.idempotency_key === attempt.id
        || result.attempt_id === attempt.id
        || (explicitRun && rec.run === explicitRun)
        || (attempt.run && rec.run === attempt.run)) {
        matched = rec;
        break;
      }
    }
    if (!matched) {
      if (attempt.state === 'pending') {
        return [200, clean(setAttemptState(repo, clock, attempt, 'uncertain')), {}];
      }
      return [200, clean(attempt), {}];
    }
    const run = matched.run ?? null;
    return repo.atomic(() => {
      const saved = setAttemptState(repo, clock, attempt, 'accepted', run);
      if (run) updateClaimRuns(repo, attempt.id, run);
      return [200, clean(saved), {}];
    });
  }

  return Object.freeze({
    claimObjective, createAttempt, acceptAttempt, uncertainAttempt,
    failAttempt, completeAttempt, reconcileAttempt,
  });
}

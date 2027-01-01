// Routing labels select a chat under one leader credential. Only
// existing Sessions evidence can disqualify a named chat.
import { isValidSessionLabel } from './session-label.mjs';

const GONE_STATES = new Set([
  'gone', 'dead', 'confirmed_gone', 'confirmed-gone', 'ended',
  'canceled', 'cancelled',
]);

function normalizeLead(value) {
  if (value == null || value === '') return null;
  return String(value);
}

// {present, lead}: present means the record carries the routing hint
// at all (top-level `lead`, or a legacy `extra.lead` from an import).
export function questLeadOf(quest) {
  if (!quest || typeof quest !== 'object') return { present: false, lead: null };
  if (Object.prototype.hasOwnProperty.call(quest, 'lead')) {
    return { present: true, lead: normalizeLead(quest.lead) };
  }
  if (quest.extra && typeof quest.extra === 'object'
    && Object.prototype.hasOwnProperty.call(quest.extra, 'lead')) {
    return { present: true, lead: normalizeLead(quest.extra.lead) };
  }
  return { present: false, lead: null };
}

export function workLeadOf(obj, quest, ended, explicitMode = true) {
  // NOT-1919: a nonempty Quest lead routes every Objective in the
  // Quest first — even over a live Objective lead, and even when the
  // Quest lead is only unknown (not confirmed ended): it stays queued
  // to that lead. A confirmed-ended Quest lead is returned as-is so
  // routeForLead falls back to main, never to the Objective lead.
  // misc has no Quest, so it keeps the previous behaviour below.
  // Empty or lead-less Quest leads likewise fall through: a live
  // Objective lead wins, otherwise the present-hint/legacy rules
  // below decide between main fallback and the legacy pool.
  const isMisc = obj?.quest === 'misc';
  const hint = isMisc ? { present: false, lead: null } : questLeadOf(quest);
  if (hint.lead) return { present: true, lead: hint.lead };
  if (obj?.lead && !ended(obj.lead)) return { present: true, lead: obj.lead };
  // Preserve pre-routing token-bound clients on unlabelled legacy rows.
  const present = hint.present || Boolean(obj?.lead) || (explicitMode && Boolean(quest));
  return { present, lead: hint.lead };
}

export function parseIfMatchHeader(value) {
  if (value == null) return null;
  const v = String(value).trim().replace(/^(W\/)?"?/, '').replace(/"$/, '');
  return /^-?\d+$/.test(v) ? Number(v) : null;
}

export function validateLeadValue(value, field = 'lead') {
  if (value === null) return null;
  if (!isValidSessionLabel(value)) {
    const err = new Error('lead must be an opaque runtime:id label or null');
    err.apiStatus = 422;
    err.apiCode = 'validation_failed';
    err.apiField = field;
    throw err;
  }
  return value;
}

// Pure route decision shared by work.mjs and attempt.mjs. Callers
// supply their own signal-backed `leadEnded` / `callerIsMain`
// predicates (work ctx methods, attempt ctx helpers, or the direct
// repository signal lookups below).
export function routeForLead({
  present, lead, leadEnded = false, callerSession = null,
  callerIsMain = false, adminNoSession = false,
} = {}) {
  if (!present) {
    return { mode: 'legacy', present: false, lead: null, fallbackMain: false, visible: null };
  }
  if (adminNoSession) {
    return { mode: 'admin', present: true, lead, fallbackMain: false, visible: true };
  }
  if (lead && !leadEnded) {
    return {
      mode: 'lead', present: true, lead, fallbackMain: false,
      visible: callerSession === lead,
    };
  }
  return {
    mode: 'main_fallback', present: true, lead, fallbackMain: true,
    visible: Boolean(callerIsMain),
  };
}

// ---------- direct repository signal lookups (settle/handlers) ----------

function signalBody(signal) {
  const body = signal?.body;
  return body && typeof body === 'object' && !Array.isArray(body) ? body : {};
}

function repoSessionSignal(repo, sessionId) {
  if (!sessionId) return null;
  try {
    const direct = repo.getSignal?.('session', sessionId);
    if (direct) return direct;
  } catch { /* fall through to the scan */ }
  try {
    for (const s of repo.listSignals?.('session') ?? []) {
      const body = signalBody(s);
      if ([body.session, body.id, body.key, s.key].includes(sessionId)) return s;
    }
  } catch { /* no signal evidence */ }
  return null;
}

export function sessionConfirmedGoneInRepo(repo, sessionId) {
  const sig = repoSessionSignal(repo, sessionId);
  if (!sig) return false;
  const body = signalBody(sig);
  if (body.confirmed_gone || body.gone_confirmed) return true;
  if (body.gone === true) return true;
  const state = body.state || body.status || body.phase;
  return state ? GONE_STATES.has(String(state).toLowerCase()) : false;
}

export function sessionIsMainInRepo(repo, sessionId) {
  const sig = repoSessionSignal(repo, sessionId);
  if (!sig) return false;
  const body = signalBody(sig);
  return Boolean(body.main || body.is_main || body.verified_main
    || body.is_verified_main || body.role === 'main');
}

// ---------- Quest history ----------

export function questHistoryOf(quest) {
  const history = quest?.extra?.history;
  return Array.isArray(history) ? history : [];
}

// Append one history entry to a Quest record (already cloned by the
// caller or cloned here) and return the record to write. History is
// preserved verbatim across writes: entries are only ever appended.
export function withQuestHistoryEntry(quest, entry) {
  const rec = structuredClone(quest);
  const extra = { ...(rec.extra ?? {}) };
  extra.history = [...(Array.isArray(extra.history) ? extra.history : []), entry];
  rec.extra = extra;
  return rec;
}

// Log a main takeover of a Quest whose lead routes to main (empty or
// ended lead) exactly once per (lead, main session) pair. The `lead`
// label itself is never changed here. Must be called inside the
// caller's repo.atomic transaction (claim/admission/record), never
// from a read. Returns true when an entry was appended.
export function maybeLogQuestTakeover(repo, clock, questId, mainSession, actionKind = null) {
  if (!questId || !mainSession) return false;
  const quest = repo.getQuest(questId);
  if (!quest) return false;
  const { lead } = questLeadOf(quest);
  if (lead && !sessionConfirmedGoneInRepo(repo, lead)) return false;
  const already = questHistoryOf(quest).some((e) => e
    && e.action === 'takeover' && e.by === mainSession && e.lead === lead);
  if (already) return false;
  const at = clock.nowIso();
  const entry = {
    action: 'takeover', by: mainSession, session: mainSession,
    main: mainSession, takeover_by: mainSession,
    lead, from_lead: lead, previous_lead: lead,
    ...(actionKind ? { via: actionKind } : {}), at,
  };
  repo.upsertQuest(withQuestHistoryEntry(quest, entry));
  repo.appendEvent({
    type: 'quest.takeover', leader: quest.leader ?? null, entity_id: quest.id,
    at, body: {
      lead, from_lead: lead, by: mainSession, session: mainSession,
      takeover_by: mainSession, ...(actionKind ? { via: actionKind } : {}),
    },
  });
  return true;
}

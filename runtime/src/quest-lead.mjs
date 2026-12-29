// NOT-1689 Quest lead routing.
//
// The leader (one credential, leader-scoped token) owns every Quest;
// a chat is a plain opaque `runtime:id` label and the Quest's `lead`
// field is only a routing hint naming the chat that currently leads
// the Quest. Effective route for a Quest's work:
// - `lead` present and naming a chat the existing board Sessions
//   lifecycle does NOT confirm ended -> that chat only (the live
//   lead). Main and earlier chats get no duplicate work.
// - `lead` present but empty (null/'') or naming an ended chat
//   (session signal gone/dead/confirmed_gone/ended/canceled) ->
//   the leader's main session. Main continues automatically; the
//   first mutating main action (dispatch or record) logs a takeover
//   in Quest history even when the label stays unchanged.
// - `lead` absent entirely (legacy Quest rows seeded/imported before
//   this field existed) -> the legacy Objective-session visibility
//   rules apply unchanged, so pre-NOT-1689 rows read exactly as they
//   did under NOT-1695.
// No heartbeat, token actor, generation, lease, expiry or renewal is
// introduced: liveness is only the stored session signal the board
// already carries, and absence of that evidence never releases work
// from a named lead to main.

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
  const { present, lead } = questLeadOf(quest);
  if (!present) return false;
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

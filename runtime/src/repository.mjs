import { cleanAskedAt } from './asked-at.mjs';
// Repository interface and in-memory implementation.
// Port of src/quest_service/repository.py (InMemoryRepository).
//
// Every entity record is a plain JSON-like object. Upserts bump the
// per-entity `version` and stamp the global monotonic `revision`,
// one commit per write. Unknown objective fields live in `extra`.
// `atomic(fn)` groups writes: on any exception (or an injected
// commit failure) the snapshot taken at entry is restored, so a
// failed commit exposes neither the writes, their events, nor a
// revision move. The API is synchronous, matching the Python one
// and the single-threaded Node server loop.

export const REPOSITORY_METHODS = Object.freeze([
  'clear',
  'upsertGoal', 'getGoal', 'listGoals',
  'upsertQuest', 'getQuest', 'listQuests', 'conditionalUpsertQuest',
  'upsertObjective', 'getObjective', 'listObjectives',
  'getFocus', 'setFocus',
  'appendEvent', 'listEvents',
  'upsertClaim', 'getClaim', 'listClaims', 'deleteClaim',
  'upsertAttempt', 'getAttempt', 'listAttempts',
  'putObjectiveEvent', 'listObjectiveEvents',
  'putSignal', 'getSignal', 'listSignals',
  'putResult', 'getResult', 'listResults',
  'putToken', 'getToken', 'getTokenBySecret', 'listTokens',
  'putIdempotency', 'getIdempotency',
  'upsertImport', 'getImport', 'listImports',
  'putSetting', 'getSetting',
  'upsertRoutine', 'getRoutine', 'listRoutines',
  'putRoutineFiring', 'getRoutineFiring', 'listRoutineFirings',
  'atomic',
]);

// Field sets checked against openapi schemas by the drift scenario;
// mirrors domain.py dataclass fields.
export const OBJECTIVE_FIELDS = new Set([
  'id', 'leader', 'title', 'label', 'owner', 'lead', 'session', 'raised_in',
  'status', 'waiting_on', 'check_by', 'goal_id', 'quest', 'no_goal_reason',
  'parent', 'depends_on', 'keys', 'skip', 'action_class', 'done_tier',
  'done_check', 'client', 'wake', 'handed_over', 'reported', 'ask',
  'asked_at', 'proposal_ids', 'recommendations', 'dealer_issue',
  'routine_id', 'routine_firing_id', 'form', 'version', 'revision', 'extra',
]);

const RESERVED = new Set(['id', 'leader', 'version', 'revision', 'session', 'raised_in']);

export function mergeObjectiveFields(record, patch) {
  const out = structuredClone(record ?? {});
  const extra = { ...(out.extra ?? {}) };
  // defineProperty, not assignment: a JSON-parsed "__proto__" key
  // is ordinary data (Python dicts keep it as a key). Assignment
  // would invoke the Object.prototype __proto__ setter, silently
  // dropping a primitive value or replacing extra's prototype
  // with an object value, and the key would never persist even
  // though the create hash includes it.
  const defineOwn = (target, key, value) => {
    Object.defineProperty(target, key, {
      value, enumerable: true, configurable: true, writable: true,
    });
  };
  for (const [k, v] of Object.entries(patch ?? {})) {
    if (RESERVED.has(k)) continue;
    if (OBJECTIVE_FIELDS.has(k)) defineOwn(out, k, structuredClone(v));
    else defineOwn(extra, k, structuredClone(v));
  }
  out.extra = extra;
  return out;
}

const clone = (v) => (v == null ? v : structuredClone(v));
const pairKey = (a, b) => JSON.stringify([a, b]);

export class MemoryRepository {
  constructor() {
    this._txnDepth = 0;
    this.failNextCommit = false;
    this.clear();
  }

  clear() {
    this.revision = 0;
    this._goals = new Map();
    this._quests = new Map();
    this._objectives = new Map();
    this._focus = new Map();
    this._events = [];
    this._objectiveEvents = [];
    this._claims = new Map();
    this._attempts = new Map();
    this._signals = new Map();
    this._results = new Map();
    this._tokens = new Map();
    this._idempotency = new Map();
    this._imports = new Map();
    this._settings = new Map();
    this._routines = new Map();
    this._routineFirings = new Map();
  }

  _snapshot() {
    return {
      revision: this.revision,
      goals: clone([...this._goals]),
      quests: clone([...this._quests]),
      objectives: clone([...this._objectives]),
      focus: clone([...this._focus]),
      events: clone(this._events),
      objectiveEvents: clone(this._objectiveEvents),
      claims: clone([...this._claims]),
      attempts: clone([...this._attempts]),
      signals: clone([...this._signals]),
      results: clone([...this._results]),
      tokens: clone([...this._tokens]),
      idempotency: clone([...this._idempotency]),
      imports: clone([...this._imports]),
      settings: clone([...this._settings]),
      routines: clone([...this._routines]),
      routineFirings: clone([...this._routineFirings]),
    };
  }

  _restore(s) {
    this.revision = s.revision;
    this._goals = new Map(s.goals);
    this._quests = new Map(s.quests);
    this._objectives = new Map(s.objectives);
    this._focus = new Map(s.focus);
    this._events = s.events;
    this._objectiveEvents = s.objectiveEvents;
    this._claims = new Map(s.claims);
    this._attempts = new Map(s.attempts);
    this._signals = new Map(s.signals);
    this._results = new Map(s.results);
    this._tokens = new Map(s.tokens);
    this._idempotency = new Map(s.idempotency);
    this._imports = new Map(s.imports);
    this._settings = new Map(s.settings);
    this._routines = new Map(s.routines);
    this._routineFirings = new Map(s.routineFirings);
  }

  // Run fn() as one commit. Nested calls join the outer transaction.
  atomic(fn) {
    if (this._txnDepth > 0) {
      this._txnDepth += 1;
      try { return fn(this); } finally { this._txnDepth -= 1; }
    }
    const snapshot = this._snapshot();
    this._txnDepth = 1;
    let result;
    try {
      result = fn(this);
    } catch (err) {
      this._txnDepth = 0;
      this._restore(snapshot);
      throw err;
    }
    this._txnDepth = 0;
    if (this.failNextCommit) {
      this.failNextCommit = false;
      this._restore(snapshot);
      throw new Error('injected commit failure');
    }
    return result;
  }

  _commit() {
    this.revision += 1;
    return this.revision;
  }

  _upsert(store, key, record) {
    const rec = clone(record);
    const old = store.get(key);
    if (old == null) rec.version ??= 1;
    else rec.version = Number(old.version ?? 1) + 1;
    rec.revision = this._commit();
    store.set(key, rec);
    return clone(rec);
  }

  _get(store, key) {
    const v = store.get(key);
    return v == null ? null : clone(v);
  }

  _list(store, pred = null) {
    return [...store.values()].filter((v) => pred == null || pred(v)).map(clone);
  }

  upsertGoal(record) { return this._upsert(this._goals, record.id, record); }
  getGoal(id) { return this._get(this._goals, id); }
  listGoals(leader = null) { return this._list(this._goals, (r) => leader == null || r.leader === leader); }

  upsertQuest(record) { return this._upsert(this._quests, record.id, record); }
  // NOT-1689: single conditional write per full Quest ID. The stored
  // Quest is replaced (version+1, one revision) only when its current
  // version still equals `expectedVersion`; a mismatch (or a missing
  // Quest) writes nothing and returns null, so the last successful
  // conditional write wins and a stale writer can never clobber it.
  conditionalUpsertQuest(record, expectedVersion) {
    return this.atomic(() => {
      const old = this._quests.get(record.id);
      if (old == null) return null;
      if (Number(old.version ?? 1) !== Number(expectedVersion)) return null;
      return this._upsert(this._quests, record.id, record);
    });
  }
  getQuest(id) { return this._get(this._quests, id); }
  listQuests(leader = null) { return this._list(this._quests, (r) => leader == null || r.leader === leader); }

  upsertObjective(record) { return this._upsert(this._objectives, record.id, cleanAskedAt(record)); }
  getObjective(id) { return cleanAskedAt(this._get(this._objectives, id)); }
  listObjectives(leader = null) { return this._list(this._objectives, (r) => leader == null || r.leader === leader).map(cleanAskedAt); }

  getFocus(leader) { return this._get(this._focus, leader); }
  setFocus(leader, focus) {
    const old = this._focus.get(leader);
    const rec = {
      leader,
      focus: [...focus],
      version: old ? Number(old.version ?? 1) + 1 : 1,
      revision: this._commit(),
    };
    this._focus.set(leader, rec);
    return clone(rec);
  }

  appendEvent(record) {
    const rec = clone(record);
    rec.revision = this._commit();
    rec.seq = rec.revision;
    this._events.push(rec);
    return clone(rec);
  }
  listEvents(after = 0) {
    return this._events.filter((e) => (e.seq ?? 0) > after).map(clone);
  }

  upsertClaim(record) { return this._upsert(this._claims, record.key, record); }
  getClaim(key) { return this._get(this._claims, key); }
  listClaims(leader = null, key = null) {
    return this._list(this._claims, (r) =>
      (leader == null || r.leader === leader) && (key == null || r.key === key));
  }
  deleteClaim(key) {
    if (!this._claims.has(key)) return false;
    this._claims.delete(key);
    this._commit();
    return true;
  }

  upsertAttempt(record) { return this._upsert(this._attempts, record.id, record); }
  getAttempt(id) { return this._get(this._attempts, id); }
  listAttempts(objectiveId = null) {
    return this._list(this._attempts, (r) => objectiveId == null || r.objective_id === objectiveId);
  }

  putObjectiveEvent(record) {
    this._objectiveEvents.push(clone(record));
    return clone(record);
  }
  listObjectiveEvents(objectiveId, kind = null) {
    return this._objectiveEvents
      .filter((e) => e.objective_id === objectiveId && (kind == null || e.kind === kind))
      .map(clone);
  }

  putSignal(record) { return this._upsert(this._signals, pairKey(record.kind, record.key), record); }
  getSignal(kind, key) { return this._get(this._signals, pairKey(kind, key)); }
  listSignals(kind = null) { return this._list(this._signals, (r) => kind == null || r.kind === kind); }

  putResult(record) { return this._upsert(this._results, record.run, record); }
  getResult(run) { return this._get(this._results, run); }
  listResults() { return this._list(this._results); }

  putToken(record) { return this._upsert(this._tokens, record.id, record); }
  getToken(id) { return this._get(this._tokens, id); }
  getTokenBySecret(secret) {
    if (!secret) return null;
    for (const tok of this._tokens.values()) {
      if (tok._secret === secret && !tok.revoked) return clone(tok);
    }
    return null;
  }
  listTokens() { return this._list(this._tokens); }

  putIdempotency(scopeKey, record) {
    this._idempotency.set(scopeKey, clone(record));
    return clone(record);
  }
  getIdempotency(scopeKey) { return this._get(this._idempotency, scopeKey); }

  upsertImport(record) { return this._upsert(this._imports, record.id, record); }
  getImport(id) { return this._get(this._imports, id); }
  listImports(leader = null) { return this._list(this._imports, (r) => leader == null || r.leader === leader); }

  putSetting(name, key, record) { return this._upsert(this._settings, pairKey(name, key), record); }
  getSetting(name, key) { return this._get(this._settings, pairKey(name, key)); }

  upsertRoutine(record) { return this._upsert(this._routines, pairKey(record.leader, record.id), record); }
  getRoutine(leader, routineId) { return this._get(this._routines, pairKey(leader, routineId)); }
  listRoutines(leader = null) { return this._list(this._routines, (r) => leader == null || r.leader === leader); }

  putRoutineFiring(record) { return this._upsert(this._routineFirings, record.key, record); }
  getRoutineFiring(key) { return this._get(this._routineFirings, key); }
  listRoutineFirings(leader = null, routineId = null) {
    return this._list(this._routineFirings, (r) =>
      (leader == null || r.leader === leader) && (routineId == null || r.routine_id === routineId));
  }
}

// Assert an adapter implements the repository interface. The memory
// adapter is also checked structurally against REPOSITORY_METHODS.
export function assertRepositoryAdapter(repo) {
  const missing = REPOSITORY_METHODS.filter((m) => typeof repo?.[m] !== 'function');
  if (missing.length) {
    throw new Error(`repository adapter missing methods: ${missing.join(', ')}`);
  }
  return true;
}

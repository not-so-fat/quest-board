// Operation handlers keyed by operationId.
//
// Implemented here (frozen boundary, NOT-1650): the repository
// projection reads and the simple goal/quest/token/import/signal
// writes, ported from FakeHandlers in http_api.py — these carry no
// lifecycle rules. Fake-mode objective create/update are the
// FakeHandlers ports (they stamp the token session and emit the
// created/updated event); the remaining fake-mode lifecycle
// operations stay enumerated stubs. In serve mode the objective
// lifecycle (create/update/evidence/ask/answer/reported/hold/
// resume/handover/accept) is ported in lifecycle.mjs (NOT-1653),
// and admission and attempt transitions (NOT-1656) are implemented
// from attempt.mjs (work.py ServeHandlers); fake mode keeps the
// attempt operations stubbed, matching the frozen boundary's mode
// split. Scheduled routines (NOT-1658) are implemented in
// routines.mjs and shared by both modes, as in Python
// (FakeHandlers.routine_handlers serves both). Settlement
// (submitResult/runEnd/record/closeQuest) remains explicit 501
// stubs (STUB_OPERATIONS) in serve mode, never silently missing.
// Serve imports use staged activation
// (NOT-1654) and both modes share token creation and revocation.
// Serve mode additionally enforces the ServiceHandlers scoped rules
// for goals, quests and focus (leader ownership of the named goal /
// quest / focus entries, quest-update mutability, and the owner
// quote requirement); the leader-ownership checks are boundary
// rules in both modes. Serve-mode reads are the work.py /
// service.py projections in work.mjs (getWork ranking and groups,
// outstanding-owner-ask projection, leader-scoped context with the
// dispatchable verdict and grades, active-only claims, and the
// transactional board with focus/signals/derived fields), each
// over one atomic read snapshot. Fake mode keeps the
// FakeHandlers projections. Cross-cutting checks
// (auth, scopes, session, idempotency, If-Match, request/response
// validation) live in http.mjs, before/after dispatch, as in Python.

import { randomBytes } from 'node:crypto';
import { ApiError } from './errors.mjs';
import { createAttemptHandlers } from './attempt.mjs';
import { ROUTINE_OPERATIONS, createRoutineHandlers } from './routines.mjs';
import { notImplementedHandler } from './registry.mjs';
import { mergeObjectiveFields } from './repository.mjs';
import { SERVE_LIFECYCLE_OPERATIONS, createServeLifecycleHandlers, readable, restoreIntLexemes } from './lifecycle.mjs';
import {
  actionClassesFromDoc, importObjective, pythonJsonDumpsSorted, setOwn, stageImport,
} from './import-staging.mjs';
import { parsePythonJson } from './python-json.mjs';

// The payload as parsed from the wire with Python number types
// intact (float literals as PythonFloat, big ints as BigInt), for
// staging and rendering original_bytes. HTTP dispatch supplies
// ctx.typedBody (and ctx.rawBody); direct handler callers may
// supply either, or hand PythonFloat/BigInt values in
// body.payload. A plain JSON.parse body carries no type
// information to recover, so it is the fallback — never a new
// refusal.
function wirePayload(ctx, body) {
  if (ctx.typedBody && 'payload' in ctx.typedBody) return ctx.typedBody.payload;
  if (typeof ctx.rawBody === 'string' && ctx.rawBody) {
    try {
      const typed = parsePythonJson(ctx.rawBody);
      if (typed && typeof typed === 'object' && 'payload' in typed) return typed.payload;
    } catch { /* fall through to the plain body */ }
  }
  return body?.payload;
}
import {
  serveGetAsks, serveGetBoard, serveGetObjectiveContext, serveGetWork, serveListClaims,
} from './work.mjs';

export { insertRoutineObjective, baseObjective } from './lifecycle.mjs';

// Admission + attempt transitions implemented in serve mode
// (NOT-1656, attempt.mjs); fake mode stubs them.
export const ATTEMPT_OPERATIONS = Object.freeze([
  'acceptAttempt', 'claimObjective', 'completeAttempt', 'createAttempt',
  'failAttempt', 'reconcileAttempt', 'uncertainAttempt',
]);

// Remaining serve-mode stubs after NOT-1653 (objective lifecycle),
// NOT-1656 (attempts) and NOT-1658 (routines): settlement stays 501.
export const STUB_OPERATIONS = Object.freeze([
  'closeQuest', 'recordObjective', 'runEnd', 'submitResult',
]);

// Scheduled routines are implemented in both modes (NOT-1658:
// routines.mjs, shared like Python's FakeHandlers.routine_handlers).
export { ROUTINE_OPERATIONS };

// In fake mode createObjective/updateObjective are implemented
// (FakeHandlers ports) and the other eight lifecycle operations stay
// stubs, as do the serve stubs above.
export const FAKE_IMPLEMENTED_OBJECTIVE_OPS = Object.freeze([
  'createObjective', 'updateObjective',
]);

export const SERVE_IMPLEMENTED_LIFECYCLE_OPS = SERVE_LIFECYCLE_OPERATIONS;

const clean = (rec) => {
  if (rec == null) return rec;
  const out = {};
  for (const [k, v] of Object.entries(structuredClone(rec))) {
    if (!k.startsWith('_')) out[k] = v;
  }
  return out;
};

function nextNumbered(ids, prefix) {
  const nums = new Set();
  for (const raw of ids) {
    const m = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\d+)$`).exec(raw ?? '');
    if (m) nums.add(Number(m[1]));
  }
  let n = 1;
  while (nums.has(n)) n += 1;
  return n;
}

function objectiveOr404(repo, oid) {
  const obj = repo.getObjective(oid);
  if (!obj) throw new ApiError(404, 'not_found', `objective ${oid} not found`, 'id');
  return obj;
}

// Port of quest_close_rows in settle.py: active quests ready to
// close because they have no open objectives, only stale ones, or
// only verification left. Never done quests or misc.
export function questCloseRows(repo, leader, today = '') {
  const isStale = (obj) => Boolean(
    today && obj.check_by && String(obj.check_by) < String(today),
  );
  const rows = [];
  const objectives = repo.listObjectives(leader);
  for (const quest of repo.listQuests(leader)) {
    const qid = quest.id;
    if (!qid || qid === 'misc' || quest.state !== 'active') continue;
    const inQuest = objectives.filter((o) => o.quest === qid);
    const open = inQuest.filter((o) => !['done', 'canceled'].includes(o.status));
    let reason;
    if (open.length === 0) reason = 'no_open';
    else if (open.every(isStale)) reason = 'stale';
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

// An extra named "__proto__" must never invoke the inherited setter.
function setExtra(extra, key, value) {
  Object.defineProperty(extra, key, {
    value: structuredClone(value), enumerable: true, configurable: true, writable: true,
  });
}

function applyPatch(rec, body, fields) {
  const out = structuredClone(rec);
  const extra = { ...(out.extra ?? {}) };
  for (const [k, v] of Object.entries(body ?? {})) {
    if (['id', 'leader', 'version', 'revision'].includes(k)) continue;
    if (fields.has(k)) out[k] = structuredClone(v);
    else setExtra(extra, k, v);
  }
  out.extra = extra;
  return out;
}

const GOAL_FIELDS = new Set(['id', 'leader', 'title', 'why', 'priority', 'review_date', 'state', 'banner', 'color', 'version', 'revision', 'extra']);
const QUEST_FIELDS = new Set(['id', 'leader', 'goal_id', 'title', 'summary', 'state', 'done_when', 'by', 'done', 'version', 'revision', 'extra']);

// Operations stubbed in fake mode: the serve stubs plus the eight
// serve-lifecycle operations fake mode does not implement (fake
// create/updateObjective above are the FakeHandlers ports) plus
// the serve-only attempt ops.
export const FAKE_STUB_OPERATIONS = Object.freeze([
  ...STUB_OPERATIONS,
  ...SERVE_LIFECYCLE_OPERATIONS.filter((op) => !FAKE_IMPLEMENTED_OBJECTIVE_OPS.includes(op)),
  ...ATTEMPT_OPERATIONS,
].sort());

// readable (the Python _readable rule) is shared with lifecycle.mjs.

function requireOwnerQuote(body) {
  const b = body ?? {};
  if (!readable(b.owner_quote)) {
    throw new ApiError(422, 'owner_quote_required', 'owner_quote is required', 'owner_quote');
  }
  if (!readable(b.source)) {
    throw new ApiError(422, 'owner_quote_required', 'source is required', 'source');
  }
  return [b.owner_quote, b.source];
}

const REF_RE = /([A-Z][A-Z0-9]{1,9}-\d+|#\d+|https?:\/\/\S+)/;

function hasNamedLink(text, dealerIssue = null) {
  if (dealerIssue) return true;
  const t = String(text ?? '');
  if (REF_RE.test(t)) return true;
  return /\b(pull request|PR|dealer)\b/i.test(t) && /[A-Za-z0-9]/.test(t);
}

function validateMergedCheck(record) {
  if (['done', 'canceled'].includes(record?.status)) return;
  if (record?.done_tier !== 'merged') return;
  if (record?.dealer_issue) return;
  if (!hasNamedLink(record?.done_check)) {
    throw new ApiError(422, 'merged_check_unresolvable',
      'done_check for a merged-tier objective must name a ticket, pull request or Dealer link', 'done_check');
  }
}

export function createHandlers(repo, clock, { mode = 'fake', doc = null } = {}) {
  if (!['fake', 'serve'].includes(mode)) {
    throw new Error(`createHandlers: unknown mode ${mode} (expected fake|serve)`);
  }
  const serve = mode === 'serve';
  // Import staging derives its action_class allowlist from the
  // OpenAPI document (service.py reads it from OPENAPI), so a
  // documented enum change moves staging with it.
  const actionClasses = actionClassesFromDoc(doc);
  const appendEvent = (type, leader, entityId, body = {}) =>
    repo.appendEvent({ type, leader, entity_id: entityId, at: clock.nowIso(), body });

  const handlers = {
    // ---- reads (repository projections) ----
    listGoals(ctx) {
      const leader = ctx.params.l;
      return [200, { leader, items: repo.listGoals(leader).map(clean), revision: repo.revision }, {}];
    },
    listQuests(ctx) {
      const leader = ctx.params.l;
      return [200, { leader, items: repo.listQuests(leader).map(clean), revision: repo.revision }, {}];
    },
    listObjectives(ctx) {
      const leader = ctx.params.l;
      let items = repo.listObjectives(leader);
      const status = ctx.query.status?.[0];
      const quest = ctx.query.quest?.[0];
      if (status) items = items.filter((o) => o.status === status);
      if (quest) items = items.filter((o) => o.quest === quest);
      return [200, { leader, items: items.map(clean), revision: repo.revision }, {}];
    },
    getObjective(ctx) {
      return [200, clean(objectiveOr404(repo, ctx.params.id)), {}];
    },
    getObjectiveContext(ctx) {
      // Serve mode is the work.py/ServiceHandlers port in work.mjs:
      // leader-scoped (a cross-leader read is a 404, never the other
      // leader's record), carrying grades plus the dispatchable
      // verdict. Fake mode keeps the FakeHandlers shape (unscoped,
      // no grades key).
      if (serve) return serveGetObjectiveContext(repo, clock, ctx.params.l, ctx.params.id);
      const obj = objectiveOr404(repo, ctx.params.id);
      const goal = obj.goal_id ? repo.getGoal(obj.goal_id) : null;
      const quest = obj.quest ? repo.getQuest(obj.quest) : null;
      const deps = (obj.depends_on ?? []).map((d) => repo.getObjective(d)).filter(Boolean);
      const body = {
        objective: clean(obj),
        goal: goal ? clean(goal) : null,
        quest: quest ? clean(quest) : null,
        evidence: repo.listObjectiveEvents(obj.id, 'evidence').map(clean),
        answers: repo.listObjectiveEvents(obj.id, 'answer').map(clean),
        attempts: repo.listAttempts(obj.id).map(clean),
        claims: repo.listClaims().filter((c) => c.objective_id === obj.id).map(clean),
        depends_on: deps.map(clean),
      };
      return [200, body, {}];
    },
    getWork(ctx) {
      const leader = ctx.params.l;
      // Serve mode is the work.py ranking projection (work.mjs);
      // fake mode keeps the FakeHandlers shape below.
      if (serve) return serveGetWork(repo, clock, leader, ctx.token);
      // quest_close rows ship in both modes (FakeHandlers parity).
      const questClose = questCloseRows(repo, leader, clock.todayIso());
      const override = repo.getSetting('work', leader);
      if (override) {
        const body = clean(override);
        body.quest_close ??= questClose;
        return [200, body, {}];
      }
      const objectives = repo.listObjectives(leader)
        .filter((o) => !['done', 'canceled'].includes(o.status));
      return [200, {
        leader,
        revision: repo.revision,
        objectives: objectives.map(clean),
        claims: repo.listClaims(leader).map(clean),
        attempts: repo.listAttempts().filter((a) => a.leader === leader).map(clean),
        quest_close: questClose,
      }, {}];
    },
    getAsks(ctx) {
      const leader = ctx.params.l;
      if (serve) return serveGetAsks(repo, clock, leader, ctx.token);
      const asks = [];
      for (const o of repo.listObjectives(leader)) {
        if (o.ask && !['done', 'canceled'].includes(o.status)) {
          asks.push({
            objective_id: o.id, ask: o.ask, asked_at: o.asked_at ?? null,
            check_by: o.check_by ?? null, objective: clean(o),
          });
        }
      }
      return [200, { leader, revision: repo.revision, asks }, {}];
    },
    getBoard(ctx) {
      const leader = ctx.params.l;
      if (serve) return serveGetBoard(repo, clock, leader, ctx.headers['if-none-match']);
      const etag = `"${repo.revision}"`;
      if (ctx.headers['if-none-match'] === etag) return [304, {}, { ETag: etag }];
      const override = repo.getSetting('board', leader);
      if (override) {
        const body = clean(override);
        body.revision ??= repo.revision;
        return [200, body, { ETag: etag }];
      }
      const goals = repo.listGoals(leader).map((g) => ({
        ...clean(g),
        quests: repo.listQuests(leader).filter((q) => q.goal_id === g.id).map(clean),
        objectives: repo.listObjectives(leader).filter((o) => o.goal_id === g.id).map(clean),
      }));
      return [200, {
        schema: 'quest-board-snapshot/1',
        generated_at: clock.nowIso(),
        leader,
        revision: repo.revision,
        goals,
      }, { ETag: etag }];
    },
    listClaims(ctx) {
      if (serve) return serveListClaims(repo, clock, ctx.token, ctx.query.key?.[0] ?? null);
      const leader = (ctx.token.scopes ?? []).includes('admin') ? null : (ctx.token.leader ?? null);
      const key = ctx.query.key?.[0] ?? null;
      return [200, { items: repo.listClaims(leader, key).map(clean), revision: repo.revision }, {}];
    },
    getRunResult(ctx) {
      const rec = repo.getResult(ctx.params.run);
      if (!rec) {
        throw new ApiError(404, 'result_missing', `no stored result for run ${ctx.params.run}`, 'run');
      }
      return [200, clean(rec), {}];
    },
    listEvents(ctx) {
      const raw = ctx.query.after?.[0] ?? '0';
      const after = Number(raw);
      if (!Number.isInteger(after)) {
        throw new ApiError(422, 'validation_failed', 'after must be an integer', 'after');
      }
      const isAdmin = (ctx.token.scopes ?? []).includes('admin');
      const leader = isAdmin ? null : (ctx.token.leader ?? null);
      let events = repo.listEvents(after);
      if (leader) events = events.filter((e) => e.leader === leader || e.leader == null);
      return [200, { items: events.map(clean), revision: repo.revision }, {}];
    },

    // ---- fake-mode objective writes (FakeHandlers ports) ----
    // Served in fake mode only; serve mode replaces these with the
    // lifecycle.mjs ports (see the assign below).
    createObjective(ctx) {
      const leader = ctx.params.l;
      const body = restoreIntLexemes(ctx.body ?? {}, ctx.floatPaths ?? null);
      const existing = repo.listObjectives(leader).map((o) => o.id);
      const oid = `${leader}/O${nextNumbered(existing, `${leader}/O`)}`;
      const record = {
        id: oid, leader, title: body.title ?? '',
        label: null, owner: `leader:${leader}`,
        session: ctx.token.session ?? null, raised_in: ctx.token.session ?? null,
        status: 'active', waiting_on: 'none', check_by: null,
        goal_id: null, quest: 'misc', no_goal_reason: null, parent: null,
        depends_on: [], keys: [], skip: false, action_class: null,
        done_tier: null, done_check: null, client: null, wake: false,
        handed_over: false, reported: false, ask: null, asked_at: null,
        proposal_ids: [], recommendations: null, dealer_issue: null,
        routine_id: null, routine_firing_id: null,
        form: body.form ?? null, version: 1, extra: {},
      };
      const merged = mergeObjectiveFields(record, body);
      // service stamps identity fields from the token, never the body
      merged.session = ctx.token.session ?? null;
      merged.raised_in = ctx.token.session ?? null;
      const saved = repo.upsertObjective(merged);
      appendEvent('objective.created', leader, oid, { form: body.form ?? null });
      return [201, clean(saved), {}];
    },
    updateObjective(ctx) {
      const obj = objectiveOr404(repo, ctx.params.id);
      if (obj.leader !== ctx.params.l) {
        throw new ApiError(404, 'not_found', `objective ${ctx.params.id} not found`, 'id');
      }
      const merged = mergeObjectiveFields(obj, restoreIntLexemes(ctx.body ?? {}, ctx.floatPaths ?? null));
      merged.session = obj.session ?? null;
      merged.raised_in = obj.raised_in ?? null;
      validateMergedCheck(merged);
      const saved = repo.upsertObjective(merged);
      appendEvent('objective.updated', ctx.params.l, saved.id);
      return [200, clean(saved), {}];
    },

    // ---- simple writes (no lifecycle rules) ----
    createGoal(ctx) {
      const leader = ctx.params.l;
      const body = restoreIntLexemes(ctx.body ?? {}, ctx.floatPaths ?? null);
      if (serve) {
        const [ownerQuote, source] = requireOwnerQuote(body);
        return repo.atomic(() => {
          const existing = repo.listGoals(leader).map((g) => g.id);
          const rec = {
            id: `${leader}/G${nextNumbered(existing, `${leader}/G`)}`,
            leader, title: body.title ?? '', why: body.why ?? null,
            priority: body.priority ?? null, review_date: body.review_date ?? null,
            state: body.state ?? 'active', banner: body.banner ?? null,
            color: body.color ?? null, version: 1, extra: {},
          };
          for (const [k, v] of Object.entries(body)) {
            if (!GOAL_FIELDS.has(k)) setExtra(rec.extra, k, v);
          }
          rec.extra.history = [{ action: 'create', owner_quote: ownerQuote, source, at: clock.nowIso() }];
          const saved = repo.upsertGoal(rec);
          appendEvent('goal.created', leader, saved.id, { owner_quote: ownerQuote, source });
          return [201, clean(saved), {}];
        });
      }
      const existing = repo.listGoals(leader).map((g) => g.id);
      const rec = {
        id: `${leader}/G${nextNumbered(existing, `${leader}/G`)}`,
        leader, title: body.title ?? '', why: body.why ?? null,
        priority: body.priority ?? null, review_date: body.review_date ?? null,
        state: body.state ?? 'active', banner: body.banner ?? null,
        color: body.color ?? null, version: 1, extra: {},
      };
      for (const [k, v] of Object.entries(body)) {
        if (!GOAL_FIELDS.has(k)) setExtra(rec.extra, k, v);
      }
      return [201, clean(repo.upsertGoal(rec)), {}];
    },
    changeGoal(ctx) {
      const leader = ctx.params.l;
      const body = restoreIntLexemes(ctx.body ?? {}, ctx.floatPaths ?? null);
      if (serve) {
        const [ownerQuote, source] = requireOwnerQuote(body);
        return repo.atomic(() => {
          const goal = repo.getGoal(ctx.params.id);
          if (!goal || goal.leader !== leader) {
            throw new ApiError(404, 'not_found', 'goal not found', 'id');
          }
          for (const bad of ['id', 'leader', 'version', 'revision']) {
            if (bad in body && body[bad] !== goal[bad]) {
              throw new ApiError(422, 'immutable_field', `${bad} cannot change`, bad);
            }
          }
          const rec = structuredClone(goal);
          const extra = { ...(rec.extra ?? {}) };
          for (const [k, v] of Object.entries(body)) {
            if (['owner_quote', 'source', 'id', 'leader', 'version', 'revision'].includes(k)) continue;
            if (GOAL_FIELDS.has(k)) rec[k] = structuredClone(v);
            else setExtra(extra, k, v);
          }
          if ('title' in body && body.title !== null && !readable(body.title)) {
            throw new ApiError(422, 'title_required', 'goal title must be readable', 'title');
          }
          const history = [...(extra.history ?? [])];
          history.push({
            action: 'change', owner_quote: ownerQuote, source,
            at: clock.nowIso(), fields: Object.keys(body).sort(),
          });
          extra.history = history;
          extra.owner_quote ??= ownerQuote;
          extra.source = source;
          rec.extra = extra;
          const saved = repo.upsertGoal(rec);
          appendEvent('goal.changed', leader, saved.id, { owner_quote: ownerQuote, source });
          return [200, clean(saved), {}];
        });
      }
      const goal = repo.getGoal(ctx.params.id);
      if (!goal || goal.leader !== leader) {
        throw new ApiError(404, 'not_found', 'goal not found', 'id');
      }
      return [200, clean(repo.upsertGoal(applyPatch(goal, ctx.body, GOAL_FIELDS))), {}];
    },
    createQuest(ctx) {
      const leader = ctx.params.l;
      const body = restoreIntLexemes(ctx.body ?? {}, ctx.floatPaths ?? null);
      if (serve && !readable(body.title)) {
        throw new ApiError(422, 'title_required', 'quest title is required', 'title');
      }
      const goal = body.goal_id ? repo.getGoal(body.goal_id) : null;
      if (!goal || goal.leader !== leader) {
        // The named goal must belong to the leader in the path; a
        // goal under another leader is refused exactly like a
        // missing one (serve wording), never adopted cross-leader.
        const message = (!serve && !goal)
          ? 'goal_id does not name an existing goal'
          : 'goal_id does not name a goal of this leader';
        throw new ApiError(422, 'invalid_quest', message, 'goal_id');
      }
      const existing = repo.listQuests(leader)
        .filter((q) => q.goal_id === goal.id).map((q) => q.id);
      const rec = {
        id: `${goal.id}/Q${nextNumbered(existing, `${goal.id}/Q`)}`,
        leader, goal_id: goal.id, title: body.title ?? '',
        summary: body.summary ?? null, state: 'active',
        done_when: body.done_when ?? null, by: body.by ?? null,
        done: null, version: 1, extra: {},
      };
      if (serve) {
        for (const [k, v] of Object.entries(body)) {
          if (!QUEST_FIELDS.has(k) && !['goal_id', 'title'].includes(k)) {
            setExtra(rec.extra, k, v);
          }
        }
        return repo.atomic(() => {
          const saved = repo.upsertQuest(rec);
          appendEvent('quest.created', leader, saved.id, { goal_id: goal.id });
          return [201, clean(saved), {}];
        });
      }
      return [201, clean(repo.upsertQuest(rec)), {}];
    },
    updateQuest(ctx) {
      const leader = ctx.params.l;
      const body = restoreIntLexemes(ctx.body ?? {}, ctx.floatPaths ?? null);
      if (serve) {
        const mutable = new Set(['title', 'summary', 'done_when', 'by']);
        for (const k of Object.keys(body)) {
          if (!mutable.has(k)) {
            throw new ApiError(422, 'immutable_field', `${k} cannot change via quest update`, k);
          }
        }
        return repo.atomic(() => {
          const quest = repo.getQuest(ctx.params.id);
          if (!quest || quest.leader !== leader) {
            throw new ApiError(404, 'not_found', 'quest not found', 'id');
          }
          if ('title' in body && body.title !== null && !readable(body.title)) {
            throw new ApiError(422, 'title_required', 'quest title must be readable', 'title');
          }
          const rec = structuredClone(quest);
          for (const [k, v] of Object.entries(body)) rec[k] = structuredClone(v);
          const saved = repo.upsertQuest(rec);
          appendEvent('quest.updated', leader, saved.id, { fields: Object.keys(body).sort() });
          return [200, clean(saved), {}];
        });
      }
      const quest = repo.getQuest(ctx.params.id);
      if (!quest || quest.leader !== leader) {
        throw new ApiError(404, 'not_found', 'quest not found', 'id');
      }
      return [200, clean(repo.upsertQuest(applyPatch(quest, ctx.body, QUEST_FIELDS))), {}];
    },
    setFocus(ctx) {
      const leader = ctx.params.l;
      const body = ctx.body ?? {};
      if (serve) {
        const [ownerQuote, source] = requireOwnerQuote(body);
        const focus = body.focus ?? [];
        if (!Array.isArray(focus)) {
          throw new ApiError(422, 'validation_failed', 'focus must be a list', 'focus');
        }
        if (focus.length > 3) {
          throw new ApiError(422, 'validation_failed', 'focus holds at most three quests', 'focus');
        }
        return repo.atomic(() => {
          const valid = [];
          const diagnostics = [];
          for (const qid of focus) {
            const quest = repo.getQuest(qid ?? '');
            if (!quest || quest.leader !== leader) {
              diagnostics.push({ quest: qid, code: 'invalid_quest', message: 'not a quest of this leader' });
            } else if (quest.state === 'done') {
              diagnostics.push({ quest: qid, code: 'closed_quest', message: 'focus quest is closed' });
            } else if (quest.state !== 'active') {
              diagnostics.push({ quest: qid, code: 'invalid_quest', message: 'focus quest is not active' });
            } else if (valid.includes(qid)) {
              diagnostics.push({ quest: qid, code: 'validation_failed', message: 'duplicate focus entry' });
            } else {
              valid.push(qid);
            }
          }
          const saved = repo.setFocus(leader, valid);
          const prev = repo.getSetting('focus_history', leader) ?? {};
          const history = [...(prev.history ?? [])];
          history.push({
            action: 'set_focus', owner_quote: ownerQuote, source,
            at: clock.nowIso(), focus: [...valid],
          });
          repo.putSetting('focus_history', leader, {
            leader, history, diagnostics, owner_quote: ownerQuote, source,
          });
          appendEvent('focus.set', leader, leader, {
            owner_quote: ownerQuote, source, focus: valid, diagnostics,
          });
          const out = clean(saved);
          out.diagnostics = diagnostics;
          out.history = history;
          return [200, out, {}];
        });
      }
      // Fake mode: cross-leader focus entries are never adopted.
      const focus = (body.focus ?? []).filter((qid) => {
        const q = repo.getQuest(qid ?? '');
        return q && q.leader === leader;
      });
      return [200, clean(repo.setFocus(ctx.params.l, focus)), {}];
    },
    putSignal(ctx) {
      const body = ctx.body ?? {};
      const rec = {
        kind: ctx.params.kind, key: ctx.params.key,
        leader: body.leader ?? ctx.token.leader ?? null,
        body: body.body ?? {},
        observed_at: body.observed_at ?? clock.nowIso(),
        version: 1, extra: {},
      };
      return [200, clean(repo.putSignal(rec)), {}];
    },
    putAutoStart(ctx) {
      const body = ctx.body ?? {};
      const rec = { leader: body.leader ?? null, enabled: Boolean(body.enabled), version: 1 };
      return [200, clean(repo.putSetting('auto_start', body.leader, rec)), {}];
    },
    createToken(ctx) {
      const body = ctx.body ?? {};
      const existing = repo.listTokens().map((t) => t.id);
      const secret = `qs_${randomBytes(16).toString('hex')}`;
      const rec = {
        id: `tok-${nextNumbered(existing, 'tok-')}`,
        leader: body.leader ?? null, label: body.label ?? '',
        scopes: body.scopes ?? [], session: body.session ?? null,
        run: body.run ?? null, revoked: false, _secret: secret,
        created_at: clock.nowIso(), version: 1,
      };
      const saved = repo.putToken(rec);
      return [201, { token: clean(saved), secret }, {}];
    },
    deleteToken(ctx) {
      const tok = repo.getToken(ctx.params.id);
      if (!tok) throw new ApiError(404, 'not_found', 'token not found', 'id');
      repo.putToken({ ...tok, revoked: true });
      return [200, { id: tok.id, revoked: true }, {}];
    },
    // ---- imports ----
    // Serve mode is the ServiceHandlers port (service.py): staging
    // normalizes and reports, activation exposes the whole batch in
    // one transaction, abort changes nothing readable. Fake mode
    // keeps the FakeHandlers surface (raw payload, plain state
    // transitions) for boundary parity.
    createImport(ctx) {
      const body = ctx.body ?? {};
      const existing = repo.listImports().map((i) => i.id);
      const iid = `imp-${nextNumbered(existing, 'imp-')}`;
      if (!serve) {
        const rec = {
          // FakeHandlers ports see json.loads values too: stage the
          // stored payload from the typed wire payload so big ints
          // and integral floats survive, as in serve mode.
          id: iid, leader: body.leader ?? null,
          state: 'draft', payload: wirePayload(ctx, body) ?? {}, counts: {}, version: 1, extra: {},
        };
        return [201, clean(repo.upsertImport(rec)), {}];
      }
      const leader = body.leader ?? null;
      // Stage from the typed wire payload, not the plain
      // JSON.parse body: Python's _stage_import sees json.loads
      // values, so big ints stay exact and integral floats stay
      // floats in the normalized payload (and the objective extra
      // activation writes), not only in original_bytes.
      const payload = wirePayload(ctx, body) ?? {};
      // original_bytes renders the same typed payload.
      const originalPayload = payload;
      return repo.atomic(() => {
        const { normalized, report, invalid, counts } = stageImport(
          repo, payload, leader, { actionClasses },
        );
        const rec = {
          id: iid, leader, state: 'draft', payload: normalized, counts, version: 1,
          extra: {
            original_bytes: pythonJsonDumpsSorted(originalPayload ?? {}),
            report, invalid_ids: invalid,
            leaders: Object.keys(normalized.leaders ?? {}).sort(),
            history: [{ event: 'created', at: clock.nowIso() }],
          },
        };
        const saved = repo.upsertImport(rec);
        appendEvent('import.created', leader, iid, {
          leaders: rec.extra.leaders, invalid_ids: invalid,
        });
        return [201, clean(saved), {}];
      });
    },
    updateImport(ctx) {
      if (!serve) {
        return [200, clean(repo.upsertImport(importPatch(repo, ctx))), {}];
      }
      const body = ctx.body ?? {};
      return repo.atomic(() => {
        const imp = repo.getImport(ctx.params.id);
        if (!imp) throw new ApiError(404, 'not_found', 'import not found', 'id');
        if (imp.state !== 'draft') {
          throw new ApiError(409, 'validation_failed', 'only a draft import can be updated', 'state');
        }
        if (body.state !== undefined && body.state !== null && body.state !== 'draft') {
          throw new ApiError(422, 'validation_failed', 'use activate/abort to change import state', 'state');
        }
        const rec = structuredClone(imp);
        const extra = { ...(rec.extra ?? {}) };
        if ('payload' in body) {
          // Stage from the typed wire payload, as on create, so
          // big ints and integral floats survive in the staged
          // payload itself, not only in original_bytes.
          const { normalized, report, invalid, counts } = stageImport(
            repo, wirePayload(ctx, body) || {}, rec.leader, { actionClasses },
          );
          rec.payload = normalized;
          rec.counts = counts;
          // As on create: render the typed wire payload so float
          // literals (1.0, -0.0, 1e2) keep their Python types.
          extra.original_bytes = pythonJsonDumpsSorted(wirePayload(ctx, body));
          extra.report = report;
          extra.invalid_ids = invalid;
          extra.leaders = Object.keys(normalized.leaders ?? {}).sort();
        }
        const history = [...(extra.history ?? [])];
        history.push({ event: 'updated', at: clock.nowIso() });
        extra.history = history;
        rec.extra = extra;
        const saved = repo.upsertImport(rec);
        appendEvent('import.updated', rec.leader, rec.id);
        return [200, clean(saved), {}];
      });
    },
    getImport(ctx) {
      const imp = repo.getImport(ctx.params.id);
      if (!imp) throw new ApiError(404, 'not_found', 'import not found', 'id');
      return [200, clean(imp), {}];
    },
    activateImport(ctx) {
      if (!serve) return importTransition(repo, ctx, 'active');
      return repo.atomic(() => {
        const imp = repo.getImport(ctx.params.id);
        if (!imp) throw new ApiError(404, 'not_found', 'import not found', 'id');
        if (imp.state === 'active') return [200, clean(imp), {}];
        if (imp.state === 'aborted') {
          throw new ApiError(409, 'validation_failed', 'an aborted import cannot activate', 'state');
        }
        const invalid = (imp.extra ?? {}).invalid_ids ?? [];
        if (invalid.length) {
          throw new ApiError(422, 'validation_failed',
            `invalid rows block activation: ${invalid.join(', ')}`, 'invalid_ids');
        }
        const getOr = (row, k, fallback) => (Object.prototype.hasOwnProperty.call(row, k) ? row[k] : fallback);
        const leaders = imp.payload?.leaders ?? {};
        for (const [leader, sections] of Object.entries(leaders)) {
          for (const row of sections.goals ?? []) {
            const rec = {
              id: row.id, leader, title: getOr(row, 'title', ''),
              why: row.why ?? null, priority: row.priority ?? null,
              review_date: row.review_date ?? null,
              state: getOr(row, 'state', 'active'), banner: row.banner ?? null,
              color: row.color ?? null, version: 1, extra: {},
            };
            for (const [k, v] of Object.entries(row)) {
              if (!GOAL_FIELDS.has(k)) setOwn(rec.extra, k, structuredClone(v));
            }
            repo.upsertGoal(rec);
          }
          for (const row of sections.quests ?? []) {
            const rec = {
              id: row.id, leader, goal_id: row.goal_id ?? null,
              title: getOr(row, 'title', ''), summary: row.summary ?? null,
              state: getOr(row, 'state', 'active'), done_when: row.done_when ?? null,
              by: row.by ?? null, done: row.done ?? null, version: 1, extra: {},
            };
            for (const [k, v] of Object.entries(row)) {
              if (!QUEST_FIELDS.has(k)) setOwn(rec.extra, k, structuredClone(v));
            }
            repo.upsertQuest(rec);
          }
          for (const row of sections.objectives ?? []) {
            repo.upsertObjective(importObjective(leader, row));
          }
          const focus = sections.focus;
          if (Array.isArray(focus)) {
            const valid = [];
            const diagnostics = [];
            for (const qid of focus) {
              const q = repo.getQuest(qid ?? '');
              if (!q || q.leader !== leader) {
                diagnostics.push({ quest: qid, code: 'invalid_quest', message: 'not a quest of this leader' });
              } else if (q.state === 'done') {
                diagnostics.push({ quest: qid, code: 'closed_quest', message: 'focus quest is closed' });
              } else if (q.state !== 'active') {
                diagnostics.push({ quest: qid, code: 'invalid_quest', message: 'focus quest is not active' });
              } else if (valid.includes(qid)) {
                diagnostics.push({ quest: qid, code: 'validation_failed', message: 'duplicate focus entry' });
              } else {
                valid.push(qid);
              }
            }
            if (focus.length > 3) {
              diagnostics.push({ quest: null, code: 'validation_failed', message: 'focus holds at most three quests' });
            }
            repo.setFocus(leader, valid.slice(0, 3));
            const prev = repo.getSetting('focus_history', leader) ?? {};
            repo.putSetting('focus_history', leader, {
              leader,
              history: [...(prev.history ?? [])],
              diagnostics,
            });
          }
        }
        const rec = structuredClone(imp);
        rec.state = 'active';
        const extra = { ...(rec.extra ?? {}) };
        const history = [...(extra.history ?? [])];
        history.push({ event: 'activated', at: clock.nowIso(), counts: imp.counts ?? {} });
        extra.history = history;
        rec.extra = extra;
        const saved = repo.upsertImport(rec);
        appendEvent('import.activated', imp.leader, imp.id, { counts: imp.counts ?? {} });
        return [200, clean(saved), {}];
      });
    },
    abortImport(ctx) {
      if (!serve) return importTransition(repo, ctx, 'aborted');
      return repo.atomic(() => {
        const imp = repo.getImport(ctx.params.id);
        if (!imp) throw new ApiError(404, 'not_found', 'import not found', 'id');
        if (imp.state === 'active') {
          throw new ApiError(409, 'validation_failed', 'an active import cannot be aborted', 'state');
        }
        if (imp.state === 'aborted') return [200, clean(imp), {}];
        const rec = structuredClone(imp);
        rec.state = 'aborted';
        const extra = { ...(rec.extra ?? {}) };
        const history = [...(extra.history ?? [])];
        history.push({ event: 'aborted', at: clock.nowIso() });
        extra.history = history;
        rec.extra = extra;
        const saved = repo.upsertImport(rec);
        appendEvent('import.aborted', imp.leader, imp.id);
        return [200, clean(saved), {}];
      });
    },
  };

  function importPatch(repo_, ctx) {
    const imp = repo_.getImport(ctx.params.id);
    if (!imp) throw new ApiError(404, 'not_found', 'import not found', 'id');
    const rec = structuredClone(imp);
    for (const k of ['payload', 'counts', 'state']) {
      if (ctx.body && k in ctx.body) {
        // Typed wire payload for `payload`, as on create (see above).
        rec[k] = k === 'payload' ? structuredClone(wirePayload(ctx, ctx.body))
          : structuredClone(ctx.body[k]);
      }
    }
    return rec;
  }
  function importTransition(repo_, ctx, state) {
    const imp = repo_.getImport(ctx.params.id);
    if (!imp) throw new ApiError(404, 'not_found', 'import not found', 'id');
    return [200, clean(repo_.upsertImport({ ...imp, state })), {}];
  }

  for (const opid of FAKE_STUB_OPERATIONS) handlers[opid] = notImplementedHandler(opid);
  // Scheduled routines (NOT-1658) use one handler in both modes, as
  // in Python; pick only the six operations (tickAllLeaders stays
  // internal to routines.mjs and the serve ticker hook).
  const routineHandlers = createRoutineHandlers(repo, clock);
  for (const opid of ROUTINE_OPERATIONS) handlers[opid] = routineHandlers[opid];
  if (serve) {
    // NOT-1653: serve lifecycle handlers replace the fake create/
    // update ports and the eight fake-stubbed lifecycle operations.
    Object.assign(handlers, createServeLifecycleHandlers(repo, clock));
    // Admission + attempt transitions are serve-implemented (NOT-1656).
    Object.assign(handlers, createAttemptHandlers(repo, clock));
  }
  return handlers;
}

export function registerHandlers(registry, repo, clock, options = {}) {
  registry.registerAll(createHandlers(repo, clock, options));
  registry.assertComplete();
  return registry;
}

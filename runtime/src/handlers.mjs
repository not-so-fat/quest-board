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
// split. Settlement (submitResult/runEnd/record/closeQuest,
// gradeInterruptedAttempt — NOT-1678 pre-resume grading of an
// interrupted attempt — plus getRunResult) is ported in settle.mjs
// (NOT-1657) and shared by both modes, exactly as Python's
// FakeHandlers delegates to the settle handlers; its quest_close
// rows and merged-tier update check are consumed here (fake
// getWork/update) and in work.mjs / lifecycle.mjs (serve
// overrides). Scheduled routines (routines.mjs, NOT-1658) are also
// implemented in both modes with one handler. Serve imports use
// staged activation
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
import {
  createSettleHandlers, questCloseRows, validateMergedCheck,
} from './settle.mjs';
import { notImplementedHandler } from './registry.mjs';
import { mergeObjectiveFields } from './repository.mjs';
import { SERVE_LIFECYCLE_OPERATIONS, commitObjectiveWrite, createServeLifecycleHandlers, readable, restoreIntLexemes } from './lifecycle.mjs';
import {
  actionClassesFromDoc, importObjective, pythonJsonDumpsSorted, setOwn, stageImport,
} from './import-staging.mjs';
import { parsePythonJson } from './python-json.mjs';
import {
  invalidRowDiagnostic, partitionStoredRows, renderedEntryErrors, storedRowErrors,
} from './stored-validation.mjs';
import { hasExplicitSession, isValidSessionLabel, sessionLabelOf } from './session-label.mjs';
import { parseIfMatchHeader, questLeadOf, withQuestHistoryEntry } from './quest-lead.mjs';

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
  cleanRecord, costOfAttempts, serveGetAsks, serveGetBoard, serveGetObjectiveContext, serveGetWork, serveListClaims,
  sumObjectiveCosts,
} from './work.mjs';

export { insertRoutineObjective, baseObjective } from './lifecycle.mjs';

// Admission + attempt transitions implemented in serve mode
// (NOT-1656, attempt.mjs); fake mode stubs them.
export const ATTEMPT_OPERATIONS = Object.freeze([
  'acceptAttempt', 'claimObjective', 'completeAttempt', 'createAttempt',
  'failAttempt', 'reconcileAttempt', 'uncertainAttempt',
]);

// All serve operations are implemented. Keep the exported list for callers.
export const STUB_OPERATIONS = Object.freeze([]);

// Scheduled routines are implemented in both modes (NOT-1658:
// routines.mjs, shared like Python's FakeHandlers.routine_handlers).
export { ROUTINE_OPERATIONS };

// In fake mode createObjective/updateObjective are implemented
// (FakeHandlers ports) and the other eight lifecycle operations stay
// stubs.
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

// questCloseRows is the settle.py port in settle.mjs (NOT-1657),
// re-exported here for existing callers; serve getWork reads the
// snapshot variant in work.mjs over the same rules.
export { questCloseRows };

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
const QUEST_FIELDS = new Set(['id', 'leader', 'goal_id', 'title', 'summary', 'state', 'done_when', 'by', 'done', 'lead', 'why', 'owner_yes', 'stances', 'pause_reason', 'drop_reason', 'outcome', 'version', 'revision', 'extra']);

// NOT-1689: `lead` is a plain runtime:id routing hint on the Quest
// (or null for explicitly empty). Any chat of the leader may set it;
// malformed values are refused before any write.
function validateLead(body) {
  if (!body || !('lead' in body)) return;
  if (body.lead !== null && !isValidSessionLabel(body.lead)) {
    throw new ApiError(422, 'validation_failed',
      'lead must be an opaque runtime:id label or null', 'lead');
  }
}

// NOT-1932 quest clarification fields. `why` is the quest's reason
// (the finish line is `done_when`, the date is `by`); `owner_yes` is
// the owner's recorded yes to that clarification — an answer with
// its source, server-stamped at write time, mirroring the goal
// owner-quote pattern. It is a record, never a gate: no write is
// refused for its absence, and recording it changes no state.
function validateQuestWhy(value) {
  if (value === null) return null;
  if (!readable(value)) {
    throw new ApiError(422, 'validation_failed', 'why must be readable text', 'why');
  }
  return value;
}

function normalizeOwnerYes(value, body, clock) {
  if (value === null) return null;
  let answer = null;
  let source = null;
  if (typeof value === 'string') {
    answer = value;
    source = body?.source ?? null;
  } else if (value && typeof value === 'object' && !Array.isArray(value)) {
    answer = value.answer ?? value.owner_quote ?? null;
    source = value.source ?? body?.source ?? null;
  }
  if (!readable(answer) || /[\r\n]/.test(answer)) {
    throw new ApiError(422, 'validation_failed',
      'owner_yes needs the owner answer on one line', 'owner_yes');
  }
  if (!readable(source)) {
    throw new ApiError(422, 'owner_quote_required', 'source is required', 'source');
  }
  return { answer, source, at: clock.nowIso() };
}

// One entry per open stance bearing on the quest: a link into the
// knowledge store and a one-line position. The stance text itself
// stays in the knowledge store, so an entry carrying anything else
// (its text, say) cannot be stored faithfully and is refused.
function validateStances(value) {
  if (value == null) return [];
  const fail = (message) => {
    throw new ApiError(422, 'validation_failed', message, 'stances');
  };
  if (!Array.isArray(value)) fail('stances must be a list of link and position lines');
  const seen = new Set();
  return value.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      fail('each stance needs a link and a one-line position');
    }
    for (const k of Object.keys(entry)) {
      if (k !== 'link' && k !== 'position') {
        fail('a stance stores only its link and one-line position; stance text stays in the knowledge store');
      }
    }
    const link = typeof entry.link === 'string' ? entry.link.trim() : '';
    if (!readable(link) || /\s/.test(link)) fail('each stance needs a readable link');
    if (!readable(entry.position) || /[\r\n]/.test(entry.position)) {
      fail('each stance needs a one-line position');
    }
    if (seen.has(link)) fail(`duplicate stance link ${link}`);
    seen.add(link);
    return { link, position: entry.position };
  });
}

function leadHistoryEntry(clock, from, to, by) {
  return {
    action: 'lead_change', from, to, lead: to, by: by ?? null, at: clock.nowIso(),
  };
}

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

// validateMergedCheck is the settle.py merged-tier check in
// settle.mjs (NOT-1657), imported above and used by the fake-mode
// updateObjective port below; serve updateObjective enforces the
// lifecycle merged-objective validation (service.py).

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
    // NOT-1709: a stored row that fails its entity schema is left
    // out of the list and named in `diagnostics` (present only when
    // such rows exist, so valid lists keep their frozen shape);
    // one bad row never breaks the list.
    listGoals(ctx) {
      const leader = ctx.params.l;
      const { valid, diagnostics } = partitionStoredRows('goal', repo.listGoals(leader));
      const body = { leader, items: valid.map(clean), revision: repo.revision };
      if (diagnostics.length) body.diagnostics = diagnostics;
      return [200, body, {}];
    },
    listQuests(ctx) {
      const leader = ctx.params.l;
      const { valid, diagnostics } = partitionStoredRows('quest', repo.listQuests(leader));
      const body = { leader, items: valid.map(clean), revision: repo.revision };
      if (diagnostics.length) body.diagnostics = diagnostics;
      return [200, body, {}];
    },
    listObjectives(ctx) {
      const leader = ctx.params.l;
      let items = repo.projectionRows
        ? repo.projectionRows('objectives').filter((o) => o.leader === leader)
        : repo.listObjectives(leader);
      const status = ctx.query.status?.[0];
      const quest = ctx.query.quest?.[0];
      if (status) items = items.filter((o) => o.status === status);
      if (quest) items = items.filter((o) => o.quest === quest);
      const { valid, diagnostics } = partitionStoredRows('objective', items);
      const body = {
        leader, items: valid.map(cleanRecord), revision: repo.revision,
      };
      if (diagnostics.length) body.diagnostics = diagnostics;
      return [200, body, {}];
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
      if (serve) return serveGetWork(repo, clock, leader, ctx.token, ctx.query?.session?.[0]);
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
      const objParts = partitionStoredRows('objective', objectives);
      const claimParts = partitionStoredRows('claim', repo.listClaims(leader));
      const attemptParts = partitionStoredRows(
        'attempt', repo.listAttempts().filter((a) => a.leader === leader));
      const diagnostics = [
        ...objParts.diagnostics, ...claimParts.diagnostics, ...attemptParts.diagnostics,
      ];
      const body = {
        leader,
        revision: repo.revision,
        objectives: objParts.valid.map(clean),
        claims: claimParts.valid.map(clean),
        attempts: attemptParts.valid.map(clean),
        quest_close: questClose,
      };
      if (diagnostics.length) body.diagnostics = diagnostics;
      return [200, body, {}];
    },
    getAsks(ctx) {
      const leader = ctx.params.l;
      if (serve) return serveGetAsks(repo, clock, leader, ctx.token, ctx.query?.session?.[0]);
      const asks = [];
      const { valid, diagnostics } = partitionStoredRows('objective', repo.listObjectives(leader));
      for (const o of valid) {
        if (o.ask && !['done', 'canceled'].includes(o.status)) {
          asks.push({
            objective_id: o.id, ask: o.ask, asked_at: o.asked_at ?? null,
            check_by: o.check_by ?? null, objective: clean(o),
          });
        }
      }
      const asksBody = { leader, revision: repo.revision, asks };
      if (diagnostics.length) asksBody.diagnostics = diagnostics;
      return [200, asksBody, {}];
    },
    getBoard(ctx) {
      const leader = ctx.params.l;
      if (serve) return serveGetBoard(repo, clock, leader, ctx.headers['if-none-match'], ctx);
      const etag = `"${repo.revision}"`;
      const override = repo.getSetting('board', leader);
      // A scripted board override is test state the revision does
      // not cover (a replaced override can keep the same revision),
      // so it is always sent in full, never answered 304.
      if (!override && ctx.headers['if-none-match'] === etag) return [304, {}, { ETag: etag }];
      if (override) {
        const body = clean(override);
        body.revision ??= repo.revision;
        return [200, body, { ETag: etag }];
      }
      const objParts = partitionStoredRows('objective', repo.listObjectives(leader));
      // NOT-1709: goal headers are judged against the stored Goal
      // schema and quest entries against the BoardQuest schema the
      // board response nests them under (id pattern included, as
      // the final response validates it); failures are omitted
      // and named in diagnostics, never breaking the board list.
      const diagnostics = [...objParts.diagnostics];
      // NOT-1887: fake mode shares the settle runEnd handler, so it
      // stores cost on attempts too; project the same per-objective
      // and per-quest cost aggregates serve mode computes: within an
      // objective a run counts once, and the quest total sums its
      // objectives' aggregates (one rule, as journalModel renders).
      const attemptsByObjective = new Map();
      for (const att of repo.listAttempts()) {
        if (!att?.objective_id) continue;
        const list = attemptsByObjective.get(att.objective_id) ?? [];
        list.push(att);
        attemptsByObjective.set(att.objective_id, list);
      }
      const costByObjective = new Map(
        objParts.valid.map((o) => [o.id, costOfAttempts(attemptsByObjective.get(o.id) ?? [])]),
      );
      const questCostOf = (questId) => sumObjectiveCosts(
        objParts.valid.filter((o) => o.quest === questId).map((o) => costByObjective.get(o.id)),
      );
      const goals = [];
      for (const g of repo.listGoals(leader)) {
        const entry = clean(g);
        const storedGoalErrors = storedRowErrors('goal', g);
        const goalErrors = storedGoalErrors.length
          ? storedGoalErrors : renderedEntryErrors('BoardGoal', entry);
        if (goalErrors.length) {
          diagnostics.push(invalidRowDiagnostic('goal', g, goalErrors));
          continue;
        }
        const quests = [];
        for (const q of repo.listQuests(leader).filter((qq) => qq.goal_id === g.id)) {
          const qe = clean(q);
          qe.cost = questCostOf(q.id);
          const storedQuestErrors = storedRowErrors('quest', q);
          const questErrors = storedQuestErrors.length
            ? storedQuestErrors : renderedEntryErrors('BoardQuest', qe);
          if (questErrors.length) {
            diagnostics.push(invalidRowDiagnostic('quest', q, questErrors));
            continue;
          }
          quests.push(qe);
        }
        goals.push({
          ...entry,
          quests,
          objectives: objParts.valid.filter((o) => o.goal_id === g.id).map((o) => {
            const entry = clean(o);
            entry.cost = costByObjective.get(o.id)
              ?? { usd: null, known_runs: 0, unknown_runs: 0 };
            return entry;
          }),
        });
      }
      const boardBody = {
        schema: 'quest-board-snapshot/1',
        generated_at: clock.nowIso(),
        leader,
        revision: repo.revision,
        goals,
      };
      if (diagnostics.length) boardBody.diagnostics = diagnostics;
      return [200, boardBody, { ETag: etag }];
    },
    listClaims(ctx) {
      if (serve) return serveListClaims(repo, clock, ctx.token, ctx.query.key?.[0] ?? null);
      const leader = (ctx.token.scopes ?? []).includes('admin') ? null : (ctx.token.leader ?? null);
      const key = ctx.query.key?.[0] ?? null;
      const { valid, diagnostics } = partitionStoredRows('claim', repo.listClaims(leader, key));
      const body = { items: valid.map(clean), revision: repo.revision };
      if (diagnostics.length) body.diagnostics = diagnostics;
      return [200, body, {}];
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
      // NOT-1928: form=request is retired in fake mode exactly as in
      // serve mode (the HTTP boundary normally refuses first).
      if (body.form === 'request') {
        throw new ApiError(422, 'unsupported_form',
          'form=request is unsupported and retired: nothing was stored; deliver cross-leader messages through the host wake/inbox instead', 'form');
      }
      // HF-1: the resolved label stamps session and raised_in once on
      // create — explicit body label wins, else the legacy token
      // session, else unlabeled.
      const label = sessionLabelOf(body, ctx.token ?? {});
      const existing = repo.listObjectives(leader).map((o) => o.id);
      const oid = `${leader}/O${nextNumbered(existing, `${leader}/O`)}`;
      const record = {
        id: oid, leader, title: body.title ?? '',
        label: null, owner: `leader:${leader}`,
        session: label, raised_in: label,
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
      // service stamps identity fields from the resolved label, never the body
      merged.session = label;
      merged.raised_in = label;
      const saved = commitObjectiveWrite(repo, merged);
      appendEvent('objective.created', leader, oid, { form: body.form ?? null });
      return [201, clean(saved), {}];
    },
    updateObjective(ctx) {
      const obj = objectiveOr404(repo, ctx.params.id);
      if (obj.leader !== ctx.params.l) {
        throw new ApiError(404, 'not_found', `objective ${ctx.params.id} not found`, 'id');
      }
      // A presented If-Match is a conditional write, re-checked here
      // against the row read inside the dispatch transaction (the
      // HTTP pre-check races a concurrent commit), matching the
      // serve-mode lifecycle update: a stale replacement patch must
      // never overwrite the winning writer's fields.
      const ifMatchHeader = ctx.headers?.['if-match'];
      if (ifMatchHeader != null && String(ifMatchHeader).trim() !== ''
        && parseIfMatchHeader(ifMatchHeader) !== obj.version) {
        throw new ApiError(409, 'version_conflict', 'Objective version changed', 'If-Match');
      }
      const body = restoreIntLexemes(ctx.body ?? {}, ctx.floatPaths ?? null);
      const merged = mergeObjectiveFields(obj, body);
      // HF-1: explicit label restamps the chat, absent preserves it;
      // raised_in never moves after create.
      merged.session = hasExplicitSession(body)
        ? sessionLabelOf(body, ctx.token ?? {})
        : obj.session ?? null;
      merged.raised_in = obj.raised_in ?? null;
      // NOT-1927: the merged-tier named-link problem warns (named
      // `merged_check_unresolvable`) instead of refusing; the commit
      // below attaches the same warning from the shared validation.
      const mergedWarning = validateMergedCheck(merged);
      const saved = commitObjectiveWrite(repo, merged, obj, { touchedFields: Object.keys(body) });
      const out = clean(saved);
      if (mergedWarning && !(out.warnings ?? []).some(
        (w) => String(w).startsWith(`${mergedWarning.code}:`))) {
        out.warnings = [...(out.warnings ?? []), `${mergedWarning.code}: ${mergedWarning.message}`];
      }
      appendEvent('objective.updated', ctx.params.l, saved.id);
      return [200, out, {}];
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
      // NOT-1932: clarification fields are stamped only when supplied,
      // so a quest created without them keeps its exact pre-existing
      // shape; readers treat absent as null/[] (no migration).
      if ('why' in body) rec.why = validateQuestWhy(body.why);
      if ('owner_yes' in body) rec.owner_yes = normalizeOwnerYes(body.owner_yes, body, clock);
      if ('stances' in body) rec.stances = validateStances(body.stances);
      // NOT-1689: an explicitly supplied `lead` (label or null) is
      // stamped as the plain routing hint; omitted stays absent so
      // legacy Quest rows keep their exact pre-lead shape.
      validateLead(body);
      if ('lead' in body) {
        rec.lead = body.lead ?? null;
        if (rec.lead !== null) {
          rec.extra.history = [leadHistoryEntry(
            clock, null, rec.lead, sessionLabelOf(body, ctx.token ?? {}),
          )];
        }
      }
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
        // NOT-1932: `state` may change here only as a pause, a resume
        // or an owner-word reopen; closing (done/dropped) stays with
        // its own endpoint and its evidence rules. `owner_quote` /
        // `source` ride along as the reopening owner's words and are
        // never stored as quest fields.
        const mutable = new Set([
          'title', 'summary', 'done_when', 'by', 'lead', 'why',
          'owner_yes', 'stances', 'pause_reason', 'state',
          'owner_quote', 'source',
        ]);
        for (const k of Object.keys(body)) {
          // `session` is the caller's plain chat label (HF-1), never a
          // stored quest field; it only names who is setting `lead`.
          if (k !== 'session' && !mutable.has(k)) {
            throw new ApiError(422, 'immutable_field', `${k} cannot change via quest update`, k);
          }
        }
        validateLead(body);
        return repo.atomic(() => {
          const quest = repo.getQuest(ctx.params.id);
          if (!quest || quest.leader !== leader) {
            throw new ApiError(404, 'not_found', 'quest not found', 'id');
          }
          if ('title' in body && body.title !== null && !readable(body.title)) {
            throw new ApiError(422, 'title_required', 'quest title must be readable', 'title');
          }
          // NOT-1932 clarification fields, validated/normalized
          // before anything is written.
          const hasWhy = 'why' in body;
          const whyValue = hasWhy ? validateQuestWhy(body.why) : null;
          const hasOwnerYes = 'owner_yes' in body;
          const ownerYesValue = hasOwnerYes
            ? normalizeOwnerYes(body.owner_yes, body, clock) : null;
          const hasStances = 'stances' in body;
          const stancesValue = hasStances ? validateStances(body.stances) : null;
          // NOT-1932 lifecycle transitions through update.
          const currentState = quest.state ?? 'active';
          const closed = currentState === 'done' || currentState === 'dropped';
          let transition = null;
          let pauseReason = null;
          let reopenWords = null;
          if ('state' in body) {
            const desired = body.state;
            if (!['active', 'paused', 'done', 'dropped'].includes(desired)) {
              throw new ApiError(422, 'validation_failed',
                `unknown quest state ${desired}`, 'state');
            }
            if (desired === 'done' || desired === 'dropped') {
              throw new ApiError(422, 'immutable_field',
                'state cannot change via quest update', 'state');
            }
            if (desired === 'paused') {
              if (closed) {
                throw new ApiError(422, 'validation_failed',
                  'a closed quest cannot be paused', 'state');
              }
              pauseReason = 'pause_reason' in body ? body.pause_reason
                : (currentState === 'paused' ? (quest.pause_reason ?? null) : null);
              if (!readable(pauseReason)) {
                throw new ApiError(422, 'validation_failed',
                  'a paused quest needs a reason', 'pause_reason');
              }
              if (currentState !== 'paused') transition = 'pause';
            } else if (currentState === 'paused') {
              transition = 'resume';
            } else if (closed) {
              const [ownerQuote, source] = requireOwnerQuote(body);
              reopenWords = { owner_quote: ownerQuote, source };
              transition = 'reopen';
            }
          } else if ('pause_reason' in body) {
            if (currentState !== 'paused') {
              throw new ApiError(422, 'validation_failed',
                'pause_reason is recorded by pausing the quest (state paused)', 'pause_reason');
            }
            pauseReason = body.pause_reason;
            if (!readable(pauseReason)) {
              throw new ApiError(422, 'validation_failed',
                'a paused quest needs a reason', 'pause_reason');
            }
          }
          // NOT-1689: a lead-bearing update is the single conditional
          // write per full Quest ID. The HTTP layer leaves the
          // If-Match pre-check to this handler for such writes; a
          // stale (or missing) expected version is a 409
          // version_conflict and the last successful write wins.
          const hasLead = 'lead' in body;
          const fromLead = questLeadOf(quest).lead;
          const toLead = hasLead ? (body.lead ?? null) : fromLead;
          let expected = null;
          if (hasLead) {
            expected = parseIfMatchHeader(ctx.headers?.['if-match']);
            if (expected == null || expected !== Number(quest.version ?? 1)) {
              throw new ApiError(409, 'version_conflict',
                `expected If-Match ${quest.version}`, 'If-Match');
            }
          }
          let rec = structuredClone(quest);
          for (const [k, v] of Object.entries(body)) {
            if (k !== 'session' && k !== 'owner_quote' && k !== 'source') {
              rec[k] = structuredClone(v);
            }
          }
          if (hasWhy) rec.why = whyValue;
          if (hasOwnerYes) {
            rec.owner_yes = ownerYesValue;
            if (ownerYesValue) {
              rec = withQuestHistoryEntry(rec, {
                action: 'owner_yes', owner_quote: ownerYesValue.answer,
                source: ownerYesValue.source, at: ownerYesValue.at,
              });
            }
          }
          if (hasStances) rec.stances = stancesValue;
          if (transition === 'pause' || (rec.state === 'paused' && pauseReason)) {
            rec.pause_reason = pauseReason;
          }
          if (transition === 'resume') rec.pause_reason = null;
          if (transition === 'reopen') {
            rec.pause_reason = null;
            rec.outcome = null;
            rec.drop_reason = null;
            rec.done = null;
            rec = withQuestHistoryEntry(rec, {
              action: 'reopen', owner_quote: reopenWords.owner_quote,
              source: reopenWords.source, at: clock.nowIso(),
            });
          }
          const leadChanged = hasLead && toLead !== fromLead;
          if (leadChanged) {
            rec = withQuestHistoryEntry(rec, leadHistoryEntry(
              clock, fromLead, toLead, sessionLabelOf(body, ctx.token ?? {}),
            ));
          }
          const saved = hasLead
            ? repo.conditionalUpsertQuest(rec, expected)
            : repo.upsertQuest(rec);
          if (!saved) {
            throw new ApiError(409, 'version_conflict',
              `expected If-Match ${quest.version}`, 'If-Match');
          }
          const eventBody = { fields: Object.keys(body).sort() };
          if (hasLead) { eventBody.lead_from = fromLead; eventBody.lead_to = toLead; }
          appendEvent('quest.updated', leader, saved.id, eventBody);
          if (transition === 'pause') {
            appendEvent('quest.paused', leader, saved.id, { reason: pauseReason });
          } else if (transition === 'resume') {
            appendEvent('quest.resumed', leader, saved.id, {});
          } else if (transition === 'reopen') {
            appendEvent('quest.reopened', leader, saved.id, { ...reopenWords });
          }
          if (leadChanged) {
            appendEvent('quest.lead_changed', leader, saved.id,
              { from_lead: fromLead, lead_to: toLead, lead: toLead });
          }
          return [200, clean(saved), {}];
        });
      }
      const quest = repo.getQuest(ctx.params.id);
      if (!quest || quest.leader !== leader) {
        throw new ApiError(404, 'not_found', 'quest not found', 'id');
      }
      validateLead(body);
      // NOT-1932 (fake mode): the clarification fields normalize the
      // same way as serve; pause needs its reason and resume clears
      // it. The owner-word reopen gate is a serve rule.
      const fakeBody = { ...body };
      if ('why' in fakeBody) fakeBody.why = validateQuestWhy(fakeBody.why);
      if ('owner_yes' in fakeBody) {
        fakeBody.owner_yes = normalizeOwnerYes(fakeBody.owner_yes, fakeBody, clock);
      }
      if ('stances' in fakeBody) fakeBody.stances = validateStances(fakeBody.stances);
      delete fakeBody.owner_quote; // reopening words, not quest fields
      delete fakeBody.source;
      if (fakeBody.state === 'paused') {
        const reason = fakeBody.pause_reason ?? quest.pause_reason ?? null;
        if (!readable(reason)) {
          throw new ApiError(422, 'validation_failed',
            'a paused quest needs a reason', 'pause_reason');
        }
        fakeBody.pause_reason = reason;
      }
      if (fakeBody.state === 'active' && (quest.state ?? 'active') === 'paused') {
        fakeBody.pause_reason = null;
      }
      if ('lead' in body) {
        const expected = parseIfMatchHeader(ctx.headers?.['if-match']);
        if (expected == null || expected !== Number(quest.version ?? 1)) {
          throw new ApiError(409, 'version_conflict',
            `expected If-Match ${quest.version}`, 'If-Match');
        }
        const fromLead = questLeadOf(quest).lead;
        const toLead = body.lead ?? null;
        const patchBody = { ...fakeBody };
        delete patchBody.session; // caller label, not a stored field
        delete patchBody.owner_quote; // reopening words, not a quest field
        delete patchBody.source;
        let rec = applyPatch(quest, patchBody, QUEST_FIELDS);
        if (toLead !== fromLead) {
          rec = withQuestHistoryEntry(rec, leadHistoryEntry(
            clock, fromLead, toLead, sessionLabelOf(body, ctx.token ?? {}),
          ));
        }
        const saved = repo.conditionalUpsertQuest(rec, expected);
        if (!saved) {
          throw new ApiError(409, 'version_conflict',
            `expected If-Match ${quest.version}`, 'If-Match');
        }
        return [200, clean(saved), {}];
      }
      return [200, clean(repo.upsertQuest(applyPatch(quest, fakeBody, QUEST_FIELDS))), {}];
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
            } else if (quest.state === 'done' || quest.state === 'dropped') {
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
      // NOT-1709: an unknown signal kind is refused 422 before
      // anything is stored (the Signal schema enum, as the Python
      // serve handler checks it). Direct callers without a document
      // fall back to the same frozen kind list.
      const kinds = doc?.components?.schemas?.Signal?.properties?.kind?.enum
        ?? ['run', 'dealer-issue', 'session', 'client-cap'];
      if (!kinds.includes(ctx.params.kind)) {
        throw new ApiError(422, 'validation_failed',
          `unknown signal kind ${ctx.params.kind}`, 'kind');
      }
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
              // NOT-1689: an imported plain `lead` hint stays top-level.
              ...('lead' in row ? { lead: row.lead ?? null } : {}),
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
  // Settlement is shared by both modes (Python parity: the fake
  // delegates to the settle handlers; serve dispatches to them
  // first). This also replaces the local getRunResult port above
  // with the settle.mjs original they both came from.
  Object.assign(handlers, createSettleHandlers(repo, clock));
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

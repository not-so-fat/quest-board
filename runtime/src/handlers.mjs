// Operation handlers keyed by operationId.
//
// Implemented here (frozen boundary, NOT-1650): the repository
// projection reads and the simple goal/quest/token/import/signal
// writes, ported from FakeHandlers in http_api.py — these carry no
// lifecycle rules. Objective lifecycle transitions, attempts,
// settlement (submitResult/runEnd/record/closeQuest), routines and
// the serve work view are registered explicitly as
// notImplementedHandler stubs (the frozen 501 shape) until their
// domain ports land; they are enumerated, never silently missing.
// Cross-cutting checks (auth, scopes, session, idempotency,
// If-Match) live in http.mjs, before dispatch, as in Python.

import { randomBytes } from 'node:crypto';
import { ApiError } from './errors.mjs';
import { notImplementedHandler } from './registry.mjs';

export const STUB_OPERATIONS = Object.freeze([
  'acceptAttempt', 'acceptObjective', 'addEvidence', 'answerObjective',
  'askObjective', 'claimObjective', 'closeQuest', 'completeAttempt',
  'createAttempt', 'createObjective', 'createRoutine', 'failAttempt',
  'fireRoutine', 'handoverObjective', 'holdObjective', 'listRoutines',
  'pauseRoutine', 'recordObjective', 'reconcileAttempt', 'reportObjective',
  'resumeObjective', 'resumeRoutine', 'runEnd', 'submitResult',
  'tickRoutines', 'uncertainAttempt', 'updateObjective',
]);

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

function applyPatch(rec, body, fields) {
  const out = structuredClone(rec);
  const extra = { ...(out.extra ?? {}) };
  for (const [k, v] of Object.entries(body ?? {})) {
    if (['id', 'leader', 'version', 'revision'].includes(k)) continue;
    if (fields.has(k)) out[k] = structuredClone(v);
    else extra[k] = structuredClone(v);
  }
  out.extra = extra;
  return out;
}

const GOAL_FIELDS = new Set(['id', 'leader', 'title', 'why', 'priority', 'review_date', 'state', 'banner', 'color', 'version', 'revision', 'extra']);
const QUEST_FIELDS = new Set(['id', 'leader', 'goal_id', 'title', 'summary', 'state', 'done_when', 'by', 'done', 'version', 'revision', 'extra']);

export function createHandlers(repo, clock) {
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
      const obj = objectiveOr404(repo, ctx.params.id);
      const goal = obj.goal_id ? repo.getGoal(obj.goal_id) : null;
      const quest = obj.quest ? repo.getQuest(obj.quest) : null;
      const deps = (obj.depends_on ?? []).map((d) => repo.getObjective(d)).filter(Boolean);
      return [200, {
        objective: clean(obj),
        goal: goal ? clean(goal) : null,
        quest: quest ? clean(quest) : null,
        evidence: repo.listObjectiveEvents(obj.id, 'evidence').map(clean),
        answers: repo.listObjectiveEvents(obj.id, 'answer').map(clean),
        attempts: repo.listAttempts(obj.id).map(clean),
        claims: repo.listClaims().filter((c) => c.objective_id === obj.id).map(clean),
        depends_on: deps.map(clean),
      }, {}];
    },
    getWork(ctx) {
      const leader = ctx.params.l;
      const override = repo.getSetting('work', leader);
      if (override) return [200, clean(override), {}];
      const objectives = repo.listObjectives(leader)
        .filter((o) => !['done', 'canceled'].includes(o.status));
      return [200, {
        leader,
        revision: repo.revision,
        objectives: objectives.map(clean),
        claims: repo.listClaims(leader).map(clean),
        attempts: repo.listAttempts().filter((a) => a.leader === leader).map(clean),
      }, {}];
    },
    getAsks(ctx) {
      const leader = ctx.params.l;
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
      const leader = ('admin' in (ctx.token.scopes ?? [])) ? null : (ctx.token.leader ?? null);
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

    // ---- simple writes (no lifecycle rules) ----
    createGoal(ctx) {
      const leader = ctx.params.l;
      const body = ctx.body ?? {};
      const existing = repo.listGoals(leader).map((g) => g.id);
      const rec = {
        id: `${leader}/G${nextNumbered(existing, `${leader}/G`)}`,
        leader, title: body.title ?? '', why: body.why ?? null,
        priority: body.priority ?? null, review_date: body.review_date ?? null,
        state: body.state ?? 'active', banner: body.banner ?? null,
        color: body.color ?? null, version: 1, extra: {},
      };
      for (const [k, v] of Object.entries(body)) {
        if (!GOAL_FIELDS.has(k)) rec.extra[k] = structuredClone(v);
      }
      return [201, clean(repo.upsertGoal(rec)), {}];
    },
    changeGoal(ctx) {
      const goal = repo.getGoal(ctx.params.id);
      if (!goal) throw new ApiError(404, 'not_found', 'goal not found', 'id');
      return [200, clean(repo.upsertGoal(applyPatch(goal, ctx.body, GOAL_FIELDS))), {}];
    },
    createQuest(ctx) {
      const leader = ctx.params.l;
      const body = ctx.body ?? {};
      const goal = body.goal_id ? repo.getGoal(body.goal_id) : null;
      if (!goal) {
        throw new ApiError(422, 'invalid_quest', 'goal_id does not name an existing goal', 'goal_id');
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
      return [201, clean(repo.upsertQuest(rec)), {}];
    },
    updateQuest(ctx) {
      const quest = repo.getQuest(ctx.params.id);
      if (!quest) throw new ApiError(404, 'not_found', 'quest not found', 'id');
      return [200, clean(repo.upsertQuest(applyPatch(quest, ctx.body, QUEST_FIELDS))), {}];
    },
    setFocus(ctx) {
      return [200, clean(repo.setFocus(ctx.params.l, ctx.body?.focus ?? [])), {}];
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
    createImport(ctx) {
      const body = ctx.body ?? {};
      const existing = repo.listImports().map((i) => i.id);
      const rec = {
        id: `imp-${nextNumbered(existing, 'imp-')}`, leader: body.leader ?? null,
        state: 'draft', payload: body.payload ?? {}, counts: {}, version: 1, extra: {},
      };
      return [201, clean(repo.upsertImport(rec)), {}];
    },
    updateImport(ctx) {
      return [200, clean(repo.upsertImport(importPatch(repo, ctx))), {}];
    },
    getImport(ctx) {
      const imp = repo.getImport(ctx.params.id);
      if (!imp) throw new ApiError(404, 'not_found', 'import not found', 'id');
      return [200, clean(imp), {}];
    },
    activateImport(ctx) { return importTransition(repo, ctx, 'active'); },
    abortImport(ctx) { return importTransition(repo, ctx, 'aborted'); },
  };

  function importPatch(repo_, ctx) {
    const imp = repo_.getImport(ctx.params.id);
    if (!imp) throw new ApiError(404, 'not_found', 'import not found', 'id');
    const rec = structuredClone(imp);
    for (const k of ['payload', 'counts', 'state']) {
      if (ctx.body && k in ctx.body) rec[k] = structuredClone(ctx.body[k]);
    }
    return rec;
  }
  function importTransition(repo_, ctx, state) {
    const imp = repo_.getImport(ctx.params.id);
    if (!imp) throw new ApiError(404, 'not_found', 'import not found', 'id');
    return [200, clean(repo_.upsertImport({ ...imp, state })), {}];
  }

  // appendEvent is referenced by future lifecycle ports; keep the
  // helper reachable for handlers registered later.
  void appendEvent;

  for (const opid of STUB_OPERATIONS) handlers[opid] = notImplementedHandler(opid);
  return handlers;
}

export function registerHandlers(registry, repo, clock) {
  registry.registerAll(createHandlers(repo, clock));
  registry.assertComplete();
  return registry;
}

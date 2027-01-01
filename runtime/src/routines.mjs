// Scheduled routines inside the quest service (NOT-1658 port of
// src/quest_service/routines.py).
//
// A routine is a persisted schedule owned by one leader. When the
// service clock reaches a due instant, a tick fires the routine by
// the same shared routine-objective creation path manual
// form=routine creation uses (`insertRoutineObjective` in
// lifecycle.mjs): an ordinary objective carrying
// routine_id/routine_firing_id and wake=true, plus one
// routine.fired journal event — the wake. The firing is keyed by
// (leader, routine, due instant) in the firing ledger, so retries
// and restarts produce exactly one objective per occurrence.
// Manual fire goes through the same creation path under a separate
// `manual` key and never consumes the scheduled slot.
//
// Schedule forms (all evaluated in the routine's own time zone):
// `daily HH:MM`, `HH:MM`, `weekly <mon..sun> HH:MM`, and a
// five-field cron subset `<minute> <hour> * * <dow>` with numeric
// minute/hour and `dow` one of `*`, a number (0=Sunday) or a comma
// list of numbers. On a tick, only the most recent due instant at
// or before now fires (catch-up fires the latest missed occurrence
// once); dues before the routine was created or last enabled never
// fire, which is what makes a paused occurrence stay skipped after
// resume. A routine with hosted_scheduler=true is owned by the
// hosted scheduler: enabling it locally is refused
// (scheduler_conflict) and ticks never fire it — never both
// schedulers for one routine. There is no Tack (or any other
// external) connection here: scheduling lives in this service.

import { ApiError } from './errors.mjs';
import {
  insertRoutineObjective, readable, validateGoalQuest,
} from './lifecycle.mjs';

export const ROUTINE_OPERATIONS = Object.freeze([
  'createRoutine', 'listRoutines', 'pauseRoutine', 'resumeRoutine',
  'fireRoutine', 'tickRoutines',
]);

const ROUTINE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const WEEKDAYS = { mon: 0, tue: 1, wed: 2, thu: 3, fri: 4, sat: 5, sun: 6 };

const err = (status, code, message, field = null) =>
  new ApiError(status, code, message, field);

function clean(rec) {
  if (rec == null) return rec;
  const out = {};
  for (const [k, v] of Object.entries(structuredClone(rec))) {
    if (!k.startsWith('_')) {
      Object.defineProperty(out, k, {
        value: v, enumerable: true, configurable: true, writable: true,
      });
    }
  }
  return out;
}

// defineProperty, not assignment: a "__proto__" body key stays an
// ordinary own data property in extra (Python dicts keep it as a
// key; assignment would invoke the Object.prototype setter).
function setExtra(extra, key, value) {
  Object.defineProperty(extra, key, {
    value: structuredClone(value), enumerable: true, configurable: true, writable: true,
  });
}

// ---------- time-zone arithmetic (Intl, no dependencies) ----------

const formatterCache = new Map();
function formatterFor(tz) {
  let f = formatterCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    });
    formatterCache.set(tz, f);
  }
  return f;
}

export function isValidTimeZone(name) {
  if (typeof name !== 'string' || !name) return false;
  try {
    formatterFor(name);
    return true;
  } catch {
    return false;
  }
}

function zonedParts(ms, tz) {
  const parts = {};
  for (const p of formatterFor(tz).formatToParts(new Date(ms))) parts[p.type] = p.value;
  return {
    year: Number(parts.year), month: Number(parts.month), day: Number(parts.day),
    hour: Number(parts.hour) % 24, minute: Number(parts.minute), second: Number(parts.second),
  };
}

// Offset (local wall time minus UTC, in ms) of `tz` at an instant.
function offsetMsAt(ms, tz) {
  const p = zonedParts(ms, tz);
  const localAsUTC = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return localAsUTC - Math.floor(ms / 1000) * 1000;
}

// The UTC instant for a wall time in `tz`. Mirrors constructing a
// zoneinfo datetime with fold=0: the first-guess (pre-transition)
// offset wins for a wall time in a spring-forward gap, and the
// first occurrence wins in a fall-back overlap.
function wallTimeToUtcMs(year, month, day, hour, minute, tz) {
  const guess = Date.UTC(year, month - 1, day, hour, minute, 0);
  const matches = (utc) => {
    const p = zonedParts(utc, tz);
    return p.year === year && p.month === month && p.day === day
      && p.hour === hour && p.minute === minute;
  };
  let utc = guess - offsetMsAt(guess, tz);
  if (matches(utc)) return utc;
  const refined = guess - offsetMsAt(utc, tz);
  if (matches(refined)) return refined;
  return utc;
}

function pythonWeekday(year, month, day) {
  // JS getUTCDay: 0=Sunday..6=Saturday; Python weekday: Mon=0..Sun=6.
  return (new Date(Date.UTC(year, month - 1, day)).getUTCDay() + 6) % 7;
}

// Python timezone.utc isoformat: 2026-01-15T14:00:00+00:00
export function formatUtcIso(ms) {
  const d = new Date(ms);
  const base = d.toISOString().replace(/\.\d{3}Z$/, '');
  const frac = ms % 1000 === 0 ? '' : d.toISOString().slice(19, 23);
  return `${base}${frac}+00:00`;
}

// Python strftime("%Y%m%dT%H%M%SZ") in UTC.
export function formatUtcToken(ms) {
  return new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

export function parseInstant(value) {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isNaN(ms) ? null : ms;
  }
  if (typeof value !== 'string' || !value.trim()) return null;
  let s = value.trim();
  // Python _parse_instant: a trailing Z means +00:00, and a naive
  // datetime is read as UTC (JS would read it as local time).
  if (/Z$/i.test(s)) s = `${s.slice(0, -1)}+00:00`;
  const hasOffset = /[+-]\d{2}:?\d{2}$/.test(s) || /[+-]\d{2}$/.test(s);
  const isDateTime = /[Tt ]\d/.test(s);
  if (isDateTime && !hasOffset) s = `${s}+00:00`;
  const ms = Date.parse(s);
  return Number.isNaN(ms) ? null : ms;
}

// The tick response `now` field: Python isoformat() of the parsed
// instant keeps the caller's offset; a naive value gained +00:00.
function tickNowIso(bodyNow, parsedMs, clock) {
  if (typeof bodyNow === 'string' && bodyNow.trim()) {
    let s = bodyNow.trim();
    if (/Z$/i.test(s)) return `${s.slice(0, -1)}+00:00`;
    if (/[Tt ]\d/.test(s) && !/[+-]\d{2}:?\d{2}$/.test(s) && !/[+-]\d{2}$/.test(s)) {
      return `${s}+00:00`;
    }
    // Normalize a space separator / colon-less offset the way
    // datetime.isoformat() would render the same instant.
    if (!s.includes('T') && s.includes(' ')) s = s.replace(' ', 'T');
    const m = /([+-]\d{2})(\d{2})$/.exec(s);
    if (m && !s.endsWith(`:${m[2]}`)) s = `${s.slice(0, -2)}:${m[2]}`;
    return s;
  }
  if (parsedMs != null && bodyNow instanceof Date) return formatUtcIso(parsedMs);
  return clock.nowIso();
}

// ---------- schedule parsing / due computation ----------

function hhmm(token) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(token ?? '');
  if (!m) throw new Error(`invalid time ${JSON.stringify(token)}: expected HH:MM`);
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  if (hour > 23 || minute > 59) {
    throw new Error(`invalid time ${JSON.stringify(token)}: hour/minute out of range`);
  }
  return [hour, minute];
}

export function parseSchedule(schedule) {
  if (typeof schedule !== 'string' || !schedule.trim()) {
    throw new Error('schedule is required');
  }
  const parts = schedule.trim().split(/\s+/);
  if (parts.length === 1 && parts[0].includes(':')) {
    const [hour, minute] = hhmm(parts[0]);
    return {
      kind: 'daily', hour, minute, weekdays: null,
      canonical: `daily ${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
    };
  }
  if (parts.length === 2 && parts[0] === 'daily') {
    const [hour, minute] = hhmm(parts[1]);
    return {
      kind: 'daily', hour, minute, weekdays: null,
      canonical: `daily ${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
    };
  }
  if (parts.length === 3 && parts[0] === 'weekly') {
    const dow = parts[1].toLowerCase().slice(0, 3);
    if (!(dow in WEEKDAYS) || !/^[A-Za-z]+$/.test(parts[1])) {
      throw new Error(`invalid weekday ${JSON.stringify(parts[1])}: expected mon..sun`);
    }
    const [hour, minute] = hhmm(parts[2]);
    const day = WEEKDAYS[dow];
    const names = Object.fromEntries(Object.entries(WEEKDAYS).map(([k, v]) => [v, k]));
    return {
      kind: 'weekly', hour, minute, weekdays: new Set([day]),
      canonical: `weekly ${names[day]} ${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
    };
  }
  if (parts.length === 5) {
    const [minuteT, hourT, dom, month, dowT] = parts;
    if (dom !== '*' || month !== '*') {
      throw new Error('cron day-of-month and month must be * (daily/weekly schedules only)');
    }
    if (!/^\d+$/.test(minuteT) || !/^\d+$/.test(hourT)) {
      throw new Error('cron minute and hour must be numbers');
    }
    const minute = Number(minuteT);
    const hour = Number(hourT);
    if (minute > 59 || hour > 23) throw new Error('cron minute/hour out of range');
    let weekdays = null;
    if (dowT !== '*') {
      weekdays = new Set();
      for (const piece of dowT.split(',')) {
        if (!/^\d+$/.test(piece) || Number(piece) > 6) {
          throw new Error(`invalid cron day-of-week ${JSON.stringify(piece)}: expected 0-6 (0=Sunday)`);
        }
        // cron 0=Sunday .. 6=Saturday -> python Mon=0 .. Sun=6
        weekdays.add((Number(piece) + 6) % 7);
      }
    }
    return {
      kind: 'cron', hour, minute, weekdays,
      canonical: `${minute} ${hour} * * ${dowT}`,
    };
  }
  throw new Error(`unsupported schedule ${JSON.stringify(schedule)}: expected 'daily HH:MM', 'weekly <day> HH:MM' or 'M H * * <dow>'`);
}

// Most recent due instant (UTC ms) at or before nowMs, in tz.
// Selection mirrors Python latest_due: candidate and local are both
// in `tz`, and Python compares aware datetimes sharing one tzinfo
// by wall time (tzinfo ignored). Comparing the converted UTC
// candidate instead changes gap/overlap behavior — e.g. daily
// 02:30 on the 2026-03-08 spring-forward day in
// America/Los_Angeles is nonexistent, fold=0 converts to 10:30Z,
// yet at 10:00Z (03:00 PDT) Python selects March 8, not March 7.
// The returned instant is still the candidate's UTC conversion
// (fold=0), which keys the firing ledger downstream.
export function latestDue(spec, tz, nowMs) {
  const local = zonedParts(nowMs, tz);
  const localWall = [local.year, local.month, local.day,
    local.hour, local.minute, local.second];
  for (let back = 0; back < 8; back += 1) {
    const d = new Date(Date.UTC(local.year, local.month - 1, local.day - back));
    const year = d.getUTCFullYear();
    const month = d.getUTCMonth() + 1;
    const day = d.getUTCDate();
    if (spec.weekdays == null || spec.weekdays.has(pythonWeekday(year, month, day))) {
      const wall = [year, month, day, spec.hour, spec.minute, 0];
      let cmp = 0;
      for (let i = 0; i < wall.length && cmp === 0; i += 1) {
        cmp = Math.sign(wall[i] - localWall[i]);
      }
      if (cmp <= 0) {
        return wallTimeToUtcMs(year, month, day, spec.hour, spec.minute, tz);
      }
    }
  }
  return null;
}

export function normalizeRoutineId(leader, raw) {
  if (typeof raw !== 'string') return null;
  let rid = raw.trim();
  const prefix = leader ? `${leader}/` : '';
  if (prefix && rid.startsWith(prefix)) rid = rid.slice(prefix.length);
  return ROUTINE_ID_RE.test(rid) ? rid : null;
}

// settle.py validate_merged_check + the routines.py check_by rule:
// the merged-record checks a freshly fired routine objective went
// through as refusals. NOT-1927: they warn instead — a fired
// routine objective with a vague merged check or a missing check_by
// is created carrying the named warnings (merged by code into the
// commit warnings), never refused.
const REF_RE = /([A-Z][A-Z0-9]{1,9}-\d+|#\d+|https?:\/\/\S+)/;
function validateMergedRoutine(record) {
  const warnings = [];
  if (!['done', 'canceled'].includes(record?.status)
      && record?.done_tier === 'merged' && !record?.dealer_issue) {
    const text = String(record?.done_check ?? '');
    const named = REF_RE.test(text)
      || (/\b(pull request|PR|dealer)\b/i.test(text) && /[A-Za-z0-9]/.test(text));
    if (!named) {
      warnings.push({
        code: 'merged_check_unresolvable',
        message: 'done_check for a merged-tier objective must name a ticket, pull request or Dealer link',
        field: 'done_check',
      });
    }
  }
  if ((record?.waiting_on === 'owner' || record?.waiting_on === 'other')
      && !readable(record?.check_by)) {
    warnings.push({
      code: 'check_by_required',
      message: 'waiting_on owner/other needs check_by',
      field: 'check_by',
    });
  }
  return warnings;
}

// ---------- handlers ----------

export function createRoutineHandlers(repo, clock) {
  const appendEvent = (type, leader, entityId, body = {}) =>
    repo.appendEvent({ type, leader, entity_id: entityId, at: clock.nowIso(), body });

  function routineOr404(leader, rawId) {
    const rid = normalizeRoutineId(leader, rawId);
    const rec = rid ? repo.getRoutine(leader, rid) : null;
    if (!rec) throw err(404, 'not_found', `routine ${rawId} not found`, 'id');
    return rec;
  }

  function appendInstructions(obj, instructions) {
    const existing = repo.listObjectiveEvents(obj.id);
    const ev = {
      id: `${obj.id}/E${existing.length + 1}`,
      objective_id: obj.id, leader: obj.leader ?? null, kind: 'evidence',
      body: `routine instructions: ${instructions}`,
      at: clock.nowIso(),
    };
    ev.seq = repo.revision;
    ev.revision = repo.revision;
    repo.putObjectiveEvent(ev);
  }

  // Fire one occurrence. Caller holds repo.atomic(); the objective,
  // instruction evidence, ledger row, wake event and routine
  // last-fired stamp commit in that one transaction.
  function fire(leader, routine, kind, dueMs, session) {
    const rid = routine.id;
    let dueIso;
    let firingId;
    let oid;
    if (kind === 'scheduled') {
      dueIso = formatUtcIso(dueMs);
      firingId = `${leader}/${rid}@${dueIso}`;
      oid = `${leader}/routine-${rid}-${formatUtcToken(dueMs)}`;
    } else {
      const seq = 1 + repo.listRoutineFirings(leader, rid)
        .filter((f) => f.kind === 'manual').length;
      dueIso = null;
      firingId = `${leader}/${rid}@manual-${seq}`;
      oid = `${leader}/routine-${rid}-manual-${seq}`;
    }
    const body = {
      id: oid, form: 'routine', title: routine.title || rid,
      label: routine.label ?? null,
      instructions: routine.instructions ?? null,
      goal_id: routine.goal_id ?? null,
      quest: routine.quest || 'misc',
      no_goal_reason: routine.no_goal_reason ?? null,
      action_class: routine.action_class ?? null,
      done_tier: routine.done_tier ?? null,
      done_check: routine.done_check ?? null,
      routine_id: rid, routine_firing_id: firingId,
      wake: true,
    };
    validateGoalQuest(repo, leader, body.goal_id, body.quest, body.no_goal_reason);
    const [, saved, created] = insertRoutineObjective(repo, clock, leader, body, session ?? null, {
      validateMerged: validateMergedRoutine,
    });
    if (created) {
      appendInstructions(saved, routine.instructions || '');
      repo.putRoutineFiring({
        key: firingId, leader, routine_id: rid,
        due_at: dueIso, firing_id: firingId,
        objective_id: oid, kind,
        fired_at: clock.nowIso(),
      });
      const updated = structuredClone(routine);
      updated.last_fired_at = clock.nowIso();
      updated.last_objective_id = oid;
      if (kind === 'scheduled') {
        const extra = { ...(updated.extra ?? {}) };
        extra.last_scheduled_fired_at = updated.last_fired_at;
        updated.extra = extra;
      }
      repo.upsertRoutine(updated);
      appendEvent('routine.fired', leader, oid, {
        routine_id: rid, routine_firing_id: firingId, due_at: dueIso, kind,
      });
    }
    return saved;
  }

  function tickLeader(leader, nowMs, nowIso, session) {
    const fired = [];
    const skipped = [];
    const routines = repo.listRoutines(leader)
      .sort((a, b) => String(a.id ?? '').localeCompare(String(b.id ?? '')));
    for (const routine of routines) {
      const rid = routine.id;
      try {
        repo.atomic(() => {
          const current = repo.getRoutine(leader, rid) ?? routine;
          if (current.hosted_scheduler) {
            skipped.push({ routine_id: rid, reason: 'hosted_scheduler' });
            return;
          }
          if (!current.enabled) {
            skipped.push({ routine_id: rid, reason: 'paused' });
            return;
          }
          let spec;
          let tz;
          try {
            spec = parseSchedule(current.schedule);
            tz = current.timezone || 'America/Los_Angeles';
            if (!isValidTimeZone(tz)) throw new Error(`unknown time zone ${tz}`);
          } catch {
            skipped.push({ routine_id: rid, reason: 'invalid_schedule' });
            return;
          }
          const due = latestDue(spec, tz, nowMs);
          const enabledAt = parseInstant(current.extra?.enabled_at ?? current.created_at ?? null);
          if (due == null || (enabledAt != null && due < enabledAt)) {
            skipped.push({ routine_id: rid, reason: 'not_due' });
            return;
          }
          const dueIso = formatUtcIso(due);
          const firingId = `${leader}/${rid}@${dueIso}`;
          if (repo.getRoutineFiring(firingId) != null) {
            skipped.push({ routine_id: rid, reason: 'already_fired' });
            return;
          }
          const saved = fire(leader, current, 'scheduled', due, session);
          fired.push({
            routine_id: rid, due_at: dueIso, routine_firing_id: firingId,
            objective_id: saved.id, kind: 'scheduled',
          });
        });
      } catch (e) {
        if (e instanceof ApiError) {
          skipped.push({ routine_id: rid, reason: e.code, message: e.message });
        } else {
          throw e;
        }
      }
    }
    return { leader, now: nowIso, fired, skipped };
  }

  function tickAllLeaders(nowMs = null, nowIso = null) {
    const ms = nowMs ?? clock.now().getTime();
    const iso = nowIso ?? clock.nowIso();
    const leaders = [...new Set(
      repo.listRoutines().map((r) => r.leader).filter((l) => l),
    )].sort();
    return leaders.map((leader) => tickLeader(leader, ms, iso, null));
  }

  return {
    createRoutine(ctx) {
      const leader = ctx.params.l;
      const body = ctx.body ?? {};
      const token = ctx.token ?? {};
      void token;
      const rid = normalizeRoutineId(leader, body.id);
      if (!rid) {
        throw err(422, 'validation_failed', "a routine id like 'morning-check' is required", 'id');
      }
      let spec;
      try {
        spec = parseSchedule(body.schedule);
      } catch (e) {
        throw err(422, 'validation_failed', e.message, 'schedule');
      }
      const tzName = body.timezone || 'America/Los_Angeles';
      if (!isValidTimeZone(tzName)) {
        throw err(422, 'validation_failed', `unknown time zone ${JSON.stringify(tzName)}`, 'timezone');
      }
      if (!readable(body.instructions)) {
        throw err(422, 'validation_failed', 'instructions are required', 'instructions');
      }
      const enabled = body.enabled === undefined ? true : body.enabled;
      if (typeof enabled !== 'boolean') {
        throw err(422, 'validation_failed', 'enabled must be a boolean', 'enabled');
      }
      const hosted = Boolean(body.hosted_scheduler ?? false);
      if (enabled && hosted) {
        throw err(422, 'scheduler_conflict',
          'a routine has one scheduler: disable the hosted scheduler before enabling the local one',
          'hosted_scheduler');
      }
      const quest = body.quest || 'misc';
      return repo.atomic(() => {
        if (repo.getRoutine(leader, rid) != null) {
          throw err(409, 'payload_conflict', `routine ${rid} already exists`, 'id');
        }
        validateGoalQuest(repo, leader, body.goal_id ?? null, quest, body.no_goal_reason ?? null);
        const nowIso = clock.nowIso();
        const rec = {
          id: rid, leader,
          title: body.title || body.label || rid,
          label: body.label ?? null,
          schedule: spec.canonical, timezone: tzName,
          instructions: body.instructions,
          enabled, hosted_scheduler: hosted,
          goal_id: body.goal_id ?? null, quest,
          no_goal_reason: body.no_goal_reason ?? null,
          action_class: body.action_class ?? null,
          done_tier: body.done_tier ?? null,
          done_check: body.done_check ?? null,
          owner: body.owner || `leader:${leader}`,
          created_at: nowIso, last_fired_at: null,
          last_objective_id: null, version: 1, extra: {},
        };
        const known = new Set([...Object.keys(rec), 'version', 'revision']);
        for (const [k, v] of Object.entries(body)) {
          if (!known.has(k) && k !== 'id') setExtra(rec.extra, k, v);
        }
        rec.extra.enabled_at = enabled ? nowIso : null;
        const saved = repo.upsertRoutine(rec);
        appendEvent('routine.created', leader, rid, {
          schedule: spec.canonical, timezone: tzName, enabled,
        });
        return [201, clean(saved), {}];
      });
    },

    listRoutines(ctx) {
      const leader = ctx.params.l;
      const items = repo.listRoutines(leader).map(clean)
        .sort((a, b) => String(a.id ?? '').localeCompare(String(b.id ?? '')));
      return [200, { leader, items, revision: repo.revision }, {}];
    },

    pauseRoutine(ctx) {
      const leader = ctx.params.l;
      return repo.atomic(() => {
        let rec = routineOr404(leader, ctx.params.id);
        if (rec.enabled) {
          const updated = structuredClone(rec);
          updated.enabled = false;
          const extra = { ...(updated.extra ?? {}) };
          extra.paused_at = clock.nowIso();
          updated.extra = extra;
          rec = repo.upsertRoutine(updated);
          appendEvent('routine.paused', leader, rec.id);
        }
        return [200, clean(rec), {}];
      });
    },

    resumeRoutine(ctx) {
      const leader = ctx.params.l;
      return repo.atomic(() => {
        let rec = routineOr404(leader, ctx.params.id);
        if (rec.hosted_scheduler) {
          throw err(422, 'scheduler_conflict',
            'a hosted-scheduler routine cannot be enabled locally; disable the hosted scheduler first',
            'hosted_scheduler');
        }
        if (!rec.enabled) {
          const updated = structuredClone(rec);
          updated.enabled = true;
          const extra = { ...(updated.extra ?? {}) };
          // Dues before this instant stay skipped: an occurrence
          // missed while paused is not caught up on resume.
          extra.enabled_at = clock.nowIso();
          extra.resumed_at = extra.enabled_at;
          updated.extra = extra;
          rec = repo.upsertRoutine(updated);
          appendEvent('routine.resumed', leader, rec.id);
        }
        return [200, clean(rec), {}];
      });
    },

    fireRoutine(ctx) {
      const leader = ctx.params.l;
      const token = ctx.token ?? {};
      return repo.atomic(() => {
        const rec = routineOr404(leader, ctx.params.id);
        const saved = fire(leader, rec, 'manual', null, token.session ?? null);
        return [201, clean(saved), {}];
      });
    },

    tickRoutines(ctx) {
      const leader = ctx.params.l;
      const body = ctx.body ?? {};
      const hasNow = body.now !== undefined && body.now !== null && body.now !== '';
      const nowMs = hasNow ? parseInstant(body.now) : clock.now().getTime();
      if (nowMs == null || Number.isNaN(nowMs)) {
        throw err(422, 'validation_failed', 'now must be an ISO datetime with an offset', 'now');
      }
      const session = ctx.token?.session ?? null;
      const nowIso = tickNowIso(hasNow ? body.now : null, nowMs, clock);
      return [200, tickLeader(leader, nowMs, nowIso, session), {}];
    },

    // Internal ticker entry point (quest-service serve
    // --routine-tick-interval): fire every leader's due routines.
    tickAllLeaders,
    tick_all_leaders: tickAllLeaders,
  };
}

// In-process routine ticker, the port of the `serve
// --routine-tick-interval` hook in cli.py: tick immediately, then
// every `intervalSeconds`. A non-positive interval disables the
// ticker entirely (null) — the routines/tick endpoint still works
// when called explicitly. Tick failures are reported via onError
// (default: the Python stderr line) and never stop serving; the
// next tick retries.
export function startRoutineTicker(handlers, intervalSeconds, { onError = null } = {}) {
  const seconds = Number(intervalSeconds);
  if (!handlers || !Number.isFinite(seconds) || seconds <= 0) return null;
  const tick = () => {
    try {
      handlers.tickAllLeaders();
    } catch (e) {
      if (onError) onError(e);
      else process.stderr.write(`quest-service routine tick failed: ${e?.message ?? e}\n`);
    }
  };
  tick();
  const timer = setInterval(tick, seconds * 1000);
  timer.unref?.();
  return {
    timer,
    intervalSeconds: seconds,
    tickNow: tick,
    stop() { clearInterval(timer); },
  };
}

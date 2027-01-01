// Run-end settle, record, grading and quest close (NOT-1657), ported
// from src/quest_service/settle.py against the repository interface.
// One repository transaction per handler; a refusal commits no
// writes, events or revision move. Settlement is shared by both
// modes in Python (FakeHandlers delegates to the same settle
// handlers), so this module is wired in fake and serve alike.
// Its work-view half (quest_close rows) and merged-tier update
// check are reused, not duplicated: serve getWork is the work.py
// port in work.mjs, serve updateObjective is the lifecycle.mjs
// port, and the fake update consumes validateMergedCheck here.
// Claim release reuses attempt.mjs (releaseRunClaims), the shared
// NOT-1656 primitive.

import { readFileSync } from 'node:fs';
import { ApiError } from './errors.mjs';
import { ptDateOfTimestamp } from './clock.mjs';
import { releaseRunClaims } from './attempt.mjs';
import {
  maybeLogQuestTakeover, withQuestHistoryEntry, workLeadOf, sessionConfirmedGoneInRepo, sessionIsMainInRepo,
} from './quest-lead.mjs';
import { isValidSessionLabel, ledgerMatchesObjective, sessionLabelOf } from './session-label.mjs';
import { commitObjectiveWrite, readable, validateMergedObjective } from './lifecycle.mjs';
import { SchemaValidator, pyRepr } from './validation.mjs';
import { pythonJsonDumpsSorted } from './import-staging.mjs';
import { stringifyPreservingPythonFloats } from './python-json.mjs';

import { RESULT_SCHEMA_PATH } from './paths.mjs';

let RESULT_SCHEMA = {};
try {
  RESULT_SCHEMA = JSON.parse(
    readFileSync(RESULT_SCHEMA_PATH, 'utf8'),
  );
} catch {
  RESULT_SCHEMA = {};
}
const RESULT_VALIDATOR = new SchemaValidator(RESULT_SCHEMA);

export const TERMINAL_RUN_STATES = new Set(['complete', 'failed', 'uncertain', 'lost']);
const ATTEMPT_STATES = new Set(['pending', 'accepted', 'uncertain', 'failed', 'complete']);
// Attempts that may be graded after interruption (NOT-1678): the run
// was accepted (or later settled uncertain/failed/complete, the
// run-end mapping for a lost run) but produced no successful result
// for the supervisor to record. A pending attempt never launched, so
// there is nothing to grade.
const INTERRUPTED_ATTEMPT_STATES = new Set(['accepted', 'uncertain', 'failed', 'complete']);
export const OUTCOME_TO_STATUS = Object.freeze({
  done: 'done', partial: 'review', blocked: 'review', failed: 'review',
});
const ENTRY_FIELDS = {
  verified: ['claim', 'failed_first', 'passes_now'],
  unverified: ['claim', 'because'],
  excluded: ['scope', 'because'],
};

const err = (status, code, message, field = null) =>
  new ApiError(status, code, message, field);

export function clean(record) {
  if (record == null) return record;
  const out = {};
  for (const [k, v] of Object.entries(structuredClone(record))) {
    if (!k.startsWith('_')) out[k] = v;
  }
  return out;
}

// Python f-string interpolation of a scalar: None/True/False spell
// out, everything else is str(value).
function pyFmt(value) {
  if (value == null) return 'None';
  if (value === true) return 'True';
  if (value === false) return 'False';
  return String(value);
}

function pyTruthy(value) {
  if (value == null || value === false) return false;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'bigint') return value !== 0n;
  if (typeof value === 'string') return value.length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') return Object.keys(value).length > 0;
  return Boolean(value);
}

function objectiveOr404(repo, oid) {
  const obj = repo.getObjective(oid);
  if (!obj) throw err(404, 'not_found', `objective ${oid} not found`, 'id');
  return obj;
}

function appendEvidence(repo, clock, obj, text, kind = 'evidence') {
  const existing = repo.listObjectiveEvents(obj.id);
  // Recorded origin: settlement writes this line, so the work view
  // can tell a system fact from a leader evidence line without
  // judging the (user-controlled) wording of either.
  const ev = {
    id: `${obj.id}/E${existing.length + 1}`, objective_id: obj.id,
    leader: obj.leader ?? null, kind, body: text, at: clock.nowIso(),
    origin: 'settlement',
  };
  repo.appendEvent({
    type: `objective.${kind}`, leader: obj.leader ?? null,
    entity_id: obj.id, at: clock.nowIso(), body: { body: text },
  });
  ev.seq = repo.revision;
  ev.revision = repo.revision;
  repo.putObjectiveEvent(ev);
  return ev;
}

function evidenceLines(repo, objectiveId, kind = null) {
  return repo.listObjectiveEvents(objectiveId, kind)
    .map((e) => e.body).filter((b) => typeof b === 'string');
}

export function slugify(text) {
  let slug = String(text ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  slug = slug.slice(0, 60).replace(/-+$/g, '');
  return slug || 'item';
}

// ---------- dealer link / merge evidence ----------

const REF_RE = /([A-Z][A-Z0-9]{1,9}-\d+|#\d+|https?:\/\/\S+)/g;
const REF_RE_ONE = /([A-Z][A-Z0-9]{1,9}-\d+|#\d+|https?:\/\/\S+)/;

export function extractRefs(text) {
  return [...String(text ?? '').matchAll(REF_RE)].map((m) => m[1]);
}

// Dealer run UUIDs (NOT-1774 queue assignments): hex in either
// case. Defined here because dealerIssueId below must recognize a
// full UUID before the generic ticket-ref extraction.
export const DEALER_RUN_UUID_RE =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const DEALER_RUN_UUID_RE_G =
  /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/g;

export function hasNamedLink(text, dealerIssue = null) {
  if (dealerIssue) return true;
  const t = String(text ?? '');
  if (REF_RE_ONE.test(t)) return true;
  return /\b(pull request|PR|dealer)\b/i.test(t) && /[A-Za-z0-9]/.test(t);
}

export function dealerIssueId(obj) {
  const raw = (obj ?? {}).dealer_issue;
  if (raw == null || raw === '') return null;
  // A full Dealer run UUID is its own ref, in either case: the
  // generic ref extraction would otherwise truncate an uppercase
  // UUID at its first hex-letter/digit segment.
  if (typeof raw === 'string' && DEALER_RUN_UUID_RE.test(raw.trim())) return raw.trim();
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    if (Object.keys(raw).length === 0) return null;
    for (const key of ['issue', 'id', 'key', 'ticket', 'ref', 'url', 'dealer_issue']) {
      const val = raw[key];
      if (pyTruthy(val)) {
        const refs = extractRefs(String(val));
        return refs.length ? refs[0] : pyFmt(val);
      }
    }
    return pythonJsonDumpsSorted(raw);
  }
  const refs = extractRefs(pyFmt(raw));
  return refs.length ? refs[0] : pyFmt(raw);
}

function mergeDetail(repo, obj, refs) {
  const wanted = refs.filter(Boolean).map((r) => String(r).toLowerCase());
  for (const sig of repo.listSignals('dealer-issue')) {
    const blob = (stringifyPreservingPythonFloats(sig.body ?? {}) ?? '').toLowerCase();
    const key = String(sig.key ?? '').toLowerCase();
    if (wanted.length && !wanted.some((w) => key.includes(w) || blob.includes(w))) {
      continue;
    }
    const body = sig.body ?? {};
    const state = String(body.state || body.status || body.result || '').toLowerCase();
    if (body.merged === true || ['merged', 'closed', 'done', 'complete'].includes(state)) {
      return [true, `dealer-issue signal ${sig.key} shows ${state || 'merged'}`];
    }
  }
  for (const line of evidenceLines(repo, obj.id, 'evidence')) {
    const low = line.toLowerCase();
    if (wanted.length && !wanted.some((w) => low.includes(w))) continue;
    if (low.includes('merg')) return [true, line.slice(0, 160)];
  }
  return [false, 'no merge evidence'];
}

// NOT-1947: terminal dealer-issue states, mirroring the
// dealerTerminal set dealerInfo builds in attempt.mjs (and
// work.mjs): the terminal run states plus merged/closed/gone.
// Anything else a dealer-issue signal reports (developing,
// reviewing, ready, needs_human, an unreadable state, ...) is
// still live for this gate.
const DEALER_TERMINAL_STATES = new Set([
  'complete', 'completed', 'done', 'failed', 'failure',
  'canceled', 'cancelled', 'ended', 'error', 'lost',
  'merged', 'closed', 'gone', 'confirmed_gone', 'confirmed-gone',
]);

function dealerSignalState(sig) {
  const body = sig?.body && typeof sig.body === 'object' && !Array.isArray(sig.body)
    ? sig.body : {};
  if (body.merged === true) return 'merged';
  const state = body.state || body.status || body.phase || body.result;
  return state ? String(state).toLowerCase() : null;
}

const sameDealerRun = (value, run) => typeof value === 'string'
  && normDealerRun(value) === normDealerRun(run);

// Disposition of one persisted outstanding Dealer UUID against
// the dealer-issue signals quest-board already receives (matched
// the way attempt.mjs/work.mjs dealerInfo matches them: signal
// key, or a body naming the issue). quest-board makes no call to
// Dealer; this reads only those stored signals. Finished needs
// at least one matched signal and every matched signal terminal
// (attempt.mjs's dealerInfo rule); no match is "no Dealer
// signal", any non-terminal match is live.
function persistedDealerRunDisposition(repo, run) {
  const matched = [];
  for (const sig of repo.listSignals('dealer-issue')) {
    const body = sig.body && typeof sig.body === 'object' && !Array.isArray(sig.body)
      ? sig.body : {};
    if (sameDealerRun(sig.key, run)
      || sameDealerRun(body.dealer_issue, run)
      || sameDealerRun(body.issue, run)) {
      matched.push(sig);
    }
  }
  if (!matched.length) {
    return { run, finished: false, why: 'no Dealer signal', state: null };
  }
  const states = matched.map(dealerSignalState);
  if (states.every((s) => DEALER_TERMINAL_STATES.has(s))) {
    return { run, finished: true, why: null, state: states[0] };
  }
  return {
    run, finished: false, why: 'live',
    state: states.find((s) => !DEALER_TERMINAL_STATES.has(s)) ?? null,
  };
}

export function mergeEvidence(repo, obj) {
  const refs = [];
  const did = dealerIssueId(obj);
  if (did) refs.push(did);
  refs.push(...extractRefs(obj.done_check));
  const seen = new Set();
  const out = [];
  for (const r of refs) {
    const low = String(r).toLowerCase();
    if (!seen.has(low)) {
      seen.add(low);
      out.push(r);
    }
  }
  return mergeDetail(repo, obj, out);
}

// NOT-1927: the merged-tier named-link rule warns instead of
// refusing (fake-mode update path): returns the named warning, or
// null when the check names a link. The serve path gets the same
// warning from lifecycle.mjs validation at commit.
export function validateMergedCheck(record) {
  if (['done', 'canceled'].includes(record?.status)) return null;
  if (record?.done_tier !== 'merged') return null;
  if (record?.dealer_issue) return null;
  if (!hasNamedLink(record?.done_check)) {
    return {
      code: 'merged_check_unresolvable',
      message: 'done_check for a merged-tier objective must name a ticket, pull request or Dealer link',
      field: 'done_check',
    };
  }
  return null;
}

// ---------- result validation (R46 / R49) ----------

function fieldOk(value) {
  if (typeof value === 'boolean') return value === true;
  return typeof value === 'string' && value.trim().length >= 3;
}

export function validateResultEntries(result) {
  const errors = [];
  if (result === null || typeof result !== 'object' || Array.isArray(result)) {
    return [['/result', 'result must be an object']];
  }
  for (const [section, fields] of Object.entries(ENTRY_FIELDS)) {
    const entries = result[section];
    if (entries == null) continue;
    if (!Array.isArray(entries)) {
      errors.push([`/${section}`, `${section} must be a list`]);
      continue;
    }
    entries.forEach((entry, i) => {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
        errors.push([`/${section}/${i}`, `${section} entry must be an object`]);
        return;
      }
      for (const fname of fields) {
        if (!fieldOk(entry[fname])) {
          errors.push([`/${section}/${i}/${fname}`,
            `${section} entry ${i} needs a ${fname} of at least 3 characters`]);
        }
      }
    });
  }
  const outcome = result.outcome;
  if (outcome != null && !(outcome in OUTCOME_TO_STATUS)) {
    errors.push(['/outcome', `outcome ${pyRepr(outcome)} is not one of done/partial/blocked/failed`]);
  }
  errors.push(...validateDealerQueue(result));
  return errors;
}

// ---------- queued Dealer passes (NOT-1774) ----------
//
// A done result may report Dealer passes that are already queued
// but not yet bound to a tracker objective, via the structured
// `dealer_queue` field:
//
//   dealer_queue: {
//     queued: ["<dealer run UUID>", ...],
//     assignments: [
//       { dealer_run: "<dealer run UUID>", objective_id: "<objective id>" },
//       ...
//     ],
//   }
//
// `queued` is the reported queue; `assignments` maps each queued
// Dealer run UUID explicitly to the open waiting Objective that
// will carry it as its structured `dealer_issue` link (one UUID
// per objective, one objective per UUID). An assignment target
// must be an already-existing objective: a leftover `link` of this
// result or a linked child of the recorded parent
// — never an unrelated objective, and (NOT-1917) never a
// not-yet-created leftover id. UUIDs mentioned in prose are
// never read here: no destination is ever inferred from text
// order, a Linear key is not a Dealer run UUID, and arbitrary
// UUID mentions bind nothing. Shape and conflict errors are
// result_invalid refusals shared by submit (stored result
// validation) and record settlement, so a bad queue can neither
// be stored nor settle.
//
// The one prose exception is the original summary-only report
// (2026-12-29): a summary that explicitly reports a queued
// Dealer queue — queue-report language ("queued Dealer passes:",
// "Dealer runs remain queued:") with Dealer run UUIDs in that
// report — counts as a reported queue with no assignments, so
// its UUIDs stay outstanding on the parent until mapped. A
// summary that merely mentions UUIDs without queue-report
// language is an ordinary mention: it binds nothing and settles
// normally. UUIDs outside the queue-report sentence never count,
// even when that sentence names no UUID. Outstanding IDs are also
// persisted on the parent (`extra.dealer_queue`), and while any
// remain unmapped the parent cannot settle to a terminal status
// (done or canceled) — including on a later record that carries
// no stored result. A persisted outstanding UUID resolves only
// against an open tracker for this parent (an open linked child
// carrying the link, or a persisted assignment target still open
// with the link); a link on an unrelated or closed objective
// resolves nothing. NOT-1947 adds the Dealer-signal half of that
// gate: a persisted UUID whose dealer-issue signal is terminal
// (done, merged, closed, or another terminal run state, as read
// in attempt.mjs/work.mjs) is finished and drops out of
// outstanding, while an explicit done/canceled record against a
// still-live or signal-less persisted UUID refuses 409 instead
// of silently staying open.
// (DEALER_RUN_UUID_RE/_G are defined beside dealerIssueId above.)
// Explicit queue-report language: a queue word (queued / queue /
// pending) and a Dealer word in the same report clause, in
// either order. Bare UUIDs, Linear keys, or the word "Dealer"
// alone never match.
const DEALER_QUEUE_REPORT_RE =
  /\b(?:queued|queue|pending)\b[^\n.!?]{0,60}\bdealer\b|\bdealer\b[^\n.!?]{0,60}\b(?:queued|queue|pending)\b/i;

// Dealer run UUIDs are case-insensitive identities: the schema
// accepts upper- and lowercase hex, so every duplicate, queue
// membership and existing-link comparison normalizes case (the
// first reported spelling is the one kept in stored output).
const normDealerRun = (value) => (typeof value === 'string' ? value.toLowerCase() : value);

// Dealer run UUIDs reported by a summary-only queue report: only
// the UUIDs inside the sentence carrying the queue-report language
// (in reported order, deduped) count. UUIDs in other sentences —
// however near — are ordinary mentions and never become
// outstanding: a queue-report sentence that names no UUID reports
// no queue at all. No destination is inferred — these UUIDs carry
// no assignments and stay outstanding. A summary without
// queue-report language reports nothing.
export function summaryDealerQueueOf(result) {
  if (!isPlainRecord(result) || typeof result.summary !== 'string') return [];
  const summary = result.summary;
  const match = DEALER_QUEUE_REPORT_RE.exec(summary);
  if (!match) return [];
  const sentenceStart = (sep) => {
    let start = 0;
    let idx = summary.indexOf(sep);
    while (idx >= 0 && idx < match.index) {
      start = idx + sep.length;
      idx = summary.indexOf(sep, start);
    }
    return start;
  };
  let start = sentenceStart('\n');
  for (const sep of ['. ', '! ', '? ']) {
    const s = sentenceStart(sep);
    if (s > start && s <= match.index) start = s;
  }
  const rest = summary.slice(match.index);
  // The report window ends at the first sentence punctuation OR
  // newline, whichever comes first: a UUID on the next line is in
  // another sentence however that sentence later ends.
  const punctRel = rest.search(/[.!?](?:\s|$)/);
  const newlineRel = rest.indexOf('\n');
  let endRel = punctRel;
  if (newlineRel >= 0 && (endRel < 0 || newlineRel < endRel)) endRel = newlineRel;
  const end = endRel >= 0 ? match.index + endRel : summary.length;
  const window = summary.slice(start, end);
  const seenRuns = new Set();
  const fromWindow = [];
  for (const m of window.matchAll(DEALER_RUN_UUID_RE_G)) {
    const key = normDealerRun(m[0]);
    if (seenRuns.has(key)) continue;
    seenRuns.add(key);
    fromWindow.push(m[0]);
  }
  return fromWindow;
}

function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function validateDealerQueue(result) {
  const errors = [];
  if (!isPlainRecord(result) || !('dealer_queue' in result)) return errors;
  const queue = result.dealer_queue;
  if (!isPlainRecord(queue)) {
    return [['/dealer_queue', 'dealer_queue must be an object with queued and/or assignments']];
  }
  for (const key of Object.keys(queue)) {
    if (!['queued', 'assignments'].includes(key)) {
      errors.push([`/dealer_queue/${key}`, `dealer_queue field ${key} is not part of the dealer_queue shape`]);
    }
  }
  const queued = [];
  if (queue.queued != null) {
    if (!Array.isArray(queue.queued)) {
      errors.push(['/dealer_queue/queued', 'dealer_queue.queued must be a list of Dealer run UUIDs']);
    } else {
      const seen = new Set();
      queue.queued.forEach((run, i) => {
        if (typeof run !== 'string' || !DEALER_RUN_UUID_RE.test(run)) {
          errors.push([`/dealer_queue/queued/${i}`,
            `dealer_queue.queued entry ${i} must be a Dealer run UUID`]);
          return;
        }
        if (seen.has(normDealerRun(run))) {
          errors.push([`/dealer_queue/queued/${i}`,
            `dealer_queue.queued entry ${i} duplicates Dealer run ${run}`]);
          return;
        }
        seen.add(normDealerRun(run));
        queued.push(run);
      });
    }
  }
  if (queue.assignments != null) {
    if (!Array.isArray(queue.assignments)) {
      errors.push(['/dealer_queue/assignments', 'dealer_queue.assignments must be a list']);
    } else {
      const seenRuns = new Set();
      const seenObjectives = new Set();
      const queuedSet = new Set(queued.map(normDealerRun));
      queue.assignments.forEach((entry, i) => {
        if (!isPlainRecord(entry)) {
          errors.push([`/dealer_queue/assignments/${i}`,
            `dealer_queue.assignments entry ${i} must be an object with dealer_run and objective_id`]);
          return;
        }
        for (const key of Object.keys(entry)) {
          if (!['dealer_run', 'objective_id'].includes(key)) {
            errors.push([`/dealer_queue/assignments/${i}/${key}`,
              `dealer_queue.assignments entry ${i} field ${key} is not part of the assignment shape`]);
          }
        }
        const run = entry.dealer_run;
        if (typeof run !== 'string' || !DEALER_RUN_UUID_RE.test(run)) {
          errors.push([`/dealer_queue/assignments/${i}/dealer_run`,
            `dealer_queue.assignments entry ${i} dealer_run must be a Dealer run UUID`]);
        } else {
          if (seenRuns.has(normDealerRun(run))) {
            errors.push([`/dealer_queue/assignments/${i}/dealer_run`,
              `dealer_queue.assignments entry ${i} duplicates Dealer run ${run}`]);
          }
          seenRuns.add(normDealerRun(run));
          if (queue.queued != null && Array.isArray(queue.queued) && !queuedSet.has(normDealerRun(run))) {
            errors.push([`/dealer_queue/assignments/${i}/dealer_run`,
              `dealer_queue.assignments entry ${i} Dealer run ${run} is not in the reported queued list`]);
          }
        }
        const oid = entry.objective_id;
        if (typeof oid !== 'string' || !oid.trim()) {
          errors.push([`/dealer_queue/assignments/${i}/objective_id`,
            `dealer_queue.assignments entry ${i} needs an objective_id naming the waiting objective`]);
        } else {
          if (seenObjectives.has(oid)) {
            errors.push([`/dealer_queue/assignments/${i}/objective_id`,
              `dealer_queue.assignments entry ${i} duplicates objective ${oid}`]);
          }
          seenObjectives.add(oid);
        }
      });
    }
  }
  return errors;
}

// Normalized queue for a validated result: queued UUIDs in
// reported order (the structured `queued` list first, then any
// summary-only reported queue, then assignment-only runs in
// assignment order), plus the explicit assignments verbatim.
// Summary-reported UUIDs carry no assignments: they stay
// outstanding until a later result maps them.
export function dealerQueueOf(result) {
  const empty = { queued: [], assignments: [] };
  if (!isPlainRecord(result)) return empty;
  const queue = isPlainRecord(result.dealer_queue) ? result.dealer_queue : {};
  const queued = Array.isArray(queue.queued) ? [...queue.queued] : [];
  const queuedKeys = new Set(queued.map(normDealerRun));
  for (const run of summaryDealerQueueOf(result)) {
    if (!queuedKeys.has(normDealerRun(run))) {
      queued.push(run);
      queuedKeys.add(normDealerRun(run));
    }
  }
  const assignments = (Array.isArray(queue.assignments) ? queue.assignments : [])
    .filter((a) => isPlainRecord(a)
      && typeof a.dealer_run === 'string' && typeof a.objective_id === 'string')
    .map((a) => ({ dealer_run: a.dealer_run, objective_id: a.objective_id }));
  for (const a of assignments) {
    if (!queuedKeys.has(normDealerRun(a.dealer_run))) {
      queued.push(a.dealer_run);
      queuedKeys.add(normDealerRun(a.dealer_run));
    }
  }
  return { queued, assignments };
}

export function validateResultObject(result, expectedRun = null, expectedLedger = null) {
  const errors = [];
  if (Object.keys(RESULT_SCHEMA).length) {
    for (const e of RESULT_VALIDATOR.validate(result, RESULT_SCHEMA)) {
      errors.push([e.path || '/', e.message]);
    }
  }
  if (result !== null && typeof result === 'object' && !Array.isArray(result)) {
    if (expectedRun != null && result.run != null && result.run !== expectedRun) {
      errors.push(['/run', 'result run does not match the path run']);
    }
    if (expectedLedger != null && result.ledger != null
      && !ledgerMatchesObjective(result.ledger, expectedLedger)) {
      errors.push(['/ledger', "result ledger does not match the run's objective"]);
    }
    errors.push(...validateResultEntries(result));
  }
  const seen = new Set();
  const out = [];
  for (const item of errors) {
    const k = JSON.stringify(item);
    if (!seen.has(k)) {
      seen.add(k);
      out.push(item);
    }
  }
  return out;
}

function storedResultObj(repo, run) {
  const rec = run ? repo.getResult(run) : null;
  if (rec == null) return [null, null];
  let result = rec.result ?? null;
  if (result == null && rec.schema) result = rec;
  return [rec, result];
}

function runObjectiveId(repo, run) {
  for (const att of repo.projectionRows?.('attempts') ?? repo.listAttempts()) {
    if (att.run === run) return att.objective_id;
  }
  return null;
}

function resultLocked(repo, run) {
  for (const obj of repo.projectionRows?.('objectives') ?? repo.listObjectives()) {
    if ((obj.extra?.recorded_sources ?? []).includes(run)) return true;
  }
  return false;
}

// ---------- leftovers / scratch (NOT-1917) ----------
//
// Recording a result never creates objectives from its leftovers or
// from flagged scratch paths: those automatic children (995 in four
// days, most later canceled) are gone. The leader promotes a
// leftover selectively by creating an objective explicitly. What
// record keeps is the evidence: the stored result stays intact, and
// the record event, the recorded evidence lines and
// `extra.last_record` carry each leftover's readable title and
// reason plus the unkept scratch paths, so nothing is lost and no
// work is created. Every leftover entry is kept in that evidence,
// even when two entries share a proposed id (explicitly, or via
// the same title slug): proposed ids here are labels for the
// leader's selective promotion, not created objectives, so a
// collision must never drop an entry or its distinct reason.
// Validation is unchanged — a non-list `leftovers`
// or an unlinked leftover without a title still refuses the whole
// record — and a leftover naming an existing objective by `link`
// stays an explicit link (a Dealer assignment may still bind to it).

function parseLeftover(entry) {
  if (typeof entry === 'string') return { title: entry, id: null, link: null, reason: null };
  if (entry !== null && typeof entry === 'object' && !Array.isArray(entry)) {
    const title = entry.title || entry.text || entry.summary || entry.name;
    const pid = entry.id || entry.proposed_id;
    const reason = entry.reason ?? entry.why ?? entry.because ?? null;
    return { title, id: pid ?? null, link: entry.link ?? null, reason };
  }
  return { title: null, id: null, link: null, reason: null };
}

function keptPaths(result) {
  const kept = new Set();
  for (const item of (result?.kept ?? [])) {
    if (typeof item === 'string') kept.add(item);
    else if (item !== null && typeof item === 'object') {
      const p = item.path || item.file;
      if (p) kept.add(p);
    }
  }
  return kept;
}

function collectRecordLeftovers(obj, result, scratchPaths) {
  const entries = [];
  const leftovers = result?.leftovers ?? [];
  if (!Array.isArray(leftovers)) {
    throw err(422, 'result_invalid', 'leftovers must be a list', '/leftovers');
  }
  leftovers.forEach((entry, i) => {
    const parsed = parseLeftover(entry);
    const reason = parsed.reason != null && String(parsed.reason).trim()
      ? String(parsed.reason) : null;
    if (parsed.link) {
      entries.push({
        title: parsed.title ? String(parsed.title) : null,
        proposed_id: parsed.id ? String(parsed.id) : null,
        link: String(parsed.link),
        reason,
      });
      return;
    }
    const title = parsed.title;
    if (!title || !String(title).trim()) {
      throw err(422, 'result_invalid', `leftover ${i} needs a title`, `/leftovers/${i}/title`);
    }
    const cid = String(parsed.id || `${obj.id}-${slugify(title)}`);
    entries.push({ title: String(title), proposed_id: cid, link: null, reason });
  });
  const kept = keptPaths(result);
  const scratch = [];
  const seenPaths = new Set();
  for (const path of scratchPaths ?? []) {
    if (kept.has(path) || seenPaths.has(path)) continue;
    seenPaths.add(path);
    scratch.push(String(path));
  }
  return { entries, scratch };
}

// ---------- done-check grading (R50 / R51) ----------

function normalizeProbes(probes) {
  if (probes !== null && typeof probes === 'object' && !Array.isArray(probes)) {
    return [probes];
  }
  if (Array.isArray(probes)) {
    return probes.filter((p) => p !== null && typeof p === 'object' && !Array.isArray(p));
  }
  return [];
}

function probeValue(probes, ...keys) {
  for (const probe of normalizeProbes(probes)) {
    for (const key of keys) {
      if (Object.prototype.hasOwnProperty.call(probe, key)) return [true, probe[key]];
    }
  }
  return [false, null];
}

function truthy(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number' || typeof value === 'bigint') return value != 0; // noqa: loose numeric compare across int/float
  if (typeof value === 'string') {
    return ['true', 'yes', 'ok', 'pass', 'passed', 'exists']
      .includes(value.trim().toLowerCase());
  }
  return pyTruthy(value);
}

export function gradeDoneCheck(repo, obj, result, probes, source) {
  const tier = obj.done_tier || 'none';
  const dealerId = dealerIssueId(obj);
  if (dealerId) {
    const [hasMerge, detail] = mergeEvidence(repo, obj);
    return {
      state: hasMerge ? 'pass' : 'unmet', tier,
      detail: `dealer-linked from merge evidence alone: ${detail}`, source,
    };
  }
  if (tier === 'none') {
    return { state: 'missing', tier, detail: 'no done tier recorded', source };
  }
  if (tier === 'merged') {
    if (!obj.done_check) {
      return { state: 'missing', tier, detail: 'no done check recorded', source };
    }
    const [hasMerge, detail] = mergeEvidence(repo, obj);
    return { state: hasMerge ? 'pass' : 'unmet', tier, detail, source };
  }
  if (tier === 'verified') {
    if (result == null) {
      return { state: 'missing', tier, detail: 'no stored result to verify against', source };
    }
    const verified = Array.isArray(result.verified) ? result.verified : [];
    if (!verified.length) {
      return { state: 'unmet', tier, detail: 'result has no verified entries', source };
    }
    const ok = verified
      .filter((e) => e !== null && typeof e === 'object' && !Array.isArray(e))
      .every((e) => fieldOk(e.passes_now) && e.passes_now !== false);
    return {
      state: ok ? 'pass' : 'unmet', tier,
      detail: `${verified.length} verified entr${verified.length === 1 ? 'y' : 'ies'} pass now`,
      source,
    };
  }
  if (tier === 'owner') {
    const answers = repo.listObjectiveEvents(obj.id, 'answer')
      .map((e) => e.body)
      .filter((b) => typeof b === 'string' && b.trim());
    if (answers.length) {
      return {
        state: 'pass', tier,
        detail: `newest answer: ${answers[answers.length - 1].slice(0, 160)}`, source,
      };
    }
    return { state: 'unmet', tier, detail: 'no owner answer recorded', source };
  }
  if (tier === 'file') {
    let [found, value] = probeValue(probes, 'file_exists');
    if (!found) [found, value] = probeValue(probes, 'exists');
    if (!found) {
      return { state: 'ungraded', tier, detail: 'no file_exists probe supplied', source };
    }
    if (truthy(value)) {
      return { state: 'pass', tier, detail: 'probe file_exists', source };
    }
    if (value === false
      || (typeof value === 'string' && ['false', 'no', 'missing'].includes(value.trim().toLowerCase()))) {
      return { state: 'unmet', tier, detail: 'probe reports file missing', source };
    }
    return {
      state: 'invalid', tier,
      detail: `unusable file_exists probe value ${pyRepr(value)}`, source,
    };
  }
  if (tier === 'url') {
    let [found, value] = probeValue(probes, 'url_status');
    if (!found) [found, value] = probeValue(probes, 'status');
    if (!found) {
      return { state: 'ungraded', tier, detail: 'no url_status probe supplied', source };
    }
    let code = null;
    if (typeof value === 'number' && Number.isInteger(value) && typeof value !== 'boolean') {
      code = value;
    } else if (typeof value === 'bigint') {
      code = Number(value);
    } else if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
      code = Number.parseInt(value.trim(), 10);
    }
    if (code !== null) {
      return {
        state: code >= 200 && code < 400 ? 'pass' : 'unmet', tier,
        detail: `probe url_status ${code}`, source,
      };
    }
    if (typeof value === 'string'
      && ['ok', 'pass', 'passed'].includes(value.trim().toLowerCase())) {
      return { state: 'pass', tier, detail: 'probe url_status ok', source };
    }
    return {
      state: 'invalid', tier,
      detail: `unusable url_status probe value ${pyRepr(value)}`, source,
    };
  }
  return { state: 'invalid', tier, detail: `unknown done tier ${pyRepr(tier)}`, source };
}

// ---------- quest_close rows for GET /work (R36, NOT-1665) ----------

// A quest is stale when every non-held open member was last updated
// at least this many PT calendar days ago. Held (status 'hold')
// members neither contribute nor block: they are excluded from the
// age check entirely. The signal reads only the stored updated_at
// (top-level, or extra.updated_at for imported rows whose source
// date arrived through that field and was preserved in extra); an
// unknown or unparseable update suppresses stale, as does a fresh
// (< 7 days) one. check_by plays no part: a due check is not
// inactivity, and a future/absent check_by does not hide inactivity.
export const STALE_MIN_AGE_DAYS = 7;

export function objectiveLastUpdatedPTDate(obj) {
  const dates = [
    ptDateOfTimestamp(obj?.updated_at),
    ptDateOfTimestamp(obj?.extra?.updated_at),
  ].filter((d) => d != null);
  if (!dates.length) return null;
  return dates.reduce((a, b) => (b > a ? b : a));
}

export function isStaleByUpdatedAt(obj, today) {
  const todayDate = ptDateOfTimestamp(today);
  const updatedDate = objectiveLastUpdatedPTDate(obj);
  if (!todayDate || !updatedDate) return false;
  const days = (Date.parse(`${todayDate}T00:00:00Z`)
    - Date.parse(`${updatedDate}T00:00:00Z`)) / 86400000;
  return Number.isFinite(days) && days >= STALE_MIN_AGE_DAYS;
}

export function questCloseRows(repo, leader, today = '') {
  const rows = [];
  const objectives = repo.listObjectives(leader);
  for (const quest of repo.listQuests(leader)) {
    const qid = quest.id;
    if (!qid || qid === 'misc' || quest.state !== 'active') continue;
    const inQuest = objectives.filter((o) => o.quest === qid);
    const open = inQuest.filter((o) => !['done', 'canceled'].includes(o.status));
    const nonHeld = open.filter((o) => o.status !== 'hold');
    let reason;
    if (!open.length) reason = 'no_open';
    else if (nonHeld.length
      && nonHeld.every((o) => isStaleByUpdatedAt(o, today))) {
      reason = 'stale';
    } else if (open.every((o) => o.status === 'review')) reason = 'verification';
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

// ---------- handlers ----------

export function createSettleHandlers(repo, clock) {
  const appendEvent = (type, leader, entityId, body = {}) =>
    repo.appendEvent({ type, leader, entity_id: entityId, at: clock.nowIso(), body });
  const ptStamp = () => `${clock.nowIso().slice(0, 16).replace('T', ' ')} PT`;
  // Exact-line evidence dedupe, ignoring the minute stamp: a distinct
  // line that is merely a substring of an existing one (e.g. a shorter
  // leftover reason after a longer one sharing title/proposed id) must
  // not be suppressed, while a replayed record still dedupes exactly.
  const normalizedEvidenceLine = (line) =>
    String(line).replace(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2} PT /, '');
  const hasEvidenceLine = (repo, objectiveId, candidate) => {
    const wanted = normalizedEvidenceLine(candidate);
    return evidenceLines(repo, objectiveId, 'evidence')
      .some((l) => normalizedEvidenceLine(l) === wanted);
  };
  const asArray = (v) => (Array.isArray(v) ? v : []);

  function submitResult(ctx) {
    const run = ctx.params.run;
    const body = ctx.body ?? {};
    return repo.atomic(() => {
      if (resultLocked(repo, run)) {
        throw err(409, 'result_locked',
          'a verdict has been recorded for this run; its result is locked', 'run');
      }
      const expectedLedger = runObjectiveId(repo, run);
      const errors = validateResultObject(body, run, expectedLedger);
      if (errors.length) {
        const [field, message] = errors[0];
        throw err(422, 'result_invalid', message, field);
      }
      const token = ctx.token ?? {};
      let leader = token.leader ?? null;
      if (!leader && expectedLedger) {
        const obj = repo.getObjective(expectedLedger);
        leader = obj ? (obj.leader ?? null) : null;
      }
      const rec = {
        run, leader, result: structuredClone(body), received_at: clock.nowIso(),
      };
      const saved = repo.putResult(rec);
      saved.revision = repo.revision;
      appendEvent('run.result', leader, run, { status: body.status ?? null });
      return [201, clean(saved), {}];
    });
  }

  function getRunResult(ctx) {
    const [rec] = storedResultObj(repo, ctx.params.run);
    if (rec == null) {
      throw err(404, 'result_missing', `no stored result for run ${ctx.params.run}`, 'run');
    }
    return [200, clean(rec), {}];
  }

  // NOT-1887: a run-end may carry the run's own cost and token usage
  // (the Runner result event's `total_cost_usd` / `usage`). Cost is
  // stored verbatim — never derived from tokens — and a null/absent
  // cost stays unknown. Wrong shapes are refused before any write;
  // the HTTP layer's OpenAPI validation refuses the same shapes
  // first, this keeps direct handler calls equally strict.
  const USAGE_INT_FIELDS = [
    'input_tokens', 'output_tokens',
    'cache_read_input_tokens', 'cache_creation_input_tokens',
  ];
  function runEndCostFields(body) {
    const fields = {};
    if ('cost_usd' in body) {
      const raw = body.cost_usd;
      if (raw === null) {
        fields.cost_usd = null;
      } else {
        const value = raw instanceof Number ? raw.valueOf() : raw;
        const ok = (typeof value === 'number' && Number.isFinite(value) && value >= 0)
          || (typeof value === 'bigint' && value >= 0n);
        if (!ok) {
          throw err(422, 'validation_failed',
            'cost_usd must be a number >= 0 or null', 'cost_usd');
        }
        fields.cost_usd = Number(value);
      }
    }
    if ('usage' in body) {
      const usage = body.usage;
      if (usage === null || typeof usage !== 'object' || Array.isArray(usage)
        || usage instanceof Number) {
        throw err(422, 'validation_failed', 'usage must be an object', 'usage');
      }
      for (const key of USAGE_INT_FIELDS) {
        if (!(key in usage)) continue;
        const value = usage[key] instanceof Number ? usage[key].valueOf() : usage[key];
        const ok = (typeof value === 'number' && Number.isInteger(value) && value >= 0)
          || (typeof value === 'bigint' && value >= 0n);
        if (!ok) {
          throw err(422, 'validation_failed',
            `usage.${key} must be an integer >= 0`, `usage/${key}`);
        }
      }
      fields.usage = structuredClone(usage);
    }
    return fields;
  }

  // Write cost fields onto one attempt record. In the early-return
  // paths (replayed run-end, objective already done/canceled) only
  // fields the attempt does not carry yet are set — stored once —
  // and nothing else on the record changes.
  function applyCostFields(attRec, fields, { onlyIfAbsent = false } = {}) {
    let changed = false;
    for (const key of ['cost_usd', 'usage']) {
      if (!(key in fields)) continue;
      if (onlyIfAbsent && key in attRec) continue;
      if (key === 'usage') attRec.usage = structuredClone(fields.usage);
      else attRec.cost_usd = fields.cost_usd;
      changed = true;
    }
    return changed;
  }

  function runEnd(ctx) {
    return repo.atomic(() => {
      const obj = objectiveOr404(repo, ctx.params.id);
      const body = ctx.body ?? {};
      const run = body.run ?? null;
      const state = body.state ?? null;
      const costFields = runEndCostFields(body);
      const attempts = repo.listAttempts(obj.id).filter((a) => a.run === run);
      if (!attempts.length) {
        throw err(404, 'not_found',
          `run ${pyFmt(run)} is not linked to objective ${obj.id}`, 'run');
      }
      if (!TERMINAL_RUN_STATES.has(state)) {
        throw err(422, 'validation_failed',
          `run-end state ${pyRepr(state)} is not terminal`, 'state');
      }
      const existing = evidenceLines(repo, obj.id, 'evidence');
      if (existing.some((line) => line.includes(`run-end ${pyFmt(run)}:`))) {
        // NOT-1887: a replayed run-end still records the run's cost
        // on its attempts (once), and changes nothing else.
        for (const att of attempts) {
          const attRec = structuredClone(att);
          if (applyCostFields(attRec, costFields, { onlyIfAbsent: true })) {
            repo.upsertAttempt(attRec);
          }
        }
        return [200, clean(obj), {}];
      }
      if (['done', 'canceled'].includes(obj.status)) {
        // NOT-1887: same cost-only store on a closed objective.
        for (const att of attempts) {
          const attRec = structuredClone(att);
          if (applyCostFields(attRec, costFields, { onlyIfAbsent: true })) {
            repo.upsertAttempt(attRec);
          }
        }
        return [200, clean(obj), {}];
      }
      const flagged = asArray(body.scratch_flagged);
      const extra = structuredClone(obj.extra ?? {});
      const pending = [...(extra.pending_scratch ?? [])];
      pending.push({ run, paths: [...flagged] });
      extra.pending_scratch = pending;
      extra.last_run_end = {
        run, state, scratch_flagged: [...flagged], at: clock.nowIso(),
      };
      const rec = structuredClone(obj);
      rec.status = 'review';
      rec.waiting_on = 'none';
      rec.extra = extra;
      // NOT-1769: validate before the attempt/signal writes below —
      // a refusal must store nothing at all.
      validateMergedObjective(repo, rec, { previous: obj, touchedFields: ['status', 'waiting_on'] });
      for (const att of attempts) {
        const attRec = structuredClone(att);
        attRec.state = ATTEMPT_STATES.has(state) ? state : 'complete';
        attRec.updated_at = clock.nowIso();
        applyCostFields(attRec, costFields);
        repo.upsertAttempt(attRec);
      }
      const existingSig = run ? repo.getSignal('run', run) : null;
      const sigBody = { ...structuredClone(existingSig?.body ?? {}) };
      sigBody.state = state;
      if (existingSig) {
        const sigRec = structuredClone(existingSig);
        sigRec.body = sigBody;
        sigRec.observed_at = clock.nowIso();
        repo.putSignal(sigRec);
      } else if (run) {
        repo.putSignal({
          kind: 'run', key: run, leader: obj.leader ?? null,
          body: sigBody, observed_at: clock.nowIso(), version: 1, extra: {},
        });
      }
      const saved = commitObjectiveWrite(repo, rec, obj, { touchedFields: ['status', 'waiting_on'] });
      const node = body.node || body.host || body.worker;
      let line = `${ptStamp()} run-end ${pyFmt(run)}: ${state}`;
      if (state === 'lost') line += node ? ` (lost on ${node})` : ' (lost)';
      appendEvidence(repo, clock, obj, line);
      releaseRunClaims(repo, { objectiveId: obj.id, run });
      appendEvent('objective.run_end', obj.leader ?? null, obj.id, { run, state });
      return [200, clean(saved), {}];
    });
  }

  // Grade one interrupted attempt against the objective's existing
  // done check, without a successful run result (NOT-1678). Keyed by
  // objective + attempt; reuses gradeDoneCheck (so Dealer-linked
  // objectives are graded from merge evidence alone, never from
  // probes or a result). A pass closes the objective done; any
  // other grade lands in review with an explicit review reason.
  // The grade is durable exactly once per attempt: replaying
  // returns the stored grade (replayed) with no new evidence, no
  // new attempt and no further status change. On an open objective
  // the latest-attempt check runs first, so a superseded attempt is
  // refused 409 not_latest_attempt — never a replay of its stored
  // grade — and mutates nothing; on a done/canceled objective the
  // closed 422 (field status) precedes it (NOT-1930).
  function gradeInterruptedAttempt(ctx) {
    return repo.atomic(() => {
      const obj = objectiveOr404(repo, ctx.params.id);
      const leader = ctx.params.l ?? null;
      if (leader && obj.leader !== leader) {
        throw err(404, 'not_found', `objective ${obj.id} not found`, 'id');
      }
      const aid = ctx.params.aid ?? null;
      const attempt = aid ? repo.getAttempt(aid) : null;
      if (attempt == null || attempt.objective_id !== obj.id
        || (leader && attempt.leader !== leader)) {
        throw err(404, 'not_found', `attempt ${pyFmt(aid)} not found`, 'aid');
      }
      const attempts = repo.listAttempts(obj.id);
      const isLatest = attempts.length > 0 && attempts[attempts.length - 1].id === aid;
      const priorGrades = obj.extra?.interrupted_grades ?? {};
      const priorGrade = Object.hasOwn(priorGrades, aid) ? priorGrades[aid] : null;
      // A stored grade for the still-latest attempt replays first
      // (NOT-1678) — including when that grade itself closed the
      // objective done. Otherwise (NOT-1930) the closed guard
      // precedes the latest-attempt and attempt-state checks:
      // grading any other attempt of a done/canceled objective is
      // the closed 422 (field status), never a 409
      // not_latest_attempt for a superseded attempt, and mutates
      // nothing. On an open objective the latest check still runs
      // before any superseded replay (NOT-1678).
      if (isLatest && priorGrade !== null) {
        const out = structuredClone(priorGrade);
        out.replayed = true;
        return [200, out, {}];
      }
      if (['done', 'canceled'].includes(obj.status)) {
        throw err(422, 'validation_failed', `objective is ${pyFmt(obj.status)}`, 'status');
      }
      if (!isLatest) {
        throw err(409, 'not_latest_attempt',
          `attempt ${aid} is not the latest attempt of ${obj.id}`, 'aid');
      }
      if (priorGrade !== null) {
        const out = structuredClone(priorGrade);
        out.replayed = true;
        return [200, out, {}];
      }
      const state = attempt.state ?? null;
      if (!INTERRUPTED_ATTEMPT_STATES.has(state)) {
        throw err(422, 'validation_failed',
          `attempt ${aid} is ${pyFmt(state)}; interrupted grading needs `
          + 'an accepted, uncertain, failed or complete attempt', 'state');
      }
      const body = ctx.body ?? {};
      const probes = body.probes ?? [];
      const run = attempt.run ?? null;
      const source = run ?? aid;
      const [, storedResult] = storedResultObj(repo, run);
      let result = storedResult;
      if (result !== null && typeof result === 'object' && !Array.isArray(result)
        && result.ledger != null && result.ledger !== obj.id) {
        result = null; // another objective's result never passes this one
      }
      if (dealerIssueId(obj) !== null) {
        result = null; // Dealer-linked: merge evidence alone (R51)
      }
      const grade = gradeDoneCheck(repo, obj, result, ctx.typedBody?.probes ?? probes, source);

      const extraAtt = attempt.extra ?? {};
      const capped = Boolean(extraAtt.capped || extraAtt.cap_reason);
      const context = `interrupted attempt ${aid} (${state}${capped ? ', capped' : ''}): ${grade.detail}`;
      const passed = grade.state === 'pass';
      const outcome = passed ? 'done' : 'review';
      const reviewReason = passed ? null : context;
      const line = `${ptStamp()} interrupted done check ${grade.state} (${grade.tier}): `
        + `attempt ${aid} source ${pyFmt(source)}: ${passed ? grade.detail : reviewReason}`;
      const record = {
        objective_id: obj.id, attempt_id: aid, run,
        source, outcome, status: outcome,
        grade: structuredClone(grade),
        done_check_grade: structuredClone(grade),
        review_reason: reviewReason, evidence: line,
        graded_at: clock.nowIso(), replayed: false,
      };

      const rec = structuredClone(obj);
      const newExtra = structuredClone(rec.extra ?? {});
      const grades = { ...(newExtra.interrupted_grades ?? {}) };
      Object.defineProperty(grades, String(aid), {
        value: structuredClone(record), enumerable: true, configurable: true, writable: true,
      });
      newExtra.interrupted_grades = grades;
      newExtra.last_interrupted_grade = structuredClone(record);
      rec.status = outcome;
      rec.waiting_on = 'none';
      rec.extra = newExtra;
      const savedGrade = commitObjectiveWrite(repo, rec, obj, { touchedFields: ['status', 'waiting_on'] });
      const already = evidenceLines(repo, obj.id, 'evidence')
        .some((l) => l.includes('interrupted done check ') && l.includes(`attempt ${aid}`));
      if (!already) appendEvidence(repo, clock, obj, line);
      if (run) releaseRunClaims(repo, { objectiveId: obj.id, run });
      else releaseRunClaims(repo, { objectiveId: obj.id, run: null });
      appendEvent('objective.interrupted_grade', obj.leader ?? null, obj.id,
        { attempt_id: aid, outcome, grade_state: grade.state });
      const gradeOut = structuredClone(record);
      // NOT-1927: a kept ask under the settled waiting_on none (or
      // any other wait/merged problem) warns by name here instead
      // of refusing the grade.
      if (Array.isArray(savedGrade?.warnings) && savedGrade.warnings.length) {
        gradeOut.warnings = [...savedGrade.warnings];
      }
      return [200, gradeOut, {}];
    });
  }

  function recordObjective(ctx) {
    const token = ctx.token ?? {};
    return repo.atomic(() => {
      const obj = objectiveOr404(repo, ctx.params.id);
      // HF-1: settlement compares the stored ledger against the
      // authorized Objective in the leader path only; an Objective of
      // another leader is a plain 404 in this namespace.
      if (ctx.params.l && obj.leader !== ctx.params.l) {
        throw err(404, 'not_found', 'objective not found', 'id');
      }
      const body = ctx.body ?? {};
      const source = body.source ?? null;
      const statusReq = body.status ?? null;
      const waitingReq = body.waiting_on ?? null;
      const askReq = 'ask' in body ? (body.ask ?? null) : null;
      const probes = body.probes ?? [];

      const dealerId = dealerIssueId(obj);
      const dealerLinked = dealerId !== null;

      // NOT-1930 (quest-model rule 6, "Done stays done"): settlement
      // never moves a closed objective. A late or lost run end, a
      // repeated record, an older-run replay after a newer attempt
      // exists, or a newer attempt's failed outcome arriving after a
      // done/canceled close returns the objective unchanged — no
      // status, waiting, evidence, event, version or close-metadata
      // (extra.last_record) write — mirroring the runEnd closed guard
      // above. This check precedes the not_latest_run refusal below:
      // on a closed objective an older source is a no-op, not a 409.
      // Only an explicit authorized reopen (updateObjective status
      // patch) restores closed work to settlement. The response
      // echoes the closing record: recorded_source, leftovers and
      // scratch_flagged come from extra.last_record, and no new
      // objective.recorded event is written.
      if (['done', 'canceled'].includes(obj.status)) {
        const closedLast = isPlainRecord(obj.extra?.last_record) ? obj.extra.last_record : {};
        const out = clean(obj);
        out.recorded_source = closedLast.source ?? null;
        out.children = [];
        out.created_children = [];
        out.leftovers = structuredClone(closedLast.leftovers ?? []);
        out.scratch_flagged = [...(closedLast.scratch_flagged ?? [])];
        // Echo the closing queue without reapplying its child bindings.
        const queue = obj.extra?.dealer_queue;
        if (isPlainRecord(queue) && queue.source === out.recorded_source
            && Array.isArray(queue.outstanding)) {
          out.dealer_queue = structuredClone(queue);
          out.dealer_outstanding = [...queue.outstanding];
        }
        return [200, out, {}];
      }

      const attempts = repo.listAttempts(obj.id);
      const linkedRuns = attempts.map((a) => a.run).filter(Boolean);
      const [storedRec, storedResult] = storedResultObj(repo, source);
      let result = storedResult;
      const signalRun = source ? repo.getSignal('run', source) : null;
      const claimRun = repo.listClaims()
        .some((c) => c.run === source && c.objective_id === obj.id);
      const isRunSource = Boolean(
        linkedRuns.includes(source) || storedRec != null || signalRun || claimRun,
      );
      const latestRun = linkedRuns.length ? linkedRuns[linkedRuns.length - 1] : null;
      if (isRunSource && linkedRuns.length && latestRun !== source) {
        throw err(409, 'not_latest_run',
          `source ${pyFmt(source)} is not the latest run of ${obj.id}`, 'source');
      }

      if (dealerLinked) result = null;

      let finalStatus;
      if (statusReq) {
        finalStatus = statusReq;
      } else if (isRunSource && result != null
        && typeof result === 'object' && !Array.isArray(result)) {
        const outcome = result.outcome;
        if (outcome in OUTCOME_TO_STATUS) finalStatus = OUTCOME_TO_STATUS[outcome];
        else if (result.status === 'complete') finalStatus = 'done';
        else if (['failed', 'uncertain'].includes(result.status)) finalStatus = 'review';
        else finalStatus = obj.status ?? null;
      } else {
        finalStatus = obj.status ?? null;
      }

      if (finalStatus === 'done' && isRunSource && !dealerLinked && storedRec == null) {
        throw err(422, 'result_missing', `no stored result for run ${pyFmt(source)}`, 'source');
      }

      if (isRunSource && result != null && !dealerLinked
        && typeof result === 'object' && !Array.isArray(result)) {
        const errors = [];
        if (result.run != null && result.run !== source) {
          errors.push(['/run', 'stored result run does not match the source run']);
        }
        if (result.ledger != null && !ledgerMatchesObjective(result.ledger, obj.id)) {
          errors.push(['/ledger', 'stored result ledger does not match this objective']);
        }
        const entryErrors = validateResultEntries(result);
        errors.push(...entryErrors.filter(([f]) => f !== '/outcome'));
        errors.push(...entryErrors.filter(([f]) => f === '/outcome'));
        if (errors.length) {
          const [field, message] = errors[0];
          throw err(422, 'result_invalid', message, field);
        }
      }

      if (dealerLinked && finalStatus === 'done') {
        let [hasMerge, detail] = mergeEvidence(repo, obj);
        if (!hasMerge && typeof body.summary === 'string'
          && body.summary.toLowerCase().includes('merg')) {
          hasMerge = true;
          detail = 'record summary states the merge';
        }
        if (!hasMerge) {
          throw err(422, 'merged_check_unresolvable',
            `dealer-linked objective may not record done without merge evidence: ${detail}`,
            'source');
        }
      }

      let finalWaiting;
      if (waitingReq) finalWaiting = waitingReq;
      else if (askReq) finalWaiting = 'owner';
      else finalWaiting = obj.waiting_on || 'none';
      if (askReq) finalWaiting = 'owner';
      // NOT-1927: waiting_on owner with no concrete ask records
      // as-is and warns `ask_required` (below, from the merged-row
      // validation) instead of refusing the record. The run-source
      // override next still settles the wait to none when the
      // record itself names no wait.
      if (isRunSource && !dealerLinked && !askReq && !waitingReq) {
        finalWaiting = 'none';
      }

      let summary;
      if (isRunSource && result != null
        && typeof result === 'object' && !Array.isArray(result)) {
        summary = result.summary || `recorded ${finalStatus}`;
      } else if (body.summary) summary = body.summary;
      else if (dealerLinked) summary = `dealer ${pyFmt(source)} recorded ${finalStatus}`;
      else summary = `recorded ${finalStatus}`;

      const extraIn = structuredClone(obj.extra ?? {});
      const scratchPaths = [];
      for (const pending of extraIn.pending_scratch ?? []) {
        scratchPaths.push(...asArray(pending?.paths));
      }
      scratchPaths.push(...asArray(body.scratch_flagged));
      const effectiveResult = isRunSource && !dealerLinked ? result : null;
      const childLabel = sessionLabelOf(body, token);
      // NOT-1917: collect (and validate) the result's leftovers and
      // the unkept scratch paths for the record event/evidence only.
      // Recording creates no objectives from them; the leader
      // promotes selectively by creating an objective explicitly.
      // NOT-1919 routing still applies to such promoted objectives:
      // workLeadOf resolves a nonempty Quest lead ahead of any
      // Objective lead across work reads and attempt routing.
      const { entries: leftoverEntries, scratch: unkeptScratch } =
        collectRecordLeftovers(obj, effectiveResult, scratchPaths);

      // NOT-1774 dealer queue: resolve every explicit assignment
      // BEFORE any write, against existing objectives only (NOT-1917:
      // there are no planned settlement children any more, so an
      // assignment naming a not-yet-created leftover id is dangling
      // and refuses). A missing, closed,
      // cross-leader, already-differently-linked or
      // duplicate-linked target refuses the whole record inside
      // the atomic transaction — nothing partially settles. An
      // assignment target must be an existing objective named by a
      // leftover `link` of this result or an existing linked child
      // of the recorded parent; binding an unrelated
      // objective refuses the whole record too.
      const currentDealerQueue = effectiveResult
        ? dealerQueueOf(effectiveResult)
        : { queued: [], assignments: [] };
      const persistedDealerQueue = isPlainRecord(obj.extra?.dealer_queue)
        ? obj.extra.dealer_queue : null;
      const dealerUuids = (values) => {
        const seen = new Set();
        const out = [];
        for (const v of (Array.isArray(values) ? values : [])) {
          if (typeof v !== 'string' || !DEALER_RUN_UUID_RE.test(v)) continue;
          const key = normDealerRun(v);
          if (seen.has(key)) continue;
          seen.add(key);
          out.push(v);
        }
        return out;
      };
      // Outstanding UUIDs persisted by an earlier settlement of
      // this parent, minus any now resolved to an open tracker for
      // THIS parent. A persisted UUID resolves only when an open
      // (non-terminal) objective carrying that dealer_issue link is
      // (a) a linked child of this parent, or (b) the target of a
      // persisted assignment for that run on this parent. A link on
      // an unrelated objective, or on any closed objective, resolves
      // nothing: those passes still have no corresponding open
      // tracker for this parent. They block terminal settlement
      // until mapped — including on a later record whose source
      // carries no stored result reporting the queue again.
      const persistedAssignments = (Array.isArray(persistedDealerQueue?.assignments)
        ? persistedDealerQueue.assignments : [])
        .filter((a) => isPlainRecord(a)
          && typeof a.dealer_run === 'string' && DEALER_RUN_UUID_RE.test(a.dealer_run)
          && typeof a.objective_id === 'string')
        .map((a) => ({ dealer_run: a.dealer_run, objective_id: a.objective_id }));
      const resolvedPersistedRuns = new Set();
      for (const other of repo.listObjectives()) {
        if (['done', 'canceled'].includes(other.status)) continue;
        const linked = dealerIssueId(other);
        if (!linked) continue;
        const isLinkedChild = other.parent === obj.id;
        const isPersistedAssignmentTarget = persistedAssignments.some(
          (a) => a.objective_id === other.id
            && a.dealer_run.toLowerCase() === String(linked).toLowerCase(),
        );
        if (isLinkedChild || isPersistedAssignmentTarget) {
          resolvedPersistedRuns.add(String(linked).toLowerCase());
        }
      }
      const persistedOutstandingUnresolved = dealerUuids(persistedDealerQueue?.outstanding)
        .filter((run) => !resolvedPersistedRuns.has(run.toLowerCase()));
      // NOT-1947: ask whether each still-outstanding persisted
      // Dealer issue has finished, from the dealer-issue signals
      // already stored. A finished UUID drops out of outstanding
      // (recorded with a finished reason below) so the requested
      // status can apply; a live or signal-less UUID blocks an
      // explicit done/canceled request with a named 409 that
      // stores nothing — never a silent 200 that leaves the
      // parent waiting/other. Records asking for no closing
      // status keep the current waiting behavior unchanged.
      const persistedDispositions = persistedOutstandingUnresolved
        .map((run) => persistedDealerRunDisposition(repo, run));
      const finishedPersistedRuns = persistedDispositions.filter((d) => d.finished);
      const blockingPersistedRuns = persistedDispositions.filter((d) => !d.finished);
      const persistedOutstanding = persistedOutstandingUnresolved
        .filter((run) => !finishedPersistedRuns
          .some((d) => normDealerRun(d.run) === normDealerRun(run)));
      if (['done', 'canceled'].includes(statusReq) && blockingPersistedRuns.length) {
        const parts = blockingPersistedRuns.map((d) => (d.why === 'live'
          ? `${d.run} (live${d.state ? `: ${d.state}` : ''})`
          : `${d.run} (no Dealer signal)`));
        throw err(409, 'dealer_issue_outstanding',
          `cannot record ${statusReq} while persisted Dealer issue(s) are outstanding: ${parts.join(', ')}`,
          'status');
      }
      let dealerQueue = { queued: [], assignments: [] };
      let dealerAssignmentsToBind = [];
      let hasDealerQueue = false;
      let dealerOutstanding = [];
      if (currentDealerQueue.queued.length > 0) {
        hasDealerQueue = true;
        dealerQueue = currentDealerQueue;
        dealerAssignmentsToBind = currentDealerQueue.assignments;
        const linkedLeftoverIds = new Set();
        if (effectiveResult && Array.isArray(effectiveResult.leftovers)) {
          for (const entry of effectiveResult.leftovers) {
            const parsed = parseLeftover(entry);
            if (parsed.link) linkedLeftoverIds.add(String(parsed.link));
          }
        }
        const assignedRuns = new Set();
        dealerQueue.assignments.forEach((assignment, i) => {
          const field = `/dealer_queue/assignments/${i}/objective_id`;
          const targetId = assignment.objective_id;
          assignedRuns.add(normDealerRun(assignment.dealer_run));
          if (targetId === obj.id) {
            throw err(422, 'result_invalid',
              `dealer_queue.assignments entry ${i} must not name the recorded parent`, field);
          }
          const existing = repo.getObjective(targetId);
          if (existing == null) {
            throw err(422, 'result_invalid',
              `dealer_queue.assignments entry ${i} objective ${targetId} does not resolve `
              + 'to an existing objective', field);
          }
          const isLinkedLeftover = linkedLeftoverIds.has(targetId);
          const isLinkedChild = existing.parent === obj.id;
          if (!isLinkedLeftover && !isLinkedChild) {
            throw err(422, 'result_invalid',
              `dealer_queue.assignments entry ${i} objective ${targetId} is not a leftover `
              + `of this result or a linked child of ${obj.id}`, field);
          }
          if (existing != null) {
            if (obj.leader && existing.leader && existing.leader !== obj.leader) {
              throw err(422, 'result_invalid',
                `dealer_queue.assignments entry ${i} objective ${targetId} belongs to another leader`, field);
            }
            if (['done', 'canceled'].includes(existing.status)) {
              throw err(422, 'result_invalid',
                `dealer_queue.assignments entry ${i} objective ${targetId} is ${existing.status}; `
                + 'a queued Dealer run needs an open waiting objective', field);
            }
            const currentLink = dealerIssueId(existing);
            if (currentLink && normDealerRun(currentLink) !== normDealerRun(assignment.dealer_run)) {
              throw err(422, 'result_invalid',
                `dealer_queue.assignments entry ${i} objective ${targetId} already carries `
                + `dealer link ${currentLink}`, field);
            }
          }
          for (const other of repo.listObjectives()) {
            if (other.id !== targetId
              && normDealerRun(dealerIssueId(other)) === normDealerRun(assignment.dealer_run)) {
              throw err(422, 'result_invalid',
                `Dealer run ${assignment.dealer_run} is already linked to objective ${other.id}`, field);
            }
          }
        });
        dealerOutstanding = dealerQueue.queued.filter(
          (run) => !assignedRuns.has(normDealerRun(run)),
        );
        // NOT-1947: a close recorded from the original stored
        // result re-reports the persisted queue in queued, so a
        // finished persisted UUID must drop out here too — not
        // only from persistedOutstanding above — or the queue
        // branch below would put it back in dealerOutstanding
        // and silently downgrade the requested close to waiting.
        dealerOutstanding = dealerOutstanding.filter(
          (run) => !finishedPersistedRuns
            .some((d) => normDealerRun(d.run) === normDealerRun(run)),
        );
        for (const run of persistedOutstanding) {
          const key = normDealerRun(run);
          if (!assignedRuns.has(key)
            && !dealerOutstanding.some((r) => normDealerRun(r) === key)) {
            dealerOutstanding.push(run);
            if (!dealerQueue.queued.some((r) => normDealerRun(r) === key)) {
              dealerQueue.queued.push(run);
            }
          }
        }
      } else if (persistedOutstanding.length) {
        // Later record without a stored result reporting the
        // queue (or with a result reporting none): the persisted
        // outstanding IDs and their reconciliation reason carry
        // over until mapped. No assignments are (re)bound here —
        // bindings were applied by the record that reported them.
        hasDealerQueue = true;
        const queued = dealerUuids(persistedDealerQueue.queued);
        const queuedKeys = new Set(queued.map(normDealerRun));
        for (const run of persistedOutstanding) {
          if (!queuedKeys.has(normDealerRun(run))) {
            queued.push(run);
            queuedKeys.add(normDealerRun(run));
          }
        }
        dealerQueue = {
          queued,
          assignments: persistedAssignments,
        };
        dealerOutstanding = [...persistedOutstanding];
      } else if (finishedPersistedRuns.length) {
        // NOT-1947: every persisted outstanding UUID finished
        // (and no current queue was reported): persist the queue
        // with the finished UUIDs dropped from outstanding, so
        // the stored reason and the response say they finished
        // instead of the stale unmapped record carrying over.
        hasDealerQueue = true;
        dealerQueue = {
          queued: dealerUuids(persistedDealerQueue.queued),
          assignments: persistedAssignments,
        };
        dealerOutstanding = [];
      }
      if (dealerOutstanding.length) {
        // Reported queue without a complete mapping: the parent
        // stays open carrying every outstanding ID until it is
        // mapped. No terminal status settles — a done outcome
        // waits, and an explicit canceled (or done) request
        // waits instead of closing. An explicit owner ask still
        // wins the wait reason. (NOT-1947: an explicit close
        // against a persisted outstanding UUID never reaches
        // here — it was refused 409 above, or the UUID finished
        // and dropped out of outstanding.)
        if (['done', 'canceled'].includes(finalStatus)) finalStatus = 'waiting';
        if (!askReq && waitingReq !== 'owner') finalWaiting = 'other';
      }
      // Finished persisted UUIDs actually dropped by this record
      // (removed from persisted outstanding above, and from a
      // re-reported current queue in the queued branch).
      const droppedFinishedRuns = finishedPersistedRuns.filter(
        (d) => !dealerOutstanding.some((r) => normDealerRun(r) === normDealerRun(d.run)),
      );

      let grade = null;
      let warning = null;
      if (finalStatus === 'done') {
        // Python grades 200.0 as an invalid status even though JSON.parse yields 200.
        grade = gradeDoneCheck(repo, obj, effectiveResult, ctx.typedBody?.probes ?? probes, source);
        // NOT-1905: a done close is never refused because of its
        // done check. Every grade closes and is stored as before;
        // the response instead warns plainly — "checked and false"
        // for a graded unmet check, "not checked: <why>" when the
        // check could not be graded (ungraded/invalid/missing).
        // A pass carries no warning, and Dealer-linked closes are
        // unchanged (their merge-evidence gate above already ran).
        if (!dealerLinked && grade.state === 'unmet') {
          warning = `done check checked and false (${grade.tier}): ${grade.detail}`;
        } else if (!dealerLinked
          && ['ungraded', 'invalid', 'missing'].includes(grade.state)) {
          warning = `done check not checked: (${grade.tier}) ${grade.detail}`;
        }
      }

      // Build and validate the recorded row before any write
      // (NOT-1769): a refusal must store nothing at all.
      // The commit below revalidates at the original write point.
      const current = repo.getObjective(obj.id) ?? obj;
      const extra = structuredClone(current.extra ?? {});
      const recorded = [...(extra.recorded_sources ?? [])];
      if (!recorded.includes(source)) recorded.push(source);
      extra.recorded_sources = recorded;
      extra.last_record = {
        source, status: finalStatus, waiting_on: finalWaiting,
        probes: structuredClone(probes),
        leftovers: structuredClone(leftoverEntries),
        scratch_flagged: [...unkeptScratch],
      };
      if (grade !== null) {
        const grades = { ...(extra.done_grades ?? {}) };
        Object.defineProperty(grades, String(source), {
          value: structuredClone(grade), enumerable: true, configurable: true, writable: true,
        });
        extra.done_grades = grades;
      }
      if (hasDealerQueue) {
        const queueReasons = [];
        if (dealerOutstanding.length) {
          queueReasons.push('dealer_queue_unmapped: queued Dealer run(s) have no objective assignment; '
            + 'the parent stays open until each outstanding UUID is mapped to a waiting objective');
        }
        if (droppedFinishedRuns.length) {
          queueReasons.push('dealer issue(s) finished and were dropped from outstanding: '
            + droppedFinishedRuns.map((d) => `${d.run} (${d.state || 'finished'})`).join(', '));
        }
        extra.dealer_queue = {
          source,
          queued: [...dealerQueue.queued],
          assignments: dealerQueue.assignments.map((a) => ({
            dealer_run: a.dealer_run, objective_id: a.objective_id,
          })),
          outstanding: [...dealerOutstanding],
          reason: queueReasons.length ? queueReasons.join(' ') : null,
          at: clock.nowIso(),
        };
      }
      const pendingLeft = (extra.pending_scratch ?? [])
        .filter((p) => !(isRunSource && p?.run === source));
      if (pendingLeft.length) extra.pending_scratch = pendingLeft;
      else if ('pending_scratch' in extra) extra.pending_scratch = [];

      const rec = structuredClone(current);
      rec.status = finalStatus;
      rec.waiting_on = finalWaiting;
      const touchedFields = ['status', 'waiting_on'];
      if (hasDealerQueue && dealerOutstanding.length && finalWaiting === 'other' && !rec.check_by) {
        rec.check_by = clock.todayIso();
        touchedFields.push('check_by');
      }
      if (askReq) {
        rec.ask = askReq;
        rec.asked_at = clock.nowIso();
        rec.reported = true;
        touchedFields.push('ask', 'asked_at');
      } else if ('ask' in body && askReq == null && waitingReq !== 'owner') {
        rec.ask = null;
        touchedFields.push('ask');
      }
      rec.extra = extra;
      validateMergedObjective(repo, rec, { previous: current, touchedFields });

      // Validate every Dealer binding before the first write
      // (NOT-1917: record creates no children, so bindings can only
      // target pre-existing objectives — resolved above).
      const bindings = [];
      const bindingFields = ['status', 'waiting_on', 'check_by'];
      // NOT-1774: bind each assigned queued Dealer run to its
      // target through the structured dealer_issue link and make
      // the target the open waiting tracker for that pass. Only
      // the link/status move on a pre-existing target — its
      // ownership (lead/session/raised_in) is preserved. An
      // identical replay binding is left untouched.
      if (dealerAssignmentsToBind.length) {
        for (const assignment of dealerAssignmentsToBind) {
          const target = repo.getObjective(assignment.objective_id);
          const rec = structuredClone(target);
          rec.dealer_issue = assignment.dealer_run;
          rec.status = 'waiting';
          rec.waiting_on = 'other';
          if (!rec.check_by) rec.check_by = clock.todayIso();
          if (normDealerRun(target.dealer_issue) !== normDealerRun(rec.dealer_issue)
            || target.status !== rec.status
            || target.waiting_on !== rec.waiting_on || target.check_by !== rec.check_by) {
            validateMergedObjective(repo, rec, { previous: target, touchedFields: bindingFields });
            bindings.push({ rec, target });
          }
        }
      }
      for (const binding of bindings) {
        commitObjectiveWrite(repo, binding.rec, binding.target, { touchedFields: bindingFields });
      }
      const saved = commitObjectiveWrite(repo, rec, current, { touchedFields });

      const core = `automated ${pyFmt(source)}: ${summary}`;
      if (!evidenceLines(repo, obj.id, 'evidence').some((l) => l.includes(core))) {
        appendEvidence(repo, clock, obj, `${ptStamp()} ${core}`);
      }
      // NOT-1917: leftovers and unkept scratch stay readable evidence
      // on the objective (the leader promotes selectively) and create
      // no objectives. Lines dedupe by exact normalized line across a
      // replayed record, so distinct substring reasons both survive.
      for (const entry of leftoverEntries) {
        const label = entry.title ?? entry.link;
        const line = `${ptStamp()} leftover not created: ${label}`
          + (entry.link ? ` (link ${entry.link})` : ` (proposed id ${entry.proposed_id})`)
          + (entry.reason ? ` — ${entry.reason}` : '');
        if (!hasEvidenceLine(repo, obj.id, line)) {
          appendEvidence(repo, clock, obj, line);
        }
      }
      for (const path of unkeptScratch) {
        const line = `${ptStamp()} scratch leftover not created: ${path}`;
        if (!hasEvidenceLine(repo, obj.id, line)) {
          appendEvidence(repo, clock, obj, line);
        }
      }
      if (hasDealerQueue && dealerOutstanding.length) {
        const recon = 'dealer queue reconciliation (dealer_queue_unmapped): '
          + `${dealerOutstanding.length} queued Dealer run(s) outstanding without an objective mapping: `
          + `${dealerOutstanding.join(', ')}; parent stays open until mapped`;
        if (!evidenceLines(repo, obj.id, 'evidence').some((l) => l.includes(recon))) {
          appendEvidence(repo, clock, obj, `${ptStamp()} ${recon}`);
        }
      }
      if (hasDealerQueue && droppedFinishedRuns.length) {
        const dropped = 'dealer queue reconciliation (dealer_issue_finished): '
          + 'Dealer run(s) finished and were dropped from outstanding: '
          + droppedFinishedRuns.map((d) => `${d.run} (${d.state || 'finished'})`).join(', ');
        if (!evidenceLines(repo, obj.id, 'evidence').some((l) => l.includes(dropped))) {
          appendEvidence(repo, clock, obj, `${ptStamp()} ${dropped}`);
        }
      }

      if (grade !== null && !dealerLinked) {
        const tag = `source ${pyFmt(source)}`;
        const already = evidenceLines(repo, obj.id, 'evidence')
          .some((l) => l.startsWith('done check ') && l.includes(tag));
        if (!already) {
          appendEvidence(repo, clock, obj,
            `done check ${grade.state} (${grade.tier}): source ${pyFmt(source)}: ${grade.detail}`);
        }
      }

      if (['done', 'canceled'].includes(finalStatus)) {
        if (isRunSource) releaseRunClaims(repo, { objectiveId: obj.id, run: source });
        else releaseRunClaims(repo, { objectiveId: obj.id, run: null });
      }

      appendEvent('objective.recorded', obj.leader ?? null, obj.id,
        {
          source, status: finalStatus,
          leftovers: structuredClone(leftoverEntries),
          scratch_flagged: [...unkeptScratch],
        });

      // NOT-1689: main recording a pending source (run end, Dealer
      // return, stall) under the empty/ended-lead fallback logs the
      // takeover in Quest history once, without relabeling the Quest.
      // Replays dedupe on the same (lead, main) pair in the helper.
      if (childLabel && obj.quest && obj.quest !== 'misc'
        && sessionIsMainInRepo(repo, childLabel)) {
        const { present, lead } = workLeadOf(obj, repo.getQuest(obj.quest),
          id => sessionConfirmedGoneInRepo(repo, id));
        if (present && (!lead || sessionConfirmedGoneInRepo(repo, lead))) {
          maybeLogQuestTakeover(repo, clock, obj.quest, childLabel, 'record');
        }
      }

      const out = clean(saved);
      out.recorded_source = source;
      // NOT-1917: record creates no children from leftovers/scratch.
      // The fields stay (always empty) for response compatibility;
      // the readable leftovers ride along for selective promotion.
      out.children = [];
      out.created_children = [];
      out.leftovers = structuredClone(leftoverEntries);
      out.scratch_flagged = [...unkeptScratch];
      if (hasDealerQueue) {
        out.dealer_queue = structuredClone(extra.dealer_queue);
        out.dealer_outstanding = [...dealerOutstanding];
      }
      if (grade !== null) {
        out.done_check_grade = grade;
        out.grade = grade;
      }
      // NOT-1927: named wait/merged warnings from the merged-row
      // validation ride `warnings` (attached at commit, carried by
      // clean above) and fold into the plain `warning` string, so a
      // record that warns for a wait reason names its code there
      // too — with a done grade, after the grade warning.
      const waitWarnings = Array.isArray(out.warnings) && out.warnings.length
        ? out.warnings : [];
      if (warning !== null) {
        out.warning = waitWarnings.length
          ? `${warning}; ${waitWarnings.join('; ')}` : warning;
      } else if (waitWarnings.length) {
        out.warning = waitWarnings.join('; ');
      }
      out.unverified = finalStatus === 'done' && effectiveResult != null
        && typeof effectiveResult === 'object'
        ? structuredClone(effectiveResult.unverified || [])
        : [];
      return [200, out, {}];
    });
  }

  function closeQuest(ctx) {
    return repo.atomic(() => {
      const quest = repo.getQuest(ctx.params.id);
      if (quest == null) throw err(404, 'not_found', 'quest not found', 'id');
      if (quest.state === 'done' || quest.state === 'dropped') return [200, clean(quest), {}];
      const body = ctx.body ?? {};
      // NOT-1932: two distinct close outcomes. `done` is the existing
      // close (finish line met, one line of evidence). `dropped` is
      // the owner-agreed drop: the reason plus the owner's agreeing
      // words (owner_quote + source, the same record goal changes
      // carry). Neither close touches the quest's objectives — open
      // ones stay open and surface on the finished-but-open list
      // (quest_closed) for leader action, and a done close is never
      // refused for them.
      const outcome = body.outcome ?? 'done';
      if (!['done', 'dropped'].includes(outcome)) {
        throw err(422, 'validation_failed', `unknown quest close outcome ${outcome}`, 'outcome');
      }
      if (outcome === 'dropped') {
        const reason = body.reason ?? body.drop_reason ?? null;
        if (!readable(reason)) {
          throw err(422, 'validation_failed', 'a dropped quest needs the agreed reason', 'reason');
        }
        if (!readable(body.owner_quote)) {
          throw err(422, 'owner_quote_required', 'owner_quote is required', 'owner_quote');
        }
        if (!readable(body.source)) {
          throw err(422, 'owner_quote_required', 'source is required', 'source');
        }
        let rec = structuredClone(quest);
        rec.state = 'dropped';
        rec.outcome = 'dropped';
        rec.drop_reason = reason;
        rec.evidence = reason;
        rec.pause_reason = null;
        const extra = { ...(rec.extra ?? {}) };
        extra.close_evidence = reason;
        extra.drop_reason = reason;
        extra.closed_date = clock.todayIso();
        rec.extra = extra;
        rec = withQuestHistoryEntry(rec, {
          action: 'drop', reason, owner_quote: body.owner_quote,
          source: body.source, at: clock.nowIso(),
        });
        const saved = repo.upsertQuest(rec);
        appendEvent('quest.closed', quest.leader ?? null, quest.id,
          { outcome: 'dropped', reason, evidence: reason });
        appendEvent('quest.dropped', quest.leader ?? null, quest.id,
          { reason, owner_quote: body.owner_quote, source: body.source });
        return [200, clean(saved), {}];
      }
      let evidence = body.evidence ?? null;
      if (!(typeof evidence === 'string' && evidence.trim())) {
        if (!body.done) {
          throw err(422, 'validation_failed', 'quest close needs an evidence statement', 'evidence');
        }
        evidence = body.done;
      }
      if (!quest.done_when) {
        throw err(422, 'done_when_missing', 'quest has no done_when finish line', 'done_when');
      }
      const rec = structuredClone(quest);
      rec.state = 'done';
      rec.outcome = 'done';
      rec.pause_reason = null;
      rec.done = body.done || clock.todayIso();
      rec.evidence = evidence;
      const extra = { ...(rec.extra ?? {}) };
      extra.close_evidence = evidence;
      rec.extra = extra;
      const saved = repo.upsertQuest(rec);
      appendEvent('quest.closed', quest.leader ?? null, quest.id, { evidence, outcome: 'done' });
      return [200, clean(saved), {}];
    });
  }

  return Object.freeze({
    submitResult, getRunResult, runEnd, recordObjective, closeQuest,
    gradeInterruptedAttempt,
  });
}

export const SETTLE_OPERATIONS = Object.freeze([
  'closeQuest', 'getRunResult', 'gradeInterruptedAttempt', 'recordObjective', 'runEnd', 'submitResult',
]);

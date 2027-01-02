// Parity replay port (NOT-1661): mechanical port of
// tests/parity/replay.py onto the Node runtime. Every vendored
// agent-box case (tests/parity/cases, unchanged) is replayed
// against the real Node serve-mode HTTP service over the
// node:sqlite store: seed `given` through the import HTTP path,
// mint the caller's token, apply `when` through HTTP at the fixed
// case clock, then compare `then` — accepted/refusal code via the
// unchanged mapping.json, normalized warnings, normalized
// state_after from the store, and the normalized per-op view.
// Any difference, missing mapping, or skipped case fails by name.
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { SqliteRepository } from './sqlite_repository.mjs';
import { FixedClock } from './clock.mjs';
import { startService } from './harness.mjs';
import { REPO_ROOT } from './paths.mjs';

export const PARITY_DIR = resolve(REPO_ROOT, 'tests/parity');
export const DEALER_STATE_MAP = { ready: 'live', queued: 'queued', live: 'live',
  open: 'live', needs_human: 'needs_human', merged: 'merged', closed: 'closed', done: 'done' };
export const RUN_END_STATE_MAP = { ended: 'complete', complete: 'complete',
  done: 'complete', lost: 'lost', failed: 'failed', failure: 'failed',
  error: 'failed', uncertain: 'uncertain', canceled: 'failed', cancelled: 'failed' };
const TS_PREFIX = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:[+-]\d{2}:\d{2}|Z)?)?(?: PT)?\s*(?:[:·-]\s*)?/;
const DATE_RE = /(\d{4}-\d{2}-\d{2})/;

export class MutableClock {
  constructor(iso) { this.set(iso); }
  set(iso) { this._fixed = new FixedClock(String(iso).replace('Z', '+00:00')); }
  now() { return this._fixed.now(); }
  nowIso() { return this._fixed.nowIso(); }
  todayIso() { return this._fixed.todayIso(); }
}

export function fq(leader, raw) {
  const s = String(raw);
  return s.includes('/') ? s : `${leader}/${s}`;
}
export function bare(fqId) { const s = String(fqId); const i = s.lastIndexOf('/'); return i < 0 ? s : s.slice(i + 1); }
export function leaderOf(fqId) { return String(fqId).split('/', 1)[0]; }
const clone = (v) => structuredClone(v);

function counter() { const m = new Map(); return {
  add(k, n = 1) { m.set(k, (m.get(k) ?? 0) + n); },
  get(k) { return m.get(k) ?? 0; },
  toObj() { return Object.fromEntries([...m.entries()].sort()); },
  entries() { return m.entries(); },
  keys() { return m.keys(); },
  [Symbol.iterator]() { return m[Symbol.iterator](); },
}; }
function counterEq(a, b) {
  const ka = typeof a.toObj === 'function' ? a.toObj() : a;
  const kb = typeof b.toObj === 'function' ? b.toObj() : b;
  return JSON.stringify(ka) === JSON.stringify(kb);
}
function deepEq(a, b) {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a == null || b == null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length
      && a.every((v, i) => deepEq(v, b[i]));
  }
  if (typeof a === 'object') {
    const ka = Object.keys(a).sort(); const kb = Object.keys(b).sort();
    return deepEq(ka, kb) && ka.every((k) => deepEq(a[k], b[k]));
  }
  return false;
}
const sorted = (arr) => [...arr].sort();
const fmt = (v) => JSON.stringify(v);

export class Runner {
  constructor(caseDoc, { disableHold = false, mapping = null, parityDir = PARITY_DIR } = {}) {
    this.case = caseDoc;
    this.given = caseDoc.given;
    this.when = caseDoc.when;
    this.then = caseDoc.then;
    this.mapping = mapping ?? JSON.parse(readFileSync(join(parityDir, 'mapping.json'), 'utf8'));
    this.failures = [];
    this._idem = 0;
    this.seededAttemptIds = new Set();
    this.clock = new MutableClock(this.given.now);
    this._tmp = mkdtempSync(join(tmpdir(), 'parity-'));
    this.repo = new SqliteRepository(join(this._tmp, 'store.db'));
    this.adminSecret = 'parity-admin';
    this.callerSecret = 'parity-caller';
    this.disableHold = disableHold;
    const caller = this.given.caller;
    this._seedToken(this.adminSecret, null, ['admin'], null);
    this._seedToken(this.callerSecret, caller.leader,
      [`write:${caller.leader}`, `read:${caller.leader}`], caller.session ?? null);
    this._tokenSeq = 0;
  }

  _seedToken(secret, leader, scopes, session) {
    this._tokenSeq = (this._tokenSeq ?? 0) + 1;
    this.repo.putToken({
      id: `tok-parity-${this._tokenSeq}`, leader, label: 'seeded', scopes,
      session: session ?? null, run: null, revoked: false,
      _secret: secret, created_at: null,
    });
  }

  async start() {
    this.svc = await startService({ repo: this.repo, clock: this.clock, mode: 'serve' });
    this.port = this.svc.port;
  }

  async close() {
    await this.svc?.close();
    try { this.repo.close?.(); } catch { /* already closed */ }
    rmSync(this._tmp, { recursive: true, force: true });
  }

  fail(msg) { this.failures.push(msg); }
  caller() { return this.callerSecret; }
  admin() { return this.adminSecret; }
  versionOf(oid) { const o = this.repo.getObjective(oid); return o ? o.version : null; }
  attemptVersion(aid) { const a = this.repo.getAttempt(aid); return a ? a.version : null; }

  async req(method, path, body = null, { secret = null, ifMatch = null } = {}) {
    this._idem += 1;
    const headers = { 'Content-Type': 'application/json' };
    if (secret) headers.Authorization = `Bearer ${secret}`;
    if (method !== 'GET') headers['Idempotency-Key'] = `parity-${this._idem}`;
    if (ifMatch != null) headers['If-Match'] = String(ifMatch);
    const res = await fetch(`http://127.0.0.1:${this.port}${path}`, {
      method, headers,
      body: body != null ? JSON.stringify(body) : undefined,
    });
    const raw = await res.text();
    let parsed = {};
    if (raw) { try { parsed = JSON.parse(raw); } catch { parsed = { raw }; } }
    return [res.status, parsed];
  }

  // ---------- seeding ----------
  _goalFq(goal) {
    const leader = goal.leader ?? this.given.caller.leader;
    return fq(leader, goal.id);
  }

  _manifest() {
    const given = this.given;
    const sections = {};
    const secOf = (leader) => (sections[leader] ??= { goals: [], quests: [], objectives: [] });
    for (const goal of given.goals ?? []) {
      const leader = goal.leader ?? given.caller.leader;
      const sec = secOf(leader);
      const row = {};
      for (const [k, v] of Object.entries(clone(goal))) if (k !== 'quests') row[k] = v;
      row.id = this._goalFq(goal);
      row.leader = leader;
      if ('review_by' in row) row.review_date = row.review_by, delete row.review_by;
      sec.goals.push(row);
      for (const q of goal.quests ?? []) {
        const qrow = clone(q);
        const qid = qrow.id ?? '';
        qrow.id = String(qid).includes('/') ? qid : `${row.id}/${qid}`;
        qrow.leader = leader;
        qrow.goal_id = row.id;
        if ('done_on' in qrow) qrow.done = qrow.done_on, delete qrow.done_on;
        sec.quests.push(qrow);
      }
    }
    for (const obj of given.objectives ?? []) {
      const leader = obj.leader ?? given.caller.leader;
      secOf(leader).objectives.push(this._objectiveRow(obj, leader));
    }
    if (given.focus != null) {
      secOf(given.caller.leader).focus = [...given.focus];
    }
    return { leaders: sections };
  }

  _objectiveRow(obj, leader) {
    const row = clone(obj);
    delete row.evidence;
    delete row._create_file;
    const body = row.body;
    delete row.body;
    if (row.goal_id === 'none' && typeof body === 'string' && body.startsWith('No goal:')) {
      row.no_goal_reason = body;
    }
    row.id = fq(leader, row.id);
    row.leader = leader;
    if ('ask_updated' in row && !('asked_at' in row)) {
      row.asked_at = row.ask_updated;
    }
    delete row.ask_updated;
    const skip = row.skip;
    if (typeof skip === 'string') {
      const m = DATE_RE.exec(skip);
      row.skip = false;
      if (m) row.skip_date = m[1];
      else row.skip = true;
    }
    if (Array.isArray(row.depends_on)) row.depends_on = row.depends_on.map((d) => fq(leader, d));
    if (row.parent) row.parent = fq(leader, row.parent);
    return row;
  }

  async seed() {
    const payload = this._manifest();
    let [st, imp] = await this.req('POST', '/v1/imports',
      { leader: this.given.caller.leader, payload }, { secret: this.admin() });
    if (st !== 201) { this.fail(`seed import refused: ${st} ${fmt(imp)}`); return false; }
    [st, imp] = await this.req('POST', `/v1/imports/${imp.id}/activate`, {},
      { secret: this.admin(), ifMatch: imp.version });
    if (st !== 200) { this.fail(`seed activation refused: ${st} ${fmt(imp)}`); return false; }
    await this._seedSignals();
    await this._seedEvidence();
    await this._seedLinkage();
    if (this.when.op === 'hook' || this.when.op === 'keys') await this._seedHolderClaims();
    if (this.disableHold) {
      // Node equivalent of the Python monkeypatch: treat hold as
      // active for admission/evaluation in this run only.
      for (const o of this.repo.listObjectives()) {
        if (o.status === 'hold') this.repo.upsertObjective({ ...o, status: 'active' });
      }
    }
    return true;
  }

  async _seedSignals() {
    const sig = this.given.signals ?? {};
    const leader = this.given.caller.leader;
    for (const sess of sig.sessions ?? []) {
      const state = sess.liveness ?? 'unknown';
      const body = { state, leader: sess.leader ?? leader };
      await this.req('PUT', `/v1/signals/session/${sess.id}`,
        { leader: body.leader, body }, { secret: this.admin() });
    }
    const caller = this.given.caller;
    if (caller.session) {
      const body = { state: 'live', leader: caller.leader, main: Boolean(caller.is_main) };
      const existing = (sig.sessions ?? []).filter((s) => s.id === caller.session);
      if (existing.length) body.state = existing[0].liveness ?? 'unknown';
      await this.req('PUT', `/v1/signals/session/${caller.session}`,
        { leader: caller.leader, body }, { secret: this.admin() });
    }
    for (const run of sig.runs ?? []) {
      const body = { state: run.state ?? 'running', client: run.client ?? null };
      await this.req('PUT', `/v1/signals/run/${run.id}`,
        { leader, body }, { secret: this.admin() });
    }
    for (const issue of sig.dealer_issues ?? []) {
      const body = { state: DEALER_STATE_MAP[issue.status] ?? issue.status ?? null, title: issue.title ?? null };
      await this.req('PUT', `/v1/signals/dealer-issue/${issue.id}`,
        { leader, body }, { secret: this.admin() });
    }
    for (const cap of sig.client_caps ?? []) {
      const body = { until: cap.until ?? null, client: cap.client ?? null };
      await this.req('PUT', `/v1/signals/client-cap/${cap.client}`,
        { leader, body }, { secret: this.admin() });
    }
    if (sig.auto_start_stopped) {
      await this.req('PUT', '/v1/auto-start', { leader, enabled: false }, { secret: this.admin() });
    }
  }

  async _seedEvidence() {
    for (const obj of this.given.objectives ?? []) {
      const leader = obj.leader ?? this.given.caller.leader;
      const oid = fq(leader, obj.id);
      for (const line of obj.evidence ?? []) {
        const [st, body] = await this.req('POST',
          `/v1/leaders/${leader}/objectives/${oid}/evidence`,
          { body: line }, { secret: this.admin(), ifMatch: this.versionOf(oid) });
        if (st >= 400) this.fail(`seed evidence refused for ${oid}: ${st} ${fmt(body)}`);
      }
    }
  }

  _runLinkageRuns(obj) {
    const runs = [];
    for (const line of obj.evidence ?? []) {
      const m = /^(rrun-[A-Za-z0-9]+)\b.*\bbuilder\b/.exec(String(line));
      if (m && !runs.includes(m[1])) runs.push(m[1]);
    }
    return runs;
  }

  async _seedLinkage() {
    const op = this.when.op;
    const signalRuns = new Set((this.given.signals?.runs ?? []).map((r) => r.id));
    const skipOps = new Set(['validate', 'create-new', 'create-child', 'update',
      'prepare', 'attempt-launch', 'attempt-launch-twice', 'attempt-uncertain',
      'attempt-reconcile', 'attempt-commit', 'goals', 'task-context',
      'leader-request', 'hook', 'keys']);
    for (const obj of this.given.objectives ?? []) {
      const leader = obj.leader ?? this.given.caller.leader;
      const oid = fq(leader, obj.id);
      for (const run of this._runLinkageRuns(obj)) {
        if (op !== 'record' && !signalRuns.has(run)) continue;
        if (skipOps.has(op)) continue;
        this._seedOneLinkage(leader, oid, run);
      }
    }
  }

  _seedOneLinkage(leader, oid, run) {
    const existing = this.repo.listAttempts(oid).map((a) => a.id);
    let n = 1;
    while (existing.includes(`${oid}/A${n}`)) n += 1;
    const aid = `${oid}/A${n}`;
    const now = this.clock.nowIso();
    this.repo.upsertAttempt({
      id: aid, objective_id: oid, leader, kind: 'manual', state: 'accepted',
      run, version: 1, created_at: now, updated_at: now, extra: {},
    });
    this.seededAttemptIds.add(aid);
  }

  _hookTarget() {
    if (this.when.op === 'hook') {
      const prompt = this.when.stdin ?? '';
      const m = /^Ledger:\s*(\S+)/m.exec(prompt);
      if (m) {
        const others = (this.given.objectives ?? []).filter((o) =>
          o.id === m[1] || bare(fq(o.leader ?? 'personal', o.id)) === m[1]);
        if (others.length) {
          const o = others[0];
          return fq(o.leader ?? this.given.caller.leader, o.id);
        }
      }
    }
    return null;
  }

  async _seedHolderClaims() {
    const target = this._hookTarget();
    for (const obj of this.repo.listObjectives()) {
      if (obj.id === target) continue;
      if (obj.status === 'done' || obj.status === 'canceled') continue;
      for (const key of obj.keys ?? []) {
        const [st, body] = await this.req('POST',
          `/v1/leaders/${obj.leader}/objectives/${obj.id}/claim`,
          { key }, { secret: this.admin(), ifMatch: obj.version });
        if (st < 400) this.seededAttemptIds.add(body.attempt_id);
      }
    }
  }

  // ---------- outcome helpers ----------
  expectedCode() {
    const refusal = this.then.refusal ?? '';
    const override = this.mapping.case_overrides?.[this.case.id];
    if (override) return [override];
    for (const entry of this.mapping.refusals ?? []) {
      if (new RegExp(entry.pattern).test(refusal)) {
        return entry.code ? [entry.code] : [...entry.codes];
      }
    }
    this.fail(`no refusal mapping for text: ${fmt(refusal.slice(0, 120))}`);
    return [];
  }

  expectedWarningCategories() {
    const refusal = this.then.refusal ?? '';
    const dropped = this.mapping.dropped_warning_patterns ?? [];
    const cats = counter();
    for (const line of this.then.warnings ?? []) {
      if (refusal && refusal.includes(line)) continue;
      if (dropped.some((p) => new RegExp(p).test(line))) continue;
      let matched = null;
      for (const entry of this.mapping.warnings ?? []) {
        if (new RegExp(entry.pattern).test(line)) { matched = entry.category; break; }
      }
      if (matched == null) this.fail(`no warning mapping for: ${fmt(line.slice(0, 120))}`);
      else cats.add(matched);
    }
    return cats;
  }

  checkOutcome(accepted, code = null, codes = null) {
    const expAccepted = this.then.accepted;
    if (expAccepted !== Boolean(accepted)) {
      this.fail(`accepted mismatch: expected ${expAccepted}, service ${accepted ? 'accepted' : `refused ${code ?? codes}`}`);
      return;
    }
    if (expAccepted) return;
    const expected = this.expectedCode();
    const actual = codes != null ? codes : (code ? [code] : []);
    if (codes != null) {
      if (!deepEq(sorted(new Set(actual)), sorted(new Set(expected)))) {
        this.fail(`refusal codes mismatch: expected ${fmt(sorted(new Set(expected)))}, service ${fmt(sorted(new Set(actual)))}`);
      }
    } else if (!expected.includes(code)) {
      this.fail(`refusal code mismatch: expected one of ${fmt(expected)}, service ${code}`);
    }
  }

  checkWarnings(actualCounter) {
    const expected = this.expectedWarningCategories();
    if (!counterEq(expected, actualCounter)) {
      this.fail(`warnings mismatch: expected ${fmt(expected.toObj())}, service ${fmt(actualCounter.toObj())}`);
    }
  }

  onlyCats(cats, keep) {
    const out = counter();
    for (const [k, v] of cats.entries()) if (keep.includes(k)) out.add(k, v);
    return out;
  }

  // ---------- state comparison ----------
  _normEvidenceLine(line) {
    let s = String(line).replace(TS_PREFIX, '').trim();
    let m = /(?:automated\s+)?run-end:?\s+(\S+?):?\s+(ended|lost|complete|done|failed|failure|error|canceled|cancelled|uncertain)\b/.exec(s);
    if (m && !s.includes('done check')) {
      return ['run-end', m[1], RUN_END_STATE_MAP[m[2]] ?? m[2]];
    }
    m = /done check \w+ \((\w+)\)/.exec(s);
    if (m) return ['done-check', m[1]];
    return s;
  }

  _svcField(rec, key, oid) {
    const extra = rec.extra ?? {};
    if (key === 'id') return bare(rec.id);
    if (key === 'evidence') {
      return this.repo.listObjectiveEvents(oid, 'evidence').map((e) => this._normEvidenceLine(e.body ?? ''));
    }
    if (key === 'answers') {
      if (Array.isArray(extra.answers)) {
        return extra.answers.filter((a) => a && typeof a === 'object').map((a) => ({ text: a.text }));
      }
      return this.repo.listObjectiveEvents(oid, 'answer').map((e) => ({ text: e.body }));
    }
    if (key === 'ask_updated') return ['present', Boolean(rec.asked_at || extra.ask_updated)];
    if (key === 'asked_at') return ['present', Boolean(rec.asked_at)];
    if (key === 'skip') {
      const today = this.clock.todayIso();
      if (rec.skip === true) return ['skip', true];
      const sd = String(extra.skip_date ?? '').slice(0, 10);
      return ['skip', Boolean(sd && sd >= today)];
    }
    if (key in rec) return rec[key];
    if (key in extra) return extra[key];
    return null;
  }

  _expectedField(key, value, oid) {
    if (key === 'evidence') {
      let lines = value.map((x) => this._normEvidenceLine(x));
      if (this.when.op.startsWith('attempt-')) {
        lines = lines.filter((x) => !(typeof x === 'string' && x.startsWith('rrun-<run>')));
      }
      return lines;
    }
    if (key === 'answers' && Array.isArray(value)) {
      return value.filter((a) => a && typeof a === 'object').map((a) => ({ text: a.text }));
    }
    if (key === 'ask_updated') return ['present', Boolean(value)];
    if (key === 'asked_at') return ['present', Boolean(value)];
    if (key === 'skip') {
      if (typeof value === 'boolean') return ['skip', value];
      const m = DATE_RE.exec(String(value));
      if (m) return ['skip', m[1] >= this.clock.todayIso()];
      return ['skip', true];
    }
    if (key === 'parent' && typeof value === 'string' && !value.includes('/')) {
      return fq(leaderOf(oid), value);
    }
    if (key === 'depends_on' && Array.isArray(value)) {
      return value.map((d) => (!String(d).includes('/') ? fq(leaderOf(oid), d) : d));
    }
    return value;
  }

  compareState() {
    // NOT-1917: the vendored R47/R48 cases carry the legacy
    // agent-box rule that recording creates one child per leftover
    // / unkept scratch path. The Node service intentionally creates
    // none (the entries stay readable evidence on the parent), so
    // translate exactly those expectations here: drop the expected
    // legacy children of a seeded given objective, and drop the
    // new "not created" evidence lines when comparing evidence.
    // Every other case compares verbatim.
    const legacyRecordChildren = this.case.row === 'R47' || this.case.row === 'R48';
    // NOT-1928: the vendored R11 cases carry the legacy agent-box rule
    // that a cross-leader request is stored as a misc objective. The
    // service now refuses form=request explicitly and stores nothing,
    // so the expected request objective never appears.
    const legacyRequest = this.case.row === 'R11';
    let expected = this.then.state_after.objectives;
    if (legacyRequest) {
      expected = {};
    }
    if (legacyRecordChildren) {
      const leader = this.given.caller?.leader;
      const givenIds = new Set(
        (this.given.objectives ?? []).map((o) => fq(o.leader || leader, o.id)),
      );
      expected = Object.fromEntries(Object.entries(expected).filter(([oid, exp]) => {
        if (givenIds.has(oid)) return true;
        const parent = exp.parent ? fq(leaderOf(oid), exp.parent) : null;
        return !(parent && givenIds.has(parent));
      }));
    }
    const actual = Object.fromEntries(this.repo.listObjectives().map((o) => [o.id, o]));
    const expIds = Object.keys(expected);
    const actIds = Object.keys(actual);
    if (!deepEq(sorted(expIds), sorted(actIds))) {
      this.fail(`state_after objective ids mismatch: missing=${fmt(sorted(expIds.filter((i) => !actIds.includes(i))))} extra=${fmt(sorted(actIds.filter((i) => !expIds.includes(i))))}`);
    }
    for (const [oid, exp] of Object.entries(expected)) {
      const rec = actual[oid];
      if (!rec) continue;
      for (const [key, expVal] of Object.entries(exp)) {
        let actVal = this._svcField(rec, key, oid);
        if (legacyRecordChildren && key === 'evidence' && Array.isArray(actVal)) {
          actVal = actVal.filter(
            (v) => !(typeof v === 'string' && v.includes('not created:')),
          );
        }
        let expNorm = this._expectedField(key, expVal, oid);
        if (key === 'waiting_on' && expNorm === 'run' && this.when.op.startsWith('attempt-')) {
          const held = this.repo.listAttempts(oid).some((a) => a.state === 'accepted' && a.run);
          if (held) expNorm = actVal;
        }
        if (!deepEq(actVal, expNorm)) {
          this.fail(`state_after ${oid}.${key}: expected ${fmt(expNorm)}, service ${fmt(actVal)}`);
        }
      }
    }
    this.compareAttempts();
  }

  compareAttempts() {
    if (this.when.op === 'hook' || this.when.op === 'keys') return;
    const expected = this.then.state_after.attempts ?? [];
    const attempts = this.repo.listAttempts()
      .filter((a) => !this.seededAttemptIds.has(a.id))
      .sort((x, y) => String(x.objective_id ?? '').localeCompare(String(y.objective_id ?? '')) || String(x.id).localeCompare(String(y.id)));
    const norm = attempts.map((att) => {
      const obj = this.repo.getObjective(att.objective_id ?? '') ?? {};
      let claims = this.repo.listClaims().filter((c) => c.attempt_id === att.id).map((c) => c.key);
      if (this._prepareClaimsAid === att.id) claims = [...this._prepareClaims];
      let state = att.state;
      if (state === 'accepted') state = 'in_flight';
      else if (state === 'failed' && att.extra?.expired) state = 'prelaunch_failed';
      const runtime = att.extra?.runtime ?? null;
      return {
        task_id: att.objective_id ?? null, state, leader: att.leader ?? null,
        session: obj.session ?? this.given.caller.session ?? null,
        runtime, slot: runtime, goal_id: obj.goal_id ?? null,
        keys: [...claims].sort(), run_id: att.run ?? null, accepted_run_id: att.run ?? null,
      };
    });
    const expNorm = [...expected].sort((x, y) => String(x.task_id ?? '').localeCompare(String(y.task_id ?? '')));
    if (expNorm.length !== norm.length) {
      this.fail(`state_after attempts mismatch: expected ${fmt(expNorm)}, service ${fmt(norm)}`);
      return;
    }
    expNorm.forEach((exp, i) => {
      const act = norm[i];
      for (const [key, rawVal] of Object.entries(exp)) {
        if (key === 'error' || key === 'attempt_id') continue;
        let expVal = rawVal;
        let actVal;
        if (key === 'keys') {
          expVal = [...expVal].filter((k) => k !== `task:${exp.task_id}`).sort();
          actVal = act.keys;
        } else if (key === 'run_id' || key === 'accepted_run_id') {
          if (Boolean(expVal) !== Boolean(act[key])) {
            this.fail(`attempt ${exp.task_id}.${key}: expected present=${Boolean(expVal)}, service ${fmt(act[key])}`);
          }
          continue;
        } else {
          actVal = act[key] ?? null;
        }
        if (!deepEq(actVal, expVal)) {
          this.fail(`attempt ${exp.task_id}.${key}: expected ${fmt(expVal)}, service ${fmt(actVal)}`);
        }
      }
    });
  }

  // ---------- arg parsing ----------
  static parseArgs(args) {
    const out = {}; const flags = [];
    let i = 0;
    while (i < args.length) {
      const a = args[i];
      if (a.startsWith('--') && i + 1 < args.length && !args[i + 1].startsWith('--')) {
        out[a] = args[i + 1]; i += 2;
      } else { flags.push(a); i += 1; }
    }
    return [out, flags];
  }
  parseArgs(args) { return Runner.parseArgs(args); }

  // ---------- ops ----------
  async opValidate() {
    const codes = [];
    let askQuestion = false;
    for (const obj of this.given.objectives ?? []) {
      const leader = obj.leader ?? this.given.caller.leader;
      const oid = fq(leader, obj.id);
      const rec = this.repo.getObjective(oid);
      if (rec && typeof rec.ask === 'string' && rec.ask.includes('?')) askQuestion = true;
      const secret = leader === this.given.caller.leader ? this.caller() : this.admin();
      // NOT-1769/NOT-1927: an empty update touches no status field, so
      // it legitimately accepts a legacy row that already violates a
      // write rule. The validate probe therefore revalidates with a
      // status-touching no-op patch (check_by set to its stored
      // value); the wait/merged rules now warn by name instead of
      // refusing (the vendored refused cases for those codes are
      // accepted-with-warning cases), while dependency_invalid
      // still refuses with its code.
      const [st, body] = await this.req('POST', `/v1/leaders/${leader}/objectives/${oid}/update`,
        { check_by: rec?.check_by ?? null },
        { secret, ifMatch: this.versionOf(oid) });
      if (st >= 400) codes.push(body.code);
    }
    const expCodes = [];
    for (const line of this.then.view?.problems ?? []) {
      let matched = false;
      for (const entry of this.mapping.refusals) {
        if (new RegExp(entry.pattern).test(line)) {
          expCodes.push(entry.code ?? entry.codes[0]);
          matched = true;
          break;
        }
      }
      if (!matched) this.fail(`no refusal mapping for problem: ${fmt(line.slice(0, 120))}`);
    }
    if (Boolean(this.then.accepted) !== (codes.length === 0)) {
      this.fail(`validate accepted mismatch: expected ${this.then.accepted}, service codes ${fmt(codes)}`);
    } else if (codes.length && !deepEq(sorted(new Set(codes)), sorted(new Set(expCodes)))) {
      this.fail(`validate codes mismatch: expected ${fmt(sorted(new Set(expCodes)))}, service ${fmt(sorted(new Set(codes)))}`);
    }
    const cats = counter();
    if (askQuestion) cats.add('ask_question');
    const expected = this.onlyCats(this.expectedWarningCategories(), ['ask_question']);
    const actual = this.onlyCats(cats, ['ask_question']);
    if (!counterEq(expected, actual)) {
      this.fail(`warnings mismatch: expected ${fmt(expected.toObj())}, service ${fmt(actual.toObj())}`);
    }
  }

  async opCreate() {
    const leader = this.given.caller.leader;
    const [opts, flags] = this.parseArgs(this.when.args);
    let body;
    if (this.when.op === 'create-child') {
      body = { form: 'child', id: fq(leader, flags[1]), title: opts['--title'] ?? '', parent: fq(leader, flags[0]) };
      if (opts['--dealer-issue']) body.dealer_issue = opts['--dealer-issue'];
    } else {
      body = { form: 'new', id: fq(leader, opts['--new'] ?? ''), title: opts['--title'] ?? '',
        goal_id: opts['--goal'] ?? null, quest: opts['--quest'] ?? 'misc' };
      if (opts['--no-goal'] != null) body.no_goal_reason = opts['--no-goal'];
    }
    const [st, resp] = await this.req('POST', `/v1/leaders/${leader}/objectives`, body, { secret: this.caller() });
    const accepted = st < 400;
    this.checkOutcome(accepted, resp.code);
    const cats = counter();
    if (accepted) {
      cats.add('file_created');
      for (const w of resp.warnings ?? []) {
        for (const entry of this.mapping.warnings) {
          if (new RegExp(entry.pattern).test(w)) { cats.add(entry.category); break; }
        }
      }
      if (body.dealer_issue && resp.dealer_issue) cats.add('dealer_transferred');
    }
    this.checkWarnings(cats);
  }

  async opUpdate() {
    const leader = this.given.caller.leader;
    const args = this.when.args;
    const oid = String(args[0]).includes('/') ? args[0] : fq(leader, args[0]);
    const targetLeader = leaderOf(oid);
    const [opts, flags] = this.parseArgs(args.slice(1));
    let st; let resp;
    if ('--fields' in opts) {
      const patch = JSON.parse(opts['--fields']);
      if (typeof patch.skip === 'string') {
        const m = DATE_RE.exec(patch.skip);
        patch.skip = false;
        if (m) patch.skip_date = m[1];
        else patch.skip = true;
      }
      [st, resp] = await this.req('POST', `/v1/leaders/${targetLeader}/objectives/${oid}/update`, patch,
        { secret: this.caller(), ifMatch: this.versionOf(oid) });
    } else if ('--evidence' in opts) {
      [st, resp] = await this.req('POST', `/v1/leaders/${targetLeader}/objectives/${oid}/evidence`,
        { body: opts['--evidence'] }, { secret: this.caller(), ifMatch: this.versionOf(oid) });
    } else if ('--answer' in opts) {
      [st, resp] = await this.req('POST', `/v1/leaders/${targetLeader}/objectives/${oid}/answer`,
        { body: opts['--answer'], deferred: flags.includes('--deferred') },
        { secret: this.caller(), ifMatch: this.versionOf(oid) });
    } else {
      this.fail(`update op without fields/evidence/answer: ${fmt(args)}`);
      return;
    }
    const accepted = st < 400;
    this.checkOutcome(accepted, resp.code);
    const cats = counter();
    if (accepted) {
      for (const w of resp.warnings ?? []) if (w.includes('ask is a question')) cats.add('ask_question');
    }
    const expected = this.onlyCats(this.expectedWarningCategories(), ['ask_question']);
    if (!counterEq(expected, cats)) {
      this.fail(`warnings mismatch: expected ${fmt(expected.toObj())}, service ${fmt(cats.toObj())}`);
    }
  }

  async _prepare(oid) {
    const leader = leaderOf(oid);
    const [opts] = this.parseArgs(this.when.args.slice(1));
    const runtime = opts['--runtime'] ?? 'codex';
    const [st, resp] = await this.req('POST', `/v1/leaders/${leader}/objectives/${oid}/attempts`,
      { runtime }, { secret: this.caller(), ifMatch: this.versionOf(oid) });
    if (st < 400 && resp.id) {
      this._prepareClaims = this.repo.listClaims().filter((c) => c.attempt_id === resp.id).map((c) => c.key).sort();
      this._prepareClaimsAid = resp.id;
    }
    return [st, resp];
  }

  _prepareView(attemptResp, oid) {
    const obj = this.repo.getObjective(oid) ?? {};
    const claims = this._prepareClaimsAid === attemptResp.id
      ? [...this._prepareClaims]
      : this.repo.listClaims().filter((c) => c.attempt_id === attemptResp.id).map((c) => c.key);
    const runtime = attemptResp.extra?.runtime ?? null;
    return { task_id: oid, dispatchable: true, slot: runtime, runtime,
      session: obj.session ?? this.given.caller.session ?? null,
      keys: claims, attempt_id: 'quest-<attempt>', state: attemptResp.state ?? null,
      goal_id: obj.goal_id ?? null, action_class: obj.action_class ?? null };
  }

  comparePrepareView(attemptResp, oid) {
    const exp = this.then.view?.prepare;
    if (!exp) return;
    const act = this._prepareView(attemptResp, oid);
    for (const [key, rawVal] of Object.entries(exp)) {
      if (key === 'attempt_id') continue;
      let expVal = rawVal; let actVal;
      if (key === 'keys') {
        expVal = [...expVal].filter((k) => k !== `task:${oid}`).sort();
        actVal = [...act.keys].filter((k) => k !== `task:${oid}`).sort();
      } else actVal = act[key] ?? null;
      if (!deepEq(actVal, expVal)) {
        this.fail(`view.prepare.${key}: expected ${fmt(expVal)}, service ${fmt(actVal)}`);
      }
    }
  }

  async opPrepare() {
    const leader = this.given.caller.leader;
    const oid = fq(leader, this.when.args[0]);
    const [st, resp] = await this._prepare(oid);
    const accepted = st < 400;
    this.checkOutcome(accepted, resp.code);
    if (accepted) this.comparePrepareView(resp, oid);
    this.checkWarnings(counter());
  }

  _compareSteps(steps) {
    const expSteps = this.then.view?.steps;
    if (!expSteps) return;
    const exp = expSteps.map((s) => s.exit === 0 || s.exit === 75);
    if (!deepEq(steps, exp)) {
      this.fail(`view.steps mismatch: expected exits ${fmt(exp)}, service ${fmt(steps)}`);
    }
  }

  async opAttempt() {
    const leader = this.given.caller.leader;
    const oid = fq(leader, this.when.args[0]);
    const verb = this.when.op.split('-').slice(1).join('-');
    const [st, resp] = await this._prepare(oid);
    const steps = [st < 400];
    if (st >= 400) {
      this.checkOutcome(false, resp.code);
      this._compareSteps(steps);
      return;
    }
    const aid = resp.id;
    const prepareResp = resp;
    let finalCode = null; let accepted = false;
    const mint = () => `rrun-${createHash('sha256').update(aid).digest('hex').slice(0, 32)}`;
    if (verb === 'launch' || verb === 'launch-twice') {
      const minted = mint();
      if (this.when.now) this.clock.set(this.when.now);
      let [st2, resp2] = await this.req('POST',
        `/v1/leaders/${leader}/objectives/${oid}/attempts/${aid}/accept`,
        { run: minted }, { secret: this.caller(), ifMatch: this.attemptVersion(aid) });
      steps.push(st2 < 400); accepted = st2 < 400; finalCode = resp2.code;
      if (verb === 'launch-twice' && accepted) {
        [st2, resp2] = await this.req('POST',
          `/v1/leaders/${leader}/objectives/${oid}/attempts/${aid}/accept`,
          { run: minted }, { secret: this.caller(), ifMatch: this.attemptVersion(aid) });
        steps.push(st2 < 400); accepted = st2 < 400; finalCode = resp2.code;
      }
      const att = this.repo.getAttempt(aid) ?? {};
      const submits = att.run ? 1 : 0;
      const expSubmits = this.then.view?.submits;
      if (expSubmits != null && submits !== expSubmits) {
        this.fail(`view.submits: expected ${expSubmits}, service ${submits}`);
      }
    } else if (verb === 'uncertain') {
      const [st2, resp2] = await this.req('POST',
        `/v1/leaders/${leader}/objectives/${oid}/attempts/${aid}/uncertain`, {},
        { secret: this.caller(), ifMatch: this.attemptVersion(aid) });
      steps.push(st2 < 400); accepted = st2 < 400; finalCode = resp2.code;
    } else if (verb === 'reconcile') {
      const [stU] = await this.req('POST',
        `/v1/leaders/${leader}/objectives/${oid}/attempts/${aid}/uncertain`, {},
        { secret: this.caller(), ifMatch: this.attemptVersion(aid) });
      steps.push(stU < 400);
      let body = {};
      if ('args2' in this.when) {
        const minted = mint();
        const result = { schema: 'agent-result/1', run: minted, status: 'complete',
          ledger: oid, outcome: 'done', summary: 'The fixture outcome landed.',
          verified: [], unverified: [], excluded: [], leftovers: [], kept: [] };
        const [stS, respS] = await this.req('POST', `/v1/runs/${minted}/result`, result, { secret: this.admin() });
        if (stS >= 400) this.fail(`reconcile seed result refused: ${fmt(respS)}`);
        body = { run: minted };
      }
      const [st2, resp2] = await this.req('POST',
        `/v1/leaders/${leader}/objectives/${oid}/attempts/${aid}/reconcile`, body,
        { secret: this.caller(), ifMatch: this.attemptVersion(aid) });
      steps.push(st2 < 400); accepted = st2 < 400; finalCode = resp2.code;
    } else if (verb === 'commit') {
      const [st2, resp2] = await this.req('POST',
        `/v1/leaders/${leader}/objectives/${oid}/attempts/${aid}/complete`, {},
        { secret: this.caller(), ifMatch: this.attemptVersion(aid) });
      steps.push(st2 < 400); accepted = st2 < 400; finalCode = resp2.code;
    } else {
      this.fail(`unknown attempt verb ${verb}`);
      return;
    }
    this.checkOutcome(accepted, finalCode);
    this._compareSteps(steps);
    if (steps[0]) this.comparePrepareView(prepareResp, oid);
    this.checkWarnings(counter());
  }

  async _activeValidGoals(leader) {
    const [, body] = await this.req('GET', `/v1/leaders/${leader}/goals`, null, { secret: this.caller() });
    const out = [];
    for (const g of body.items ?? []) {
      const extra = g.extra ?? {};
      if (g.state === 'active' && extra.confirmed && g.review_date) out.push(g.id);
    }
    return [out, body.items ?? []];
  }

  async opCheck() {
    const leader = this.given.caller.leader;
    const [st, work] = await this.req('GET', `/v1/leaders/${leader}/work`, null, { secret: this.caller() });
    if (st >= 400) { this.fail(`check work refused: ${st} ${fmt(work)}`); return; }
    const [, asksBody] = await this.req('GET', `/v1/leaders/${leader}/asks`, null, { secret: this.caller() });
    this.checkOutcome(true);
    await this._compareCheckView(work, asksBody, leader);
    this.checkWarnings(counter());
  }

  async _compareCheckView(work, asksBody, leader) {
    const exp = this.then.view ?? {};
    const expCat = {}; const expAutoIssues = {};
    for (const c of exp.candidates ?? []) { expCat[c.id] = 'candidate'; expAutoIssues[c.id] = c.auto_issues ?? []; }
    for (const c of exp.not_eligible ?? []) expCat[c.id] = 'blocked';
    const svcCat = {}; const svcTier = {}; const svcSlot = {}; const svcAuto = {}; const svcBlockers = {};
    for (const c of work.candidates ?? []) {
      const bid = bare(c.objective_id);
      svcCat[bid] = 'candidate'; svcTier[bid] = c.tier ?? null;
      svcSlot[bid] = c.assigned_client ?? null; svcAuto[bid] = Boolean(c.auto);
    }
    for (const b of work.blocked ?? []) {
      const bid = bare(b.objective_id);
      svcBlockers[bid] = b.blockers ?? [];
      const reasons = (b.blockers ?? []).map((x) => x.reason ?? x.code ?? '');
      const dealerOnly = reasons.length > 0 && reasons.every((r) => String(r).includes('dealer'));
      const obj = this.repo.getObjective(b.objective_id) ?? {};
      const dealerUnknown = Boolean(obj.dealer_issue && !this.repo.getSignal('dealer-issue', obj.dealer_issue));
      svcCat[bid] = (dealerOnly && dealerUnknown) ? 'candidate' : 'blocked';
    }
    for (const bid of [...Object.keys(expCat), ...Object.keys(svcCat)]) {
      if ((expCat[bid] ?? null) !== (svcCat[bid] ?? null)) {
        if (expCat[bid] == null && svcCat[bid] === 'blocked') {
          const codes = (svcBlockers[bid] ?? []).map((x) => x.code);
          const reasons = (svcBlockers[bid] ?? []).map((x) => String(x.reason ?? '')).join(' ');
          if (codes.includes('handed_over') || reasons.includes('skipped')) continue;
        }
        this.fail(`check category ${bid}: expected ${expCat[bid] ?? null}, service ${svcCat[bid] ?? null}`);
      }
    }
    for (const [bid, issues] of Object.entries(expAutoIssues)) {
      if (issues.length && bid in svcAuto && svcAuto[bid]) {
        this.fail(`check auto ${bid}: expected no-auto ${fmt(issues)}, service auto=True`);
      }
    }
    for (const c of exp.candidates ?? []) {
      const bid = c.id;
      if (bid in svcTier) {
        if (c.tier != null && svcTier[bid] !== c.tier) this.fail(`check tier ${bid}: expected ${c.tier}, service ${svcTier[bid]}`);
        if (c.slot != null && (svcSlot[bid] ?? null) !== c.slot) this.fail(`check slot ${bid}: expected ${c.slot}, service ${svcSlot[bid]}`);
      }
    }
    const expOrder = (exp.candidates ?? []).map((c) => c.id);
    const svcOrder = (work.candidates ?? []).map((c) => bare(c.objective_id));
    const expOrderSvc = expOrder.filter((x) => svcOrder.includes(x));
    const svcOrderExp = svcOrder.filter((x) => expOrder.includes(x));
    if (!deepEq(expOrderSvc, svcOrderExp)) {
      this.fail(`check candidate order: expected ${fmt(expOrderSvc)}, service ${fmt(svcOrderExp)}`);
    }
    const normIds = (arr, key) => sorted((arr ?? []).map((x) => bare(typeof x === 'object' && x !== null ? x[key] ?? x.id : x)));
    const expRet = normIds(exp.returned, 'id');
    const svcRet = sorted((work.returned ?? []).map((o) => bare(o.id)));
    if (!deepEq(expRet, svcRet)) this.fail(`check returned: expected ${fmt(expRet)}, service ${fmt(svcRet)}`);
    const expMissing = normIds(exp.missing_action_class, 'id');
    const svcMissing = sorted((work.missing_action_class ?? []).map((e) => bare(e.objective_id)));
    if (!deepEq(expMissing, svcMissing)) this.fail(`check missing_action_class: expected ${fmt(expMissing)}, service ${fmt(svcMissing)}`);
    const expSkip = sorted((exp.skipped ?? []).map((x) => x.id));
    const svcSkip = sorted((work.blocked ?? [])
      .filter((b) => (b.blockers ?? []).some((x) => String(x.reason ?? '').includes('skipped')))
      .map((b) => bare(b.objective_id)));
    if (!deepEq(expSkip, svcSkip)) this.fail(`check skipped: expected ${fmt(expSkip)}, service ${fmt(svcSkip)}`);
    const asks = asksBody.asks ?? [];
    const expOpen = Object.fromEntries((exp.open_asks ?? []).map((x) => [x.id, x.ask ?? null]));
    const svcOpen = Object.fromEntries(asks.map((a) => [bare(a.objective_id), a.ask ?? null]));
    if (!deepEq(expOpen, svcOpen)) this.fail(`check open_asks: expected ${fmt(expOpen)}, service ${fmt(svcOpen)}`);
    const expUnsent = sorted((exp.unsent_asks ?? []).map((x) => x.id));
    const svcUnsent = sorted(asks.filter((a) => !a.reported).map((a) => bare(a.objective_id)));
    if (!deepEq(expUnsent, svcUnsent)) this.fail(`check unsent_asks: expected ${fmt(expUnsent)}, service ${fmt(svcUnsent)}`);
    const reasonCat = (r) => {
      const s = String(r ?? '');
      if (s.startsWith('No open objectives')) return 'no_open';
      if (s.toLowerCase().includes('stale')) return 'stale';
      if (s.toLowerCase().includes('verification')) return 'verification';
      return s;
    };
    const tupleSort = (t) => t.map((x) => String(x ?? ''));
    const expQc = sorted((exp.quest_close ?? [])
      .filter((x) => reasonCat(x.reason) === 'no_open')
      .map((x) => [x.ref, reasonCat(x.reason), x.done_when ?? null].join('\0')));
    const svcQc = sorted((work.quest_close ?? [])
      .filter((x) => x.reason === 'no_open')
      .map((x) => [x.quest_id ?? x.id, x.reason, x.done_when ?? null].join('\0')));
    if (!deepEq(expQc, svcQc)) this.fail(`check quest_close: expected ${fmt(expQc)}, service ${fmt(svcQc)}`);
    const expAuto = exp.automatic_start ?? {};
    const svcAutoStart = work.auto_start ?? {};
    if (Object.keys(expAuto).length) {
      if (Boolean(expAuto.enabled) !== Boolean(svcAutoStart.enabled)
        || Boolean(expAuto.stopped) !== Boolean(svcAutoStart.stopped)) {
        this.fail(`check automatic_start: expected ${fmt(expAuto)}, service ${fmt(svcAutoStart)}`);
      }
    }
    const expGoals = exp.goals ?? {};
    if (Object.keys(expGoals).length) {
      const [active] = await this._activeValidGoals(leader);
      if (!deepEq(sorted(expGoals.active ?? []), sorted(active))) {
        this.fail(`check goals.active: expected ${fmt(sorted(expGoals.active ?? []))}, service ${fmt(sorted(active))}`);
      }
    }
    const svcCaps = new Set(work.capped_clients ?? []);
    const expCaps = new Set(Object.keys(exp.client_caps ?? {}));
    if (expCaps.size && !deepEq(sorted(expCaps), sorted(svcCaps))) {
      this.fail(`check client_caps: expected ${fmt(sorted(expCaps))}, service ${fmt(sorted(svcCaps))}`);
    }
    for (const [client, slot] of Object.entries(exp.slots ?? {})) {
      if (['claude', 'codex', 'cursor', 'muse'].includes(client) && slot && typeof slot === 'object' && 'capped' in slot) {
        if (Boolean(slot.capped) !== svcCaps.has(client)) {
          this.fail(`check slots.${client}.capped: expected ${slot.capped}, service ${svcCaps.has(client)}`);
        }
      }
    }
    const expRuns = (exp.live_runs ?? []).map((x) => x.id ?? x.runId ?? x.run_id).filter(Boolean);
    if (expRuns.length) {
      const svcRuns = new Set();
      for (const att of this.repo.listAttempts()) {
        if (att.run && att.state === 'accepted') {
          const sig = this.repo.getSignal('run', att.run);
          const state = sig?.body?.state;
          if (!(state in RUN_END_STATE_MAP) || state === 'mysterious') svcRuns.add(att.run);
        }
      }
      if (!deepEq(sorted(expRuns), sorted(svcRuns))) {
        this.fail(`check live_runs: expected ${fmt(sorted(expRuns))}, service ${fmt(sorted(svcRuns))}`);
      }
    }
  }

  async opRecord() {
    const leader = this.given.caller.leader;
    const [opts] = this.parseArgs(this.when.args);
    const oid = fq(leader, opts['--item'] ?? '');
    const source = opts['--source'] ?? '';
    const result = this.given.result;
    const prose = opts['--result'];
    if (result != null) {
      let submitBody = result;
      if (result && typeof result === 'object' && !Array.isArray(result)) {
        submitBody = clone(result);
        if (!('status' in submitBody)) {
          submitBody.status = (result.outcome == null || result.outcome === 'done') ? 'complete' : 'failed';
        }
        if (submitBody.ledger && !String(submitBody.ledger).includes('/')) {
          submitBody.ledger = fq(leader, submitBody.ledger);
        }
      }
      const [st, resp] = await this.req('POST', `/v1/runs/${source}/result`, submitBody, { secret: this.admin() });
      if (st >= 400) {
        this.checkOutcome(false, resp.code);
        this._compareSteps([false]);
        this.checkWarnings(counter());
        return;
      }
    }
    const body = { source, scratch_flagged: [...(this.given.scratch_flagged ?? [])] };
    if (opts['--status']) body.status = opts['--status'];
    if (opts['--waiting-on']) body.waiting_on = opts['--waiting-on'];
    if (opts['--ask'] != null) body.ask = opts['--ask'];
    if (prose) body.summary = prose;
    const repeat = parseInt(this.when.repeat ?? 1, 10);
    const steps = [];
    let accepted = false; let code = null; let lastResp = {};
    for (let i = 0; i < repeat; i += 1) {
      const [st, resp] = await this.req('POST', `/v1/leaders/${leader}/objectives/${oid}/record`, body,
        { secret: this.caller(), ifMatch: this.versionOf(oid) });
      steps.push(st < 400); accepted = st < 400; code = resp.code; lastResp = resp;
    }
    this.checkOutcome(accepted, code);
    this._compareSteps(steps);
    const cats = counter();
    if (accepted) {
      const grade = lastResp.done_check_grade ?? {};
      if (grade.state === 'missing') cats.add('done_check_missing');
      else if (grade.state === 'invalid' || grade.state === 'ungraded') cats.add('done_check_invalid');
      for (const _e of lastResp.unverified ?? []) cats.add('unverified_claim');
    }
    const expected = this.onlyCats(this.expectedWarningCategories(),
      ['done_check_missing', 'done_check_invalid', 'unverified_claim']);
    if (!counterEq(expected, cats)) {
      this.fail(`warnings mismatch: expected ${fmt(expected.toObj())}, service ${fmt(cats.toObj())}`);
    }
  }

  async opSettle() {
    const leader = this.given.caller.leader;
    const [opts] = this.parseArgs(this.when.args);
    const run = opts['--run'] ?? '';
    const sig = this.repo.getSignal('run', run) ?? {};
    const sigState = sig.body?.state ?? '';
    const state = RUN_END_STATE_MAP[sigState] ?? 'complete';
    let oid = null;
    for (const att of this.repo.listAttempts()) {
      if (att.run === run) { oid = att.objective_id; break; }
    }
    if (oid == null) {
      for (const obj of this.given.objectives ?? []) {
        if ((obj.evidence ?? []).some((x) => String(x).includes(run))) {
          oid = fq(obj.leader ?? leader, obj.id);
          break;
        }
      }
    }
    if (oid == null && (this.given.objectives ?? []).length) {
      const o = this.given.objectives[0];
      oid = fq(o.leader ?? leader, o.id);
    }
    const repeat = parseInt(this.when.repeat ?? 1, 10);
    const steps = []; let accepted = false; let code = null;
    for (let i = 0; i < repeat; i += 1) {
      const [st, resp] = await this.req('POST',
        `/v1/leaders/${leaderOf(oid)}/objectives/${oid}/run-end`,
        { run, state, scratch_flagged: [...(this.given.scratch_flagged ?? [])] },
        { secret: this.caller(), ifMatch: this.versionOf(oid) });
      steps.push(st < 400); accepted = st < 400; code = resp.code;
    }
    this.checkOutcome(accepted, code);
    this._compareSteps(steps);
    this.checkWarnings(counter());
  }

  async opGoals() {
    const leader = this.given.caller.leader;
    const [st, goalsBody] = await this.req('GET', `/v1/leaders/${leader}/goals`, null, { secret: this.caller() });
    const [, questsBody] = await this.req('GET', `/v1/leaders/${leader}/quests`, null, { secret: this.caller() });
    const [, board] = await this.req('GET', `/v1/leaders/${leader}/board`, null, { secret: this.caller() });
    if (st >= 400) { this.fail(`goals list refused: ${fmt(goalsBody)}`); return; }
    this.checkOutcome(true);
    const exp = this.then.view ?? {};
    const goals = goalsBody.items ?? [];
    const [active] = await this._activeValidGoals(leader);
    const expGoals = exp.goals ?? [];
    if (!deepEq(sorted(active), sorted(expGoals.map((g) => fq(leader, g.id))))) {
      this.fail(`goals active: expected ${fmt(sorted(expGoals.map((g) => fq(leader, g.id))))}, service ${fmt(sorted(active))}`);
    }
    const expInvalid = sorted((exp.invalid ?? []).map((x) => bare(x)));
    const svcInvalid = sorted(goals.filter((g) => !active.includes(g.id)).map((g) => bare(g.id)));
    if (!deepEq(expInvalid, svcInvalid)) this.fail(`goals invalid: expected ${fmt(expInvalid)}, service ${fmt(svcInvalid)}`);
    const quests = Object.fromEntries((questsBody.items ?? []).map((q) => [q.id, q]));
    for (const g of expGoals) {
      for (const q of g.quests ?? []) {
        const ref = q.ref ?? fq(leader, `${g.id}/${q.id}`);
        const svc = quests[ref];
        if (!svc) { this.fail(`goals quest ${ref} missing in service`); continue; }
        for (const [key, skey] of [['state', 'state'], ['done_when', 'done_when'], ['by_on', 'by']]) {
          if ((q[key] ?? null) !== (svc[skey] ?? null)) {
            this.fail(`goals quest ${ref}.${key}: expected ${fmt(q[key] ?? null)}, service ${fmt(svc[skey] ?? null)}`);
          }
        }
      }
    }
    const expFocus = exp.focus ?? [];
    const validQuest = (qid) => {
      const q = quests[qid];
      return Boolean(q && q.leader === leader && q.state === 'active');
    };
    const expValid = [];
    for (const qid of expFocus) if (validQuest(qid) && !expValid.includes(qid)) expValid.push(qid);
    const svcFocus = board.focus ?? [];
    if (!deepEq(expValid.slice(0, 3), svcFocus)) {
      this.fail(`goals focus valid subset: expected ${fmt(expValid.slice(0, 3))}, service ${fmt(svcFocus)}`);
    }
    const cat = (code, msg) => {
      if (String(msg).includes('at most three')) return 'too_many';
      if (code === 'closed_quest') return 'closed_quest';
      return 'invalid_quest';
    };
    const expErr = counter();
    for (const line of exp.focus_errors ?? []) {
      if (line.includes('at most 3')) expErr.add('too_many');
      else expErr.add('invalid_quest');
    }
    const svcErr = counter();
    for (const d of board.focus_diagnostics ?? []) svcErr.add(cat(d.code, d.message));
    if (!counterEq(expErr, svcErr)) {
      this.fail(`goals focus_errors: expected ${fmt(expErr.toObj())}, service ${fmt(svcErr.toObj())}`);
    }
    this.checkWarnings(counter());
  }

  async opTaskContext() {
    const leader = this.given.caller.leader;
    const oid = fq(leader, this.when.args[0]);
    const [st, ctx] = await this.req('GET', `/v1/leaders/${leader}/objectives/${oid}/context`, null, { secret: this.caller() });
    if (st >= 400) { this.checkOutcome(false, ctx.code); return; }
    this.checkOutcome(true);
    const exp = this.then.view ?? {};
    const obj = ctx.objective ?? {};
    if ('task_id' in exp && exp.task_id !== oid) this.fail(`task-context task_id: expected ${exp.task_id}, service ${oid}`);
    if ('dispatchable' in exp && exp.dispatchable !== ctx.dispatchable) {
      this.fail(`task-context dispatchable: expected ${exp.dispatchable}, service ${ctx.dispatchable}`);
    }
    if ('on_hold' in exp && exp.on_hold !== (obj.status === 'hold')) {
      this.fail(`task-context on_hold: expected ${exp.on_hold}, service ${obj.status}`);
    }
    for (const key of ['goal_id', 'done_tier', 'done_check', 'action_class', 'status', 'waiting_on', 'routine_id', 'routine_firing_id']) {
      if (key in exp && !deepEq(exp[key] ?? null, obj[key] ?? null)) {
        this.fail(`task-context ${key}: expected ${fmt(exp[key])}, service ${fmt(obj[key] ?? null)}`);
      }
    }
    if ('dealer_linked' in exp) {
      const svcLinked = Boolean(obj.dealer_issue);
      if (exp.dealer_linked !== svcLinked) this.fail(`task-context dealer_linked: expected ${exp.dealer_linked}, service ${svcLinked}`);
    }
    if ('goal' in exp && exp.goal && typeof exp.goal === 'object') {
      const goal = ctx.goal ?? {};
      for (const key of ['state', 'title']) {
        if (key in exp.goal && exp.goal[key] !== (goal[key] ?? null)) {
          this.fail(`task-context goal.${key}: expected ${fmt(exp.goal[key])}, service ${fmt(goal[key] ?? null)}`);
        }
      }
      if (exp.goal.id && bare(exp.goal.id) !== bare(goal.id ?? '')) {
        this.fail(`task-context goal.id: expected ${exp.goal.id}, service ${goal.id}`);
      }
    }
    const expQuest = exp.quest;
    if (expQuest && typeof expQuest === 'object') {
      const quest = ctx.quest ?? {};
      for (const [key, skey] of [['state', 'state'], ['done_when', 'done_when'], ['by_on', 'by']]) {
        if (key in expQuest && !deepEq(expQuest[key] ?? null, quest[skey] ?? null)) {
          this.fail(`task-context quest.${key}: expected ${fmt(expQuest[key] ?? null)}, service ${fmt(quest[skey] ?? null)}`);
        }
      }
    }
    if ('issues' in exp) {
      const svcIssues = ctx.dispatchable_reasons ?? ctx.reasons ?? [];
      const expHasIssues = Array.isArray(exp.issues) ? exp.issues.length > 0 : Boolean(exp.issues);
      if (expHasIssues !== Boolean(svcIssues.length)) {
        this.fail(`task-context issues presence: expected ${expHasIssues}, service ${fmt(svcIssues)}`);
      }
    }
    if ('dependencies' in exp && Array.isArray(exp.dependencies)) {
      const expDeps = sorted(exp.dependencies.map((d) => bare(typeof d === 'object' ? d.id : d)));
      const svcDeps = sorted((ctx.depends_on ?? []).map((d) => bare(d.id)));
      if (!deepEq(expDeps, svcDeps)) this.fail(`task-context dependencies: expected ${fmt(expDeps)}, service ${fmt(svcDeps)}`);
    }
    this.checkWarnings(counter());
  }

  async opKeys() {
    const leader = this.given.caller.leader;
    const [opts] = this.parseArgs(this.when.args);
    if (opts['--key']) {
      const key = opts['--key'];
      const [, body] = await this.req('GET', `/v1/claims?key=${encodeURIComponent(key)}`, null, { secret: this.admin() });
      const items = body.items ?? [];
      const owner = opts['--owner'] ?? '';
      const held = items.filter((c) => c.objective_id && `leader:${c.leader}` !== owner);
      const accepted = held.length === 0;
      this.checkOutcome(accepted, accepted ? null : 'key_conflict');
    } else if (opts['--lock']) {
      const oid = fq(leader, opts['--lock']);
      const [st, resp] = await this.req('POST', `/v1/leaders/${leader}/objectives/${oid}/claim`, {},
        { secret: this.caller(), ifMatch: this.versionOf(oid) });
      this.checkOutcome(st < 400, resp.code);
    } else {
      this.fail(`keys op without --key/--lock: ${fmt(this.when.args)}`);
      return;
    }
    this.checkWarnings(counter());
  }

  async opHook() {
    const oid = this._hookTarget();
    if (oid == null) { this.fail('hook target not found in given objectives'); return; }
    const prompt = this.when.stdin ?? '';
    const body = {};
    let m = /Session-override:\s*(.+)/.exec(prompt);
    if (m) body.session_override = m[1].trim();
    m = /Ledger-override:\s*(.+)/.exec(prompt);
    if (m) body.override_reason = m[1].trim();
    const [st, resp] = await this.req('POST', `/v1/leaders/${leaderOf(oid)}/objectives/${oid}/claim`, body,
      { secret: this.caller(), ifMatch: this.versionOf(oid) });
    const cats = counter();
    const expAccepted = this.then.accepted;
    if (st < 400) {
      if (body.override_reason) cats.add('key_override_recorded');
    } else if (resp.code === 'other_session') {
      cats.add('other_session_live');
    } else {
      this.checkOutcome(false, resp.code);
      this.checkWarnings(cats);
      return;
    }
    const accepted = true;
    if (accepted !== expAccepted) this.fail(`hook accepted mismatch: expected ${expAccepted}, service ${accepted}`);
    this.checkWarnings(cats);
  }

  async opLeaderRequest() {
    const [opts] = this.parseArgs(this.when.args);
    const to = opts['--to'] ?? this.given.caller.leader;
    const frm = opts['--from-leader'] ?? '';
    const what = opts['--what'] ?? '';
    const rid = opts['--id'] ?? '';
    const body = { form: 'request', id: fq(to, rid), title: `Cross-leader request from ${frm}`,
      goal_id: 'none', quest: 'misc', no_goal_reason: what, status: 'waiting',
      delivery: 'pending', owner: `leader:${to}` };
    const repeat = parseInt(this.when.repeat ?? 1, 10);
    const steps = []; const codes = []; let accepted = false; let code = null;
    for (let i = 0; i < repeat; i += 1) {
      let cur = body;
      if (i === 1 && this.when.args2) {
        const [opts2] = this.parseArgs(this.when.args2);
        cur = { ...body, title: `Cross-leader request from ${opts2['--from-leader'] ?? frm}`,
          no_goal_reason: opts2['--what'] ?? what };
      }
      const [st, resp] = await this.req('POST', `/v1/leaders/${to}/objectives`, cur, { secret: this.caller() });
      steps.push(st < 400); accepted = st < 400; code = resp.code; codes.push([st, resp.code]);
    }
    if (this.case.row === 'R11') {
      // NOT-1928 translation (see compareState): every submission —
      // first, replay, or different-payload repeat — is refused
      // unsupported_form and stores nothing.
      for (const [st, c] of codes) {
        if (st !== 422 || c !== 'unsupported_form') {
          this.fail(`leader-request retired-form mismatch: expected 422 unsupported_form, service ${st} ${c}`);
        }
      }
      this.checkWarnings(counter());
      return;
    }
    this.checkOutcome(accepted, code);
    this._compareSteps(steps);
    this.checkWarnings(counter());
  }

  async run() {
    try {
      if (!(await this.seed())) return this.failures;
      const op = this.when.op;
      const handlers = {
        validate: () => this.opValidate(),
        'create-child': () => this.opCreate(),
        'create-new': () => this.opCreate(),
        update: () => this.opUpdate(),
        prepare: () => this.opPrepare(),
        check: () => this.opCheck(),
        record: () => this.opRecord(),
        'settle-run-end': () => this.opSettle(),
        goals: () => this.opGoals(),
        'task-context': () => this.opTaskContext(),
        keys: () => this.opKeys(),
        hook: () => this.opHook(),
        'leader-request': () => this.opLeaderRequest(),
      };
      let handler = handlers[op];
      if (!handler && op.startsWith('attempt-')) handler = () => this.opAttempt();
      if (!handler) { this.fail(`no replay mapping for op ${fmt(op)}`); return this.failures; }
      await handler();
      this.compareState();
    } catch (exc) {
      this.fail(`harness error: ${exc?.name}: ${exc?.message}\n${String(exc?.stack ?? exc).slice(-1200)}`);
    }
    return this.failures;
  }
}

export function loadCases(parityDir = PARITY_DIR) {
  const cases = {};
  const dir = join(parityDir, 'cases');
  for (const name of readdirSync(dir).filter((n) => n.endsWith('.json')).sort()) {
    const doc = JSON.parse(readFileSync(join(dir, name), 'utf8'));
    // HF-1 allows unlabeled creation. Replay the original Python input
    // and check the full Node outcome, including warnings and both labels.
    if (parityDir === PARITY_DIR && doc.id === 'R04-refused-new-without-caller') {
      doc.then = JSON.parse(readFileSync(new URL('../test/R04-unlabeled-new.then.json', import.meta.url), 'utf8'));
    }
    // NOT-1984: the vendored R07 case carries the legacy rule that
    // main cannot prepare another session's item. Any chat of the
    // leader may now dispatch, so this prepare is accepted and
    // stores one pending attempt.
    if (parityDir === PARITY_DIR && doc.id === 'R07-refused-prepare-other-sessions-item') {
      doc.then.accepted = true;
      delete doc.then.refusal;
      doc.then.state_after.attempts = [{
        task_id: 'personal/side-owned', state: 'pending', leader: 'personal',
        session: 'claude-rc:fixture-side', runtime: 'codex', slot: 'codex',
        goal_id: 'personal/G1', keys: [], run_id: null, accepted_run_id: null,
      }];
    }
    // NOT-1984: the vendored R08 contrast warns when another live
    // session's item is dispatched. Dispatch now succeeds silently
    // under the leader credential, so no warning is expected.
    if (parityDir === PARITY_DIR && doc.id === 'R08-contrast-dispatch-other-live-session-warns') {
      doc.then.warnings = [];
    }
    cases[doc.id] = doc;
  }
  return cases;
}

export async function runCase(caseDoc, { disableHold = false, mapping = null, parityDir = PARITY_DIR } = {}) {
  const runner = new Runner(caseDoc, { disableHold, mapping, parityDir });
  try {
    await runner.start();
    return await runner.run();
  } finally {
    await runner.close();
  }
}

// NOT-1927: rows whose only refusals were wait-rule refusals; those
// cases are now accepted-with-warning, so the rows legitimately
// have no refused/contrast case left.
const WARNED_ONLY_ROWS = new Set(['R16', 'R17', 'R39']);

// Full replay with coverage accounting, mirroring replay.main():
// every vendored case runs, every coverage row must list vendored
// accepted + refused/contrast cases, accepted-differences stays
// empty. Returns { failuresByCase, replayed, rows }.
export async function replayAll({ wanted = null, disableHold = false, parityDir = PARITY_DIR } = {}) {
  const cases = loadCases(parityDir);
  const mapping = JSON.parse(readFileSync(join(parityDir, 'mapping.json'), 'utf8'));
  const coverage = JSON.parse(readFileSync(join(parityDir, 'coverage.json'), 'utf8'));
  const rows = coverage.rows ?? {};
  const failuresByCase = {};
  const replayed = new Set();
  const ids = wanted ?? [...Object.keys(cases)].sort();
  const rowLines = [];
  for (const cid of ids) {
    const caseDoc = cases[cid];
    if (!caseDoc) { failuresByCase[cid] = ['case not vendored']; continue; }
    replayed.add(cid);
    const failures = await runCase(caseDoc, { disableHold, mapping, parityDir });
    if (failures.length) failuresByCase[cid] = failures;
  }
  for (const row of [...Object.keys(rows)].sort()) {
    const spec = rows[row];
    const listed = [...(spec.accepted ?? []), ...(spec.refused_or_contrast ?? [])];
    for (const cid of listed) {
      if (!(cid in cases)) (failuresByCase[cid] ??= []).push(`coverage row ${row} lists case but file is missing`);
      else if (!replayed.has(cid) && !wanted) (failuresByCase[cid] ??= []).push('case skipped');
    }
    const acc = (spec.accepted ?? []).filter((c) => cases[c]?.kind === 'accepted');
    const ref = (spec.refused_or_contrast ?? []).filter((c) => ['refused', 'contrast'].includes(cases[c]?.kind));
    if (!wanted) {
      if (!acc.length) (failuresByCase[row] ??= []).push(`row ${row} has no accepted case`);
      // NOT-1927: R16/R17/R39 had only wait-rule refusals, which now
      // warn instead of refusing, so those rows are accepted-only.
      if (!ref.length && !WARNED_ONLY_ROWS.has(row)) {
        (failuresByCase[row] ??= []).push(`row ${row} has no refused/contrast case`);
      }
    }
    const total = listed.filter((c) => c in cases).length;
    const status = listed.some((c) => c in failuresByCase) ? 'FAIL' : 'PASS';
    rowLines.push(`${row}: cases=${total} accepted=${acc.length} refused_or_contrast=${ref.length} ${status}`);
  }
  const acceptedDiffs = JSON.parse(readFileSync(join(parityDir, 'accepted-differences.json'), 'utf8') || '[]');
  if (acceptedDiffs.length) {
    failuresByCase['<accepted-differences>'] = ['accepted-differences.json is not empty'];
  }
  return { failuresByCase, replayed, rows, rowLines, cases };
}

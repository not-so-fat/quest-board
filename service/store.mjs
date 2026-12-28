// Quest-service store: SQLite (node:sqlite) state owned by one box.
//
// All domain writes funnel through the same validators, whether they
// arrive as direct POST/PATCH or as POST /transitions/*. Every write
// runs in ONE SQLite transaction that also bumps the leader revision,
// writes the audit row, records the idempotency key and materializes
// the transactional board row — so state and board advance together
// or not at all. A hook (`hooks.beforeBoardWrite`) can inject a
// failure between the state and board writes to prove that.
import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import { MIGRATIONS } from "./migrations.mjs";

export class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
export class StoreUnavailable extends Error {
  constructor(message = "store unavailable") {
    super(message);
    this.code = "store_unavailable";
  }
}

export const KIND_BY_PLURAL = {
  goals: "goal", quests: "quest", objectives: "objective",
  checks: "check", results: "result", asks: "ask", answers: "answer",
};
export const PLURAL_BY_KIND = Object.fromEntries(
  Object.entries(KIND_BY_PLURAL).map(([p, s]) => [s, p]),
);
export const KINDS_PLURAL = Object.keys(KIND_BY_PLURAL);
export const TERMINAL_STATUSES = new Set(["done", "closed", "completed"]);
export const OUTCOMES = ["pass", "fail", "blocked", "inconclusive", "unknown"];
// Fixture-reference vocabularies (agent-box fe36d344 behaviours):
// ledger-check grades records, quest-admission admits quests,
// proactive-check records outcomes.
export const SOURCES = [
  "ledger-check", "quest-admission", "proactive-check", "manual", "service",
];
export const STATUS_WAIT = {
  active: ["none", "run"],
  waiting: ["human", "other", "run"],
  review: ["human", "other"],
  hold: ["human", "other"],
  deferred: ["human", "other"],
  done: ["none"], closed: ["none"], completed: ["none"],
};
const ID_PREFIX = { goal: "G", quest: "Q", objective: "O", check: "C", result: "R", ask: "A", answer: "AN" };

export function stableStringify(v) {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(v[k])}`).join(",")}}`;
}
export const stableHash = (v) =>
  createHash("sha256").update(stableStringify(v)).digest("hex");
export const normalizeKind = (k) => KIND_BY_PLURAL[k] || k;
const isNonEmptyStr = (v) => typeof v === "string" && v.trim().length > 0;
const nowMsOf = (store) => new Date(store.now()).getTime();

function parseRev(v) {
  if (v === undefined || v === null) return null;
  const s = String(v).trim().replace(/^"|"$/g, "").replace(/^rev-/, "").replace(/^W\//, "");
  if (s === "*") return "*";
  const n = Number(s);
  return Number.isInteger(n) ? n : NaN;
}

export class QuestStore {
  constructor(dbPath, { now = () => new Date(), hooks = {} } = {}) {
    this.path = dbPath;
    this.now = now;
    this.hooks = hooks;
    this.available = false;
    this.db = null;
  }

  nowIso() { return new Date(this.now()).toISOString(); }

  open() {
    this.db = new DatabaseSync(this.path);
    this.db.exec("PRAGMA journal_mode=WAL;");
    this.db.exec("PRAGMA synchronous=FULL;");
    this.db.exec("PRAGMA foreign_keys=ON;");
    this.db.exec("PRAGMA busy_timeout=5000;");
    this._migrate();
    this.available = true;
    return this;
  }

  close() {
    if (this.db) { try { this.db.close(); } catch { /* already closed */ } }
    this.db = null;
    this.available = false;
  }

  _migrate() {
    const exists = this.db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='schema_migrations'",
    ).get();
    const done = new Set();
    if (exists) {
      for (const r of this.db.prepare("SELECT version FROM schema_migrations").all()) done.add(r.version);
    }
    for (const m of MIGRATIONS) {
      if (done.has(m.version)) continue;
      this.db.exec("BEGIN");
      try {
        this.db.exec(m.sql);
        this.db.prepare("INSERT INTO schema_migrations(version,name,applied_at) VALUES(?,?,?)")
          .run(m.version, m.name, this.nowIso());
        this.db.exec(`PRAGMA user_version=${m.version}`);
        this.db.exec("COMMIT");
      } catch (e) { this.db.exec("ROLLBACK"); throw e; }
    }
  }

  userVersion() {
    this._assert();
    return this.db.prepare("PRAGMA user_version").get().user_version;
  }
  journalMode() {
    this._assert();
    return this.db.prepare("PRAGMA journal_mode").get().journal_mode;
  }

  _assert() { if (!this.available || !this.db) throw new StoreUnavailable(); }
  setAvailable(v) { this.available = !!v && !!this.db; }

  _tx(fn) {
    this._assert();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (e) {
      try { this.db.exec("ROLLBACK"); } catch { /* tx already gone */ }
      if (e && e.code === "ERR_SQLITE_ERROR" && /constraint|unique/i.test(e.message || "")) {
        throw new ApiError(409, "claim_conflict", e.message);
      }
      throw e;
    }
  }

  revision(leader) {
    this._assert();
    const r = this.db.prepare("SELECT revision FROM leaders WHERE leader=?").get(leader);
    return r ? r.revision : 0;
  }
  revisions() {
    this._assert();
    const out = {};
    for (const r of this.db.prepare("SELECT leader,revision FROM leaders").all()) out[r.leader] = r.revision;
    return out;
  }

  // ---------- row helpers (call inside a tx for writes) ----------
  _row(leader, kind, id) {
    return this.db.prepare(
      "SELECT * FROM entities WHERE leader=? AND kind=? AND id=?",
    ).get(leader, kind, id) || null;
  }
  _record(row) {
    if (!row) return null;
    const data = JSON.parse(row.data_json);
    return {
      ...data,
      leader: row.leader, kind: row.kind, id: row.id,
      parent_id: row.parent_id, goal_id: row.goal_id, quest_id: row.quest_id,
      ask_id: row.ask_id, status: row.status, waiting_on: row.waiting_on,
      rank: row.rank, priority: data.priority ?? row.rank,
      deleted: !!row.deleted, version: row.version,
      created_at: row.created_at, updated_at: row.updated_at,
    };
  }
  get(leader, kind, id) {
    this._assert();
    const row = this._row(leader, normalizeKind(kind), id);
    return row && !row.deleted ? this._record(row) : null;
  }
  list(leader, kind, { goalId, questId, status } = {}) {
    this._assert();
    let sql = "SELECT * FROM entities WHERE leader=? AND kind=? AND deleted=0";
    const args = [leader, normalizeKind(kind)];
    if (goalId) { sql += " AND goal_id=?"; args.push(goalId); }
    if (questId) { sql += " AND quest_id=?"; args.push(questId); }
    if (status) { sql += " AND status=?"; args.push(status); }
    sql += " ORDER BY rank IS NULL, rank, id";
    return this.db.prepare(sql).all(...args).map((r) => this._record(r));
  }
  audit(leader) {
    this._assert();
    return this.db.prepare("SELECT * FROM audit_log WHERE leader=? ORDER BY seq").all(leader)
      .map((r) => ({ ...r, detail: JSON.parse(r.detail_json) }));
  }

  _columns(leader, kind, id, data) {
    const goalId = kind === "goal" ? id
      : (data.goal_id || (kind === "objective" ? data.parent_id : null));
    return {
      parent_id: data.parent_id ?? (goalId && kind !== "goal" ? goalId : null),
      goal_id: goalId ?? null,
      quest_id: kind === "quest" ? id : (data.quest_id ?? null),
      ask_id: data.ask_id ?? null,
      status: data.status ?? (kind === "goal" ? (data.state ?? null) : null),
      waiting_on: data.waiting_on ?? null,
      rank: Number.isInteger(data.rank) ? data.rank
        : (Number.isInteger(data.priority) ? data.priority : null),
      ext_key: data.task_key || data.resource_key || null,
    };
  }

  _insert(leader, kind, data, now) {
    const c = this._columns(leader, kind, data.id, data);
    if (c.ext_key) {
      const clash = this.db.prepare(
        "SELECT id FROM entities WHERE leader=? AND ext_key=? AND deleted=0",
      ).get(leader, c.ext_key);
      if (clash && clash.id !== data.id) {
        throw new ApiError(409, "resource_key_claimed", `key ${c.ext_key} already claimed by ${clash.id}`);
      }
    }
    this.db.prepare(
      `INSERT INTO entities(leader,kind,id,parent_id,goal_id,quest_id,ask_id,status,waiting_on,rank,ext_key,data_json,deleted,version,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,0,1,?,?)`,
    ).run(leader, kind, data.id, c.parent_id, c.goal_id, c.quest_id, c.ask_id,
      c.status, c.waiting_on, c.rank, c.ext_key, JSON.stringify(data), now, now);
    return this._record(this._row(leader, kind, data.id));
  }

  _update(leader, kind, data, now) {
    const c = this._columns(leader, kind, data.id, data);
    this.db.prepare(
      `UPDATE entities SET parent_id=?,goal_id=?,quest_id=?,ask_id=?,status=?,waiting_on=?,rank=?,ext_key=?,data_json=?,version=version+1,updated_at=? WHERE leader=? AND kind=? AND id=?`,
    ).run(c.parent_id, c.goal_id, c.quest_id, c.ask_id, c.status, c.waiting_on,
      c.rank, c.ext_key, JSON.stringify(data), now, leader, kind, data.id);
    return this._record(this._row(leader, kind, data.id));
  }

  _audit(leader, kind, entityId, action, idemKey, detail, revisionAfter, now) {
    this.db.prepare(
      "INSERT INTO audit_log(leader,kind,entity_id,action,idempotency_key,detail_json,revision_after,created_at) VALUES(?,?,?,?,?,?,?,?)",
    ).run(leader, kind, entityId, action, idemKey, JSON.stringify(detail), revisionAfter, now);
  }

  // ---------- validation (the one rule set for every write path) ----------
  _validate(leader, kind, merged, input, { existing = null, allowTerminal = false } = {}) {
    const fail = (code, msg) => { throw new ApiError(422, code, msg); };
    if (["goal", "quest", "objective"].includes(kind) && !isNonEmptyStr(merged.title)) {
      fail("title_required", `${kind} requires a non-empty title`);
    }
    // invalid parent
    if (kind === "goal") {
      if (merged.parent_id) fail("invalid_parent", "goal cannot have a parent");
    } else if (kind === "objective" || kind === "quest") {
      const gid = merged.goal_id || merged.parent_id;
      if (!gid || !this._row(leader, "goal", gid) || this._row(leader, "goal", gid).deleted) {
        fail("invalid_parent", `${kind} requires an existing goal parent, got ${gid ?? "none"}`);
      }
      merged.goal_id = gid;
      if (kind === "objective") merged.parent_id = merged.parent_id || gid;
    } else {
      const qid = merged.quest_id || merged.parent_id;
      if (!qid || !this._row(leader, "quest", qid) || this._row(leader, "quest", qid).deleted) {
        fail("invalid_parent", `${kind} requires an existing quest parent, got ${qid ?? "none"}`);
      }
      merged.quest_id = qid;
      const q = this._record(this._row(leader, "quest", qid));
      if (q.goal_id) merged.goal_id = merged.goal_id || q.goal_id;
      if (merged.ask_id && (!this._row(leader, "ask", merged.ask_id) || this._row(leader, "ask", merged.ask_id).deleted)) {
        fail("invalid_parent", `ask parent ${merged.ask_id} does not exist`);
      }
    }
    // blocked depends_on
    const deps = merged.depends_on ?? [];
    if (!Array.isArray(deps)) fail("blocked_depends_on", "depends_on must be an array");
    for (const d of deps) {
      const depId = typeof d === "string" ? d : d.id;
      const depKind = normalizeKind((typeof d === "object" && d.kind) || "quest");
      const row = depId && this._row(leader, depKind, depId);
      const rec = row && !row.deleted ? this._record(row) : null;
      const satisfied = rec && (TERMINAL_STATUSES.has(rec.status) || rec.done === true || rec.outcome === "pass" || rec.state === "done");
      if (!satisfied) fail("blocked_depends_on", `dependency ${depId} is not satisfied`);
    }
    // protected auto-start
    if ((merged.protected === true || merged.protect_auto_start === true || merged.protected_auto_start === true)
      && (input.auto_start === true || input.start === true)) {
      fail("protected_auto_start", "protected entity cannot auto-start");
    }
    // direct close
    const terminalTarget = TERMINAL_STATUSES.has(merged.status)
      || (kind === "goal" && merged.state === "done");
    if (terminalTarget && !allowTerminal) {
      fail("direct_close", "terminal state must be reached via record transition with evidence");
    }
    // empty owner ask
    if (kind === "ask") {
      const q = merged.question ?? merged.text ?? merged.ask ?? merged.title;
      const ownerAsk = merged.audience === "owner" || merged.owner === true || merged.to === "owner" || merged.ask_to === "owner";
      if (ownerAsk && !isNonEmptyStr(q)) fail("empty_owner_ask", "owner ask requires a non-empty question");
      if (!ownerAsk && !isNonEmptyStr(q)) fail("empty_ask", "ask requires a non-empty question");
      merged.question = merged.question ?? q;
    }
    // invalid source / outcome
    if (input.outcome !== undefined && !OUTCOMES.includes(input.outcome)) {
      fail("invalid_outcome", `outcome must be one of ${OUTCOMES.join(",")}`);
    }
    if (merged.outcome !== undefined && !OUTCOMES.includes(merged.outcome)) {
      fail("invalid_outcome", `outcome must be one of ${OUTCOMES.join(",")}`);
    }
    if (input.source !== undefined && !SOURCES.includes(input.source)) {
      fail("invalid_source", `source must be one of ${SOURCES.join(",")}`);
    }
    if (["result", "check"].includes(kind) && !allowTerminal) {
      if (!SOURCES.includes(merged.source)) fail("invalid_source", `${kind} requires a valid source`);
      if (!OUTCOMES.includes(merged.outcome)) fail("invalid_outcome", `${kind} requires a valid outcome`);
    }
    // status/wait pair (quests)
    if (kind === "quest") {
      const status = merged.status ?? "active";
      if (!(status in STATUS_WAIT)) fail("invalid_status", `unknown quest status ${status}`);
      merged.status = status;
      if (merged.waiting_on === undefined || merged.waiting_on === null) {
        merged.waiting_on = TERMINAL_STATUSES.has(status) ? "none" : "none";
      }
      if (!STATUS_WAIT[status].includes(merged.waiting_on)) {
        fail("status_wait_pair", `status ${status} cannot pair with waiting_on ${merged.waiting_on}`);
      }
    }
    void existing;
    return merged;
  }

  _waitBookkeeping(merged, existing, now) {
    const before = existing ? { status: existing.status, waiting_on: existing.waiting_on } : null;
    const changed = !existing || before.status !== merged.status || before.waiting_on !== merged.waiting_on;
    const waiting = merged.waiting_on && merged.waiting_on !== "none"
      && !TERMINAL_STATUSES.has(merged.status);
    if (waiting && !merged.waiting_since) merged.waiting_since = now;
    if (!waiting) merged.waiting_since = null;
    if (changed && merged.status) {
      merged.wait_history = [
        ...(Array.isArray(merged.wait_history) ? merged.wait_history.filter((h) => h && typeof h === "object") : []),
        { status: merged.status, waiting_on: merged.waiting_on ?? null, at: now, waiting_since: merged.waiting_since ?? null },
      ];
    }
    return merged;
  }

  // ---------- generic write envelope: tx + idempotency + revision + board ----------
  _write({ leader, idemKey, hashInput, ifMatch, requireIfMatch = false }, mutator) {
    this._assert();
    if (!isNonEmptyStr(idemKey)) throw new ApiError(400, "idempotency_key_required", "Idempotency-Key header is required on writes");
    const hash = stableHash(hashInput);
    return this._tx(() => {
      const prior = this.db.prepare("SELECT * FROM idempotency WHERE leader=? AND idem_key=?").get(leader, idemKey);
      if (prior) {
        if (prior.request_hash !== hash) throw new ApiError(409, "idempotency_key_conflict", "Idempotency-Key reused with a different body");
        return { status: prior.status, body: JSON.parse(prior.response_json), replay: true };
      }
      const curRev = this.revision(leader);
      if (ifMatch === undefined || ifMatch === null || ifMatch === "") {
        if (requireIfMatch) throw new ApiError(428, "if_match_required", "If-Match header is required on this write");
      } else {
        const want = parseRev(ifMatch);
        if (want !== "*" && want !== curRev) {
          throw new ApiError(412, "stale_revision", `If-Match ${ifMatch} does not match current revision ${curRev}`);
        }
      }
      const now = this.nowIso();
      const result = mutator({ leader, now, curRev, idemKey });
      const bump = result.bumpRevision !== false;
      const newRev = bump ? curRev + 1 : curRev;
      result.body.revision = newRev;
      if (bump) {
        this.db.prepare(
          `INSERT INTO leaders(leader,revision,created_at,updated_at) VALUES(?,?,?,?)
           ON CONFLICT(leader) DO UPDATE SET revision=excluded.revision, updated_at=excluded.updated_at`,
        ).run(leader, newRev, now, now);
        // Failure-injection point: state rows above, board row below.
        try { this.hooks.beforeBoardWrite?.(leader); }
        catch (e) { throw new ApiError(500, "board_write_failed", `board write failed: ${e.message}`); }
        this._materialize(leader, newRev, now);
      }
      this.db.prepare("INSERT INTO idempotency(leader,idem_key,request_hash,status,response_json,created_at) VALUES(?,?,?,?,?,?)")
        .run(leader, idemKey, hash, result.status, JSON.stringify(result.body), now);
      return { status: result.status, body: result.body, replay: false };
    });
  }

  _materialize(leader, revision, now) {
    const snapshot = this._buildBoard(leader, revision, now);
    this.db.prepare(
      `INSERT INTO board_snapshots(leader,revision,snapshot_json,updated_at) VALUES(?,?,?,?)
       ON CONFLICT(leader) DO UPDATE SET revision=excluded.revision,snapshot_json=excluded.snapshot_json,updated_at=excluded.updated_at`,
    ).run(leader, revision, JSON.stringify(snapshot), now);
    return snapshot;
  }

  board(leader) {
    this._assert();
    const row = this.db.prepare("SELECT * FROM board_snapshots WHERE leader=?").get(leader);
    if (row) return { revision: row.revision, snapshot: JSON.parse(row.snapshot_json) };
    const rev = this.revision(leader);
    return { revision: rev, snapshot: this._buildBoard(leader, rev, this.nowIso()) };
  }

  _buildBoard(leader, revision, now) {
    const goals = this.list(leader, "goal");
    const byGoal = (kind) => {
      const m = new Map();
      for (const e of this.list(leader, kind)) {
        const k = e.goal_id || e.parent_id;
        if (!m.has(k)) m.set(k, []);
        m.get(k).push(e);
      }
      return m;
    };
    const objectives = byGoal("objective");
    const quests = byGoal("quest");
    const children = (kind) => {
      const m = new Map();
      for (const e of this.list(leader, kind)) {
        if (!m.has(e.quest_id)) m.set(e.quest_id, []);
        m.get(e.quest_id).push(e);
      }
      return m;
    };
    const checks = children("check"), results = children("result");
    const asks = children("ask"), answers = children("answer");
    const nowMs = new Date(now).getTime();
    const groupFor = (q) => {
      if (q.group && !q.status) return q.group;
      if (TERMINAL_STATUSES.has(q.status)) return "done";
      if (q.status === "active" && q.waiting_on === "run") return "in-flight";
      if (q.status === "active") return "left-to-do";
      if ((q.status === "waiting" || q.status === "review") && q.waiting_on === "human") return "needs-you";
      if (q.status === "review") return "needs-you";
      return "waiting";
    };
    const goalViews = goals.map((g) => {
      const { objectives: _o, quests: _q, done: _d, ...rest } = g;
      const qs = (quests.get(g.id) || []).map((q) => {
        const questAsks = asks.get(q.id) || [];
        const questAnswers = answers.get(q.id) || [];
        const latestAsk = questAsks[questAsks.length - 1];
        const latestAnswer = [...questAnswers].reverse().find((a) => !a.deferred);
        const view = {
          ...q,
          group: groupFor(q),
          evidence: Array.isArray(q.evidence) ? q.evidence : [],
          ask: q.ask ?? latestAsk?.question ?? latestAsk?.text,
          latest_answer: q.latest_answer ?? latestAnswer?.text ?? latestAnswer?.answer,
          telemetry: q.telemetry ?? "unknown",
          telemetry_status: q.telemetry ? "present" : "unknown",
          wait_age_ms: q.waiting_since && !Number.isNaN(Date.parse(q.waiting_since))
            ? Math.max(0, nowMs - Date.parse(q.waiting_since)) : null,
          checks: checks.get(q.id) || [],
          results: results.get(q.id) || [],
          asks: questAsks,
          answers: questAnswers,
        };
        if (view.ask === undefined) delete view.ask;
        if (view.latest_answer === undefined) delete view.latest_answer;
        return view;
      });
      return {
        ...rest,
        objectives: (objectives.get(g.id) || []).map((o) => ({ ...o })),
        quests: qs.filter((q) => !TERMINAL_STATUSES.has(q.status)),
        done: qs.filter((q) => TERMINAL_STATUSES.has(q.status))
          .map((q) => ({ id: q.id, title: q.title, date: q.closed_at || q.date || q.updated_at })),
      };
    });
    return {
      schema: "quest-board-snapshot/1",
      generated_at: now,
      revision,
      leader,
      title: `Quest board — ${leader}`,
      owner: { name: leader },
      goals: goalViews,
    };
  }

  // ---------- entity writes ----------
  _genId(kind) { return `${ID_PREFIX[kind]}-${randomUUID().slice(0, 8)}`; }

  _grade(leader, questId, items, defSource, defOutcome, now) {
    let graded = 0, duplicates = 0;
    const keys = [];
    for (const raw of items) {
      const item = typeof raw === "string" ? { text: raw } : raw;
      const source = item.source || defSource;
      const key = item.key || item.id || item.evidence_key || item.text;
      if (!source || !key) continue;
      if (!SOURCES.includes(source)) throw new ApiError(422, "invalid_source", `source must be one of ${SOURCES.join(",")}`);
      const outcome = item.outcome || defOutcome;
      if (outcome !== undefined && !OUTCOMES.includes(outcome)) {
        throw new ApiError(422, "invalid_outcome", `outcome must be one of ${OUTCOMES.join(",")}`);
      }
      keys.push({ source, key });
      const existing = this.db.prepare(
        "SELECT * FROM graded_evidence WHERE leader=? AND source=? AND evidence_key=?",
      ).get(leader, source, String(key));
      if (existing) { duplicates++; continue; }
      this.db.prepare("INSERT INTO graded_evidence(leader,source,evidence_key,outcome,entity_kind,entity_id,created_at) VALUES(?,?,?,?,?,?,?)")
        .run(leader, source, String(key), outcome ?? "unknown", "quest", questId, now);
      graded++;
    }
    return { graded, duplicates, keys };
  }

  _gradeCount(leader, questId) {
    return this.db.prepare("SELECT COUNT(*) AS n FROM graded_evidence WHERE leader=? AND entity_id=?").get(leader, questId).n;
  }

  _applyAnswerEffects(leader, answerData, now, newRev) {
    const merged = { ...answerData };
    let askRow = merged.ask_id ? this._row(leader, "ask", merged.ask_id) : null;
    if (!askRow && merged.quest_id) {
      const open = this.list(leader, "ask", { questId: merged.quest_id });
      const last = open[open.length - 1];
      if (last) { askRow = this._row(leader, "ask", last.id); merged.ask_id = last.id; }
    }
    if (merged.ask_id && !askRow) throw new ApiError(422, "invalid_parent", `ask ${merged.ask_id} does not exist`);
    const text = merged.text ?? merged.answer ?? merged.value;
    if (!isNonEmptyStr(text)) throw new ApiError(422, "empty_answer", "answer requires non-empty text");
    merged.text = text;
    const recRow = this._insert(leader, "answer", merged, now);
    this._audit(leader, "answer", merged.id, merged.deferred ? "answer_deferred" : "answer", null,
      { ask_id: merged.ask_id, quest_id: merged.quest_id, deferred: !!merged.deferred }, newRev, now);
    if (askRow) {
      const ask = this._record(askRow);
      ask.history = [...(Array.isArray(ask.history) ? ask.history : []),
        { answer_id: merged.id, text, deferred: !!merged.deferred, at: now }];
      if (!merged.deferred) ask.latest_answer = text;
      ask.status = merged.deferred ? (ask.status || "open") : "answered";
      this._update(leader, "ask", ask, now);
    }
    // Deferred answers keep the wait; a real answer clears it.
    if (!merged.deferred && merged.quest_id) {
      const qRow = this._row(leader, "quest", merged.quest_id);
      if (qRow) {
        const q = this._record(qRow);
        q.latest_answer = text;
        if (q.waiting_on && q.waiting_on !== "none") {
          q.status = q.status === "done" ? q.status : "active";
          q.waiting_on = "none";
          q.waiting_since = null;
          q.wait_history = [...(Array.isArray(q.wait_history) ? q.wait_history : []),
            { status: q.status, waiting_on: "none", at: now, waiting_since: null, cleared_by: merged.id }];
        }
        this._update(leader, "quest", q, now);
      }
    }
    return recRow;
  }

  create(leader, plural, input, opts = {}) {
    const kind = normalizeKind(plural);
    const body = unwrap(input);
    return this._write({ leader, ...opts, hashInput: { op: "create", kind, body } }, ({ now, curRev, idemKey }) => {
      const data = { ...body };
      if (!data.id) data.id = this._genId(kind);
      const embeddedObjectives = kind === "goal" && Array.isArray(data.objectives) ? data.objectives : null;
      const embeddedQuests = kind === "goal" && Array.isArray(data.quests) ? data.quests : null;
      delete data.objectives; delete data.quests; delete data.done;
      if (kind === "answer") {
        const validated = this._validateAnswerParent(leader, data);
        const rec = this._applyAnswerEffects(leader, validated, now, curRev + 1);
        return { status: 201, body: { entity: rec } };
      }
      // Pre-validate parent before insert for non-answer kinds needs goal
      // row to exist for quest/objective children: goal itself is fine.
      const merged = this._validate(leader, kind, { ...data }, data, {});
      this._waitBookkeeping(merged, null, now);
      if (kind === "quest" && merged.evidence !== undefined && !Array.isArray(merged.evidence)) merged.evidence = [merged.evidence];
      const rec = this._insert(leader, kind, merged, now);
      this._audit(leader, kind, merged.id, "create", idemKey, { kind }, curRev + 1, now);
      if (embeddedObjectives) for (const o of embeddedObjectives) {
        const od = this._validate(leader, "objective", { ...o, goal_id: merged.id }, o, {});
        this._insert(leader, "objective", od, now);
      }
      if (embeddedQuests) for (const q of embeddedQuests) {
        const qd = this._validate(leader, "quest", { ...q, goal_id: merged.id }, q, {});
        this._waitBookkeeping(qd, null, now);
        this._insert(leader, "quest", qd, now);
      }
      if (["result", "check"].includes(kind)) this._flagIfNonPass(leader, merged, now, curRev + 1, idemKey);
      return { status: 201, body: { entity: rec, kind } };
    });
  }

  _validateAnswerParent(leader, data) {
    const merged = { ...data };
    const qid = merged.quest_id || merged.parent_id;
    if (merged.ask_id) {
      const ask = this._row(leader, "ask", merged.ask_id);
      if (!ask || ask.deleted) throw new ApiError(422, "invalid_parent", `ask ${merged.ask_id} does not exist`);
      const askRec = this._record(ask);
      merged.quest_id = merged.quest_id || askRec.quest_id;
      merged.goal_id = merged.goal_id || askRec.goal_id;
    }
    void qid; void leader;
    return merged;
  }

  _flagIfNonPass(leader, merged, now, newRev, idemKey) {
    if (!merged.quest_id || !merged.outcome || merged.outcome === "pass") return;
    const row = this._row(leader, "quest", merged.quest_id);
    if (!row || row.deleted) return;
    const q = this._record(row);
    q.flagged = true;
    q.flag_outcome = merged.outcome;
    q.flags = [...(Array.isArray(q.flags) ? q.flags : []),
      { outcome: merged.outcome, source: merged.source, at: now, entity_id: merged.id }];
    this._update(leader, "quest", q, now);
    this._audit(leader, "quest", q.id, "flagged_non_pass", idemKey, { outcome: merged.outcome }, newRev, now);
  }

  patch(leader, plural, id, input, opts = {}) {
    const kind = normalizeKind(plural);
    const body = unwrap(input);
    if (body.patch && typeof body.patch === "object") Object.assign(body, body.patch);
    delete body.patch;
    return this._write({ leader, requireIfMatch: true, ...opts, hashInput: { op: "patch", kind, id, body } }, ({ now, curRev, idemKey }) => {
      const row = this._row(leader, kind, id);
      if (!row || row.deleted) throw new ApiError(404, "not_found", `${kind} ${id} not found`);
      const existing = this._record(row);
      const merged = this._validate(leader, kind, { ...existing, ...body, id }, body, { existing });
      this._waitBookkeeping(merged, existing, now);
      const rec = this._update(leader, kind, merged, now);
      this._audit(leader, kind, id, "patch", idemKey, { patch: body }, curRev + 1, now);
      return { status: 200, body: { entity: rec, kind } };
    });
  }

  transition(leader, name, input, opts = {}) {
    const body = unwrap(input);
    if (name === "admit") {
      const kind = normalizeKind(body.kind || body.entity_kind || "quest");
      const { kind: _k, entity_kind: _ek, ...fields } = body;
      return this.create(leader, PLURAL_BY_KIND[kind], fields, opts);
    }
    if (name === "update") {
      const kind = normalizeKind(body.kind || body.entity_kind || "quest");
      const id = body.id || body.entity_id;
      const { kind: _k, entity_kind: _ek, id: _i, entity_id: _ei, patch, ...fields } = body;
      return this.patch(leader, PLURAL_BY_KIND[kind], id, patch ? { patch } : fields, opts);
    }
    if (name === "answer") {
      const fields = { ...body };
      delete fields.kind; delete fields.entity_kind;
      if (!fields.id) fields.id = this._genId("answer");
      return this._write({ leader, ...opts, hashInput: { op: "answer", body } }, ({ now, curRev, idemKey }) => {
        const validated = this._validateAnswerParent(leader, fields);
        const rec = this._applyAnswerEffects(leader, validated, now, curRev + 1);
        this._audit(leader, "answer", rec.id, "transition_answer", idemKey, {}, curRev + 1, now);
        return { status: 201, body: { entity: rec } };
      });
    }
    if (name === "record") return this._recordTransition(leader, body, opts);
    throw new ApiError(404, "not_found", `unknown transition ${name}`);
  }

  _recordTransition(leader, body, opts) {
    return this._write({ leader, ...opts, hashInput: { op: "record", body } }, ({ now, curRev, idemKey }) => {
      const kind = normalizeKind(body.kind || body.entity_kind || "quest");
      const questId = body.quest_id || body.id || body.entity_id;
      const qRow = questId && this._row(leader, "quest", questId);
      // Recording against a check/result targets its quest.
      let targetQuestId = questId;
      if (kind !== "quest" && body.id) {
        const t = this._row(leader, kind, body.id);
        if (!t || t.deleted) throw new ApiError(404, "not_found", `${kind} ${body.id} not found`);
        targetQuestId = this._record(t).quest_id;
      }
      if (!targetQuestId || !this._row(leader, "quest", targetQuestId) || this._row(leader, "quest", targetQuestId).deleted) {
        throw new ApiError(422, "invalid_parent", `record requires an existing quest, got ${targetQuestId ?? "none"}`);
      }
      if (body.status === undefined || body.waiting_on === undefined || body.waiting_on === null) {
        throw new ApiError(422, "status_wait_pair_required", "record requires paired status and waiting_on");
      }
      if (body.outcome !== undefined && !OUTCOMES.includes(body.outcome)) {
        throw new ApiError(422, "invalid_outcome", `outcome must be one of ${OUTCOMES.join(",")}`);
      }
      if (body.source !== undefined && !SOURCES.includes(body.source)) {
        throw new ApiError(422, "invalid_source", `source must be one of ${SOURCES.join(",")}`);
      }
      const items = [];
      if (Array.isArray(body.evidence)) items.push(...body.evidence);
      const evKey = body.evidence_key || body.result_key;
      if (evKey && !items.some((i) => (typeof i === "object" && (i.key || i.id) === evKey))) {
        items.push({ key: evKey, source: body.source, outcome: body.outcome, text: body.evidence_text || evKey });
      }
      if (body.outcome !== undefined && items.length === 0) {
        throw new ApiError(422, "missing_evidence", "record with an outcome requires evidence");
      }
      const quest = this._record(this._row(leader, "quest", targetQuestId));
      const grading = this._previewGrade(leader, items, body.source, body.outcome);
      const allDuplicate = grading.keys.length > 0 && grading.duplicateKeys === grading.keys.length;
      const pairSame = quest.status === body.status && quest.waiting_on === body.waiting_on;
      if (allDuplicate && pairSame && body.outcome !== undefined) {
        return {
          status: 200, bumpRevision: false,
          body: { entity: quest, result: null, graded: 0, duplicate_grade: true, flagged: !!quest.flagged },
        };
      }
      const g = this._grade(leader, targetQuestId, items, body.source, body.outcome, now);
      const allowTerminal = TERMINAL_STATUSES.has(body.status);
      const merged = this._validate(leader, "quest",
        { ...quest, status: body.status, waiting_on: body.waiting_on }, body, { existing: quest, allowTerminal });
      this._waitBookkeeping(merged, quest, now);
      const evTexts = items.map((i) => (typeof i === "string" ? i : (i.text || i.key || i.id))).filter(Boolean);
      merged.evidence = [...new Set([...(Array.isArray(quest.evidence) ? quest.evidence : []), ...evTexts])];
      if (body.outcome !== undefined && body.outcome !== "pass") {
        merged.flagged = true;
        merged.flag_outcome = body.outcome;
        merged.flags = [...(Array.isArray(quest.flags) ? quest.flags : []),
          { outcome: body.outcome, source: body.source, at: now }];
      }
      if (allowTerminal && body.outcome === "pass") {
        merged.flagged = false;
        merged.closed_at = now;
      }
      merged.grade_count = this._gradeCount(leader, targetQuestId) + g.graded
        - (this._gradeCount(leader, targetQuestId) > 0 && g.graded > 0 ? 0 : 0);
      // grade_count recomputed after grading inserts below; fix post-insert:
      const updated = this._update(leader, "quest", merged, now);
      merged.grade_count = this._gradeCount(leader, targetQuestId);
      updated.grade_count = merged.grade_count;
      // persist corrected grade_count without version bump semantics mattering
      this.db.prepare("UPDATE entities SET data_json=? WHERE leader=? AND kind='quest' AND id=?")
        .run(JSON.stringify({ ...JSON.parse(this._row(leader, "quest", targetQuestId).data_json), grade_count: merged.grade_count }), leader, targetQuestId);
      updated.evidence = merged.evidence;
      let result = null;
      if (body.outcome !== undefined && g.graded > 0) {
        const rid = body.result_id || this._genId("result");
        const rdata = {
          id: rid, title: body.result_title || `Recorded outcome for ${targetQuestId}`,
          quest_id: targetQuestId, goal_id: quest.goal_id,
          source: body.source, outcome: body.outcome,
          evidence: evTexts, evidence_key: evKey || grading.keys[0]?.key,
          status: body.outcome, waiting_on: "none",
        };
        if (this._row(leader, "result", rid)) result = this._record(this._row(leader, "result", rid));
        else result = this._insert(leader, "result", rdata, now);
      }
      this._audit(leader, "quest", targetQuestId, "record", idemKey,
        { status: body.status, waiting_on: body.waiting_on, outcome: body.outcome, source: body.source, graded: g.graded, duplicates: g.duplicates }, curRev + 1, now);
      return {
        status: 200,
        body: { entity: this.get(leader, "quest", targetQuestId), result, graded: g.graded, duplicate_grade: g.graded === 0 && g.duplicates > 0, flagged: !!(merged.flagged) },
      };
    });
  }

  _previewGrade(leader, items, defSource, defOutcome) {
    let duplicateKeys = 0; const keys = [];
    for (const raw of items) {
      const item = typeof raw === "string" ? { text: raw } : raw;
      const source = item.source || defSource;
      const key = item.key || item.id || item.evidence_key || item.text;
      if (!source || !key) continue;
      keys.push({ source, key: String(key) });
      const existing = this.db.prepare("SELECT 1 FROM graded_evidence WHERE leader=? AND source=? AND evidence_key=?")
        .get(leader, source, String(key));
      if (existing) duplicateKeys++;
      void defOutcome;
    }
    return { keys, duplicateKeys };
  }

  // ---------- imports ----------
  stageImport(rawBuffer, parsedBody) {
    this._assert();
    const manifest = extractManifest(parsedBody);
    validateManifest(manifest);
    const id = `imp-${randomUUID().slice(0, 8)}`;
    const now = this.nowIso();
    const sha = createHash("sha256").update(rawBuffer).digest("hex");
    this._tx(() => {
      this.db.prepare("INSERT INTO imports(id,status,manifest_json,raw_blob,raw_sha256,created_at,updated_at) VALUES(?,?,?,?,?,?,?)")
        .run(id, "staged", JSON.stringify(manifest), rawBuffer, sha, now, now);
    });
    return this.getImport(id);
  }

  replaceImport(id, rawBuffer, parsedBody) {
    this._assert();
    const manifest = extractManifest(parsedBody);
    validateManifest(manifest);
    const now = this.nowIso();
    const sha = createHash("sha256").update(rawBuffer).digest("hex");
    this._tx(() => {
      const row = this.db.prepare("SELECT * FROM imports WHERE id=?").get(id);
      if (!row) throw new ApiError(404, "not_found", `import ${id} not found`);
      if (row.status !== "staged") throw new ApiError(409, "import_not_staged", `import is ${row.status}`);
      this.db.prepare("UPDATE imports SET manifest_json=?,raw_blob=?,raw_sha256=?,updated_at=? WHERE id=?")
        .run(JSON.stringify(manifest), rawBuffer, sha, now, id);
    });
    return this.getImport(id);
  }

  getImport(id) {
    this._assert();
    const row = this.db.prepare("SELECT * FROM imports WHERE id=?").get(id);
    if (!row) return null;
    const manifest = JSON.parse(row.manifest_json);
    const counts = {};
    for (const [leader, entry] of Object.entries(manifest.leaders || {})) {
      counts[leader] = {};
      for (const p of KINDS_PLURAL) counts[leader][p] = (entry[p] || []).length;
      counts[leader].deletions = (entry.deletions || []).length;
    }
    return {
      id: row.id, status: row.status, manifest,
      leaders: Object.keys(manifest.leaders || {}), counts,
      original_sha256: row.raw_sha256,
      original_bytes: row.raw_blob ? row.raw_blob.length : 0,
      result: row.result_json ? JSON.parse(row.result_json) : null,
      created_at: row.created_at, updated_at: row.updated_at,
    };
  }

  abortImport(id) {
    this._assert();
    const now = this.nowIso();
    this._tx(() => {
      const row = this.db.prepare("SELECT * FROM imports WHERE id=?").get(id);
      if (!row) throw new ApiError(404, "not_found", `import ${id} not found`);
      if (row.status === "activated") throw new ApiError(409, "import_activated", "activated import cannot abort");
      if (row.status === "staged") {
        this.db.prepare("UPDATE imports SET status='aborted',updated_at=? WHERE id=?").run(now, id);
      }
    });
    return this.getImport(id);
  }

  activateImport(id, opts = {}) {
    this._assert();
    if (!isNonEmptyStr(opts.idemKey)) throw new ApiError(400, "idempotency_key_required", "Idempotency-Key header is required on writes");
    return this._tx(() => {
      const row = this.db.prepare("SELECT * FROM imports WHERE id=?").get(id);
      if (!row) throw new ApiError(404, "not_found", `import ${id} not found`);
      if (row.status === "activated") {
        return { status: 200, body: { ...(row.result_json ? JSON.parse(row.result_json) : {}), replay: true }, replay: true };
      }
      if (row.status !== "staged") throw new ApiError(409, "import_not_staged", `import is ${row.status}`);
      const manifest = JSON.parse(row.manifest_json);
      validateManifest(manifest);
      const now = this.nowIso();
      const hash = stableHash({ op: "activate", id, manifest });
      const prior = this.db.prepare("SELECT * FROM idempotency WHERE leader='*' AND idem_key=?").get(opts.idemKey);
      if (prior && prior.request_hash !== hash) throw new ApiError(409, "idempotency_key_conflict", "Idempotency-Key reused with a different body");
      const result = { import_id: id, leaders: {} };
      // Validate cross-references for the whole batch before mutating:
      // parent refs checked against batch ids or existing rows.
      for (const [leader, entry] of Object.entries(manifest.leaders)) {
        validateBatchRefs(this, leader, entry);
      }
      for (const [leader, entry] of Object.entries(manifest.leaders)) {
        const curRev = this.revision(leader);
        // Apply entities (parents first).
        for (const plural of ["goals", "objectives", "quests", "checks", "results", "asks", "answers"]) {
          const kind = KIND_BY_PLURAL[plural];
          for (const raw of entry[plural] || []) {
            const data = { ...raw };
            if (kind === "quest") this._waitBookkeeping(data, null, now);
            if (this._row(leader, kind, data.id)) {
              this._update(leader, kind, data, now);
            } else {
              this._insert(leader, kind, data, now);
            }
            this._audit(leader, kind, data.id, "import_activate", opts.idemKey, { import_id: id }, curRev + 1, now);
          }
        }
        for (const del of entry.deletions || []) {
          const kind = normalizeKind(del.kind);
          const r = this._row(leader, kind, del.id);
          if (r && !r.deleted) {
            this.db.prepare("UPDATE entities SET deleted=1,updated_at=? WHERE leader=? AND kind=? AND id=?")
              .run(now, leader, kind, del.id);
            this._audit(leader, kind, del.id, "import_delete", opts.idemKey, { import_id: id }, curRev + 1, now);
          }
        }
        if (Array.isArray(entry.history)) {
          this._audit(leader, null, null, "import_history", opts.idemKey, { import_id: id, history: entry.history }, curRev + 1, now);
        }
        const newRev = curRev + 1;
        this.db.prepare(
          `INSERT INTO leaders(leader,revision,created_at,updated_at) VALUES(?,?,?,?)
           ON CONFLICT(leader) DO UPDATE SET revision=excluded.revision,updated_at=excluded.updated_at`,
        ).run(leader, newRev, now, now);
        try { this.hooks.beforeBoardWrite?.(leader); }
        catch (e) { throw new ApiError(500, "board_write_failed", `board write failed: ${e.message}`); }
        this._materialize(leader, newRev, now);
        result.leaders[leader] = {
          revision: newRev,
          counts: Object.fromEntries(KINDS_PLURAL.map((p) => [p, (entry[p] || []).length])),
        };
      }
      this.db.prepare("UPDATE imports SET status='activated',result_json=?,updated_at=? WHERE id=?")
        .run(JSON.stringify(result), now, id);
      this.db.prepare("INSERT INTO idempotency(leader,idem_key,request_hash,status,response_json,created_at) VALUES('*',?,?,?,?,?)")
        .run(opts.idemKey, hash, 200, JSON.stringify(result), now);
      return { status: 200, body: result, replay: false };
    });
  }

  // ---------- backup / restore (+ journal) ----------
  backupTo(destPath, journalPath) {
    this._assert();
    if (fs.existsSync(destPath)) fs.unlinkSync(destPath);
    for (const suffix of ["-wal", "-shm"]) if (fs.existsSync(destPath + suffix)) fs.unlinkSync(destPath + suffix);
    this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    const esc = destPath.replace(/'/g, "''");
    this.db.exec(`VACUUM INTO '${esc}';`);
    const journal = {
      exported_at: this.nowIso(),
      revisions: this.revisions(),
      audit: this.db.prepare("SELECT leader,kind,entity_id,action,idempotency_key,detail_json,revision_after,created_at FROM audit_log ORDER BY seq").all()
        .map((r) => ({ ...r, detail: JSON.parse(r.detail_json) })),
    };
    if (journalPath) fs.writeFileSync(journalPath, JSON.stringify(journal, null, 2));
    return { destPath, journalPath: journalPath || null, revisions: journal.revisions };
  }

  static restoreFrom(backupPath, journalPath, opts = {}) {
    const store = new QuestStore(backupPath, opts);
    store.open();
    if (journalPath && fs.existsSync(journalPath)) {
      const journal = JSON.parse(fs.readFileSync(journalPath, "utf8"));
      const revs = store.revisions();
      for (const [leader, rev] of Object.entries(journal.revisions || {})) {
        if (!leader.startsWith("__") && revs[leader] !== undefined && revs[leader] !== rev) {
          // Journal may be ahead of a point-in-time backup only if the
          // caller exported it at backup time; a mismatch is an error
          // only when the journal claims this leader at a lower rev
          // than the backup holds is impossible — treat any mismatch
          // as a failed restore rather than silently diverging.
          throw new Error(`journal revision mismatch for ${leader}: journal ${rev} vs backup ${revs[leader]}`);
        }
      }
    }
    return store;
  }
}

function unwrap(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new ApiError(400, "invalid_body", "request body must be a JSON object");
  }
  if (input.data && typeof input.data === "object" && !input.title && !input.id) {
    return { ...input.data };
  }
  return { ...input };
}

export function extractManifest(body) {
  if (!body || typeof body !== "object") throw new ApiError(422, "invalid_manifest", "manifest must be an object");
  const m = body.manifest && typeof body.manifest === "object" ? body.manifest : body;
  return m;
}

export function validateManifest(manifest) {
  const fail = (code, msg) => { throw new ApiError(422, code, msg); };
  if (!manifest || typeof manifest !== "object") fail("invalid_manifest", "manifest must be an object");
  if (manifest.complete !== true) fail("partial_manifest", "manifest is partial: complete must be true");
  if (!manifest.leaders || typeof manifest.leaders !== "object" || Array.isArray(manifest.leaders)
    || Object.keys(manifest.leaders).length === 0) {
    fail("partial_manifest", "manifest is partial: leaders must be a non-empty object");
  }
  if (manifest.expected_leaders) {
    for (const l of manifest.expected_leaders) {
      if (!(l in manifest.leaders)) fail("partial_manifest", `manifest is partial: missing leader ${l}`);
    }
  }
  for (const [leader, entry] of Object.entries(manifest.leaders)) {
    if (!entry || typeof entry !== "object") fail("partial_manifest", `leader ${leader} entry must be an object`);
    if (entry.complete !== true) fail("partial_manifest", `leader ${leader} is partial: complete must be true`);
    for (const plural of KINDS_PLURAL) {
      if (!Array.isArray(entry[plural])) fail("partial_manifest", `leader ${leader} is partial: missing ${plural} array`);
    }
    if (entry.deletions !== undefined && !Array.isArray(entry.deletions)) fail("invalid_manifest", `leader ${leader} deletions must be an array`);
    if (entry.history !== undefined && !Array.isArray(entry.history)) fail("invalid_manifest", `leader ${leader} history must be an array`);
    const seen = new Map();
    for (const plural of KINDS_PLURAL) {
      const kind = KIND_BY_PLURAL[plural];
      for (const e of entry[plural]) {
        if (!e || typeof e !== "object" || !isNonEmptyStr(e.id)) fail("invalid_manifest", `leader ${leader} ${plural} entry requires an id`);
        if (["goal", "quest", "objective"].includes(kind) && !isNonEmptyStr(e.title)) fail("invalid_manifest", `leader ${leader} ${plural} ${e.id} requires a title`);
        const k = `${kind}:${e.id}`;
        if (seen.has(k)) fail("duplicate_manifest", `duplicate ${k} in manifest for ${leader}`);
        seen.set(k, true);
      }
    }
    const delSeen = new Set();
    for (const d of entry.deletions || []) {
      if (!d || !d.id || !d.kind) fail("invalid_manifest", `leader ${leader} deletion requires kind and id`);
      const k = `${normalizeKind(d.kind)}:${d.id}`;
      if (delSeen.has(k) || seen.has(k)) fail("duplicate_manifest", `duplicate deletion/entity ${k} in manifest for ${leader}`);
      delSeen.add(k);
    }
    if (entry.expected_counts) {
      for (const [plural, n] of Object.entries(entry.expected_counts)) {
        if ((entry[plural] || []).length !== n) fail("partial_manifest", `leader ${leader} ${plural} count ${entry[plural]?.length} != expected ${n}`);
      }
    }
  }
  return manifest;
}

function validateBatchRefs(store, leader, entry) {
  const ids = (plural) => new Set((entry[plural] || []).map((e) => e.id));
  const goalIds = ids("goals"), questIds = ids("quests"), askIds = ids("asks");
  const exists = (kind, id) => !!id && (ids(PLURAL_BY_KIND[kind]).has(id) || !!store.get(leader, kind, id));
  for (const o of entry.objectives || []) {
    const gid = o.goal_id || o.parent_id;
    if (!exists("goal", gid)) throw new ApiError(422, "invalid_parent", `objective ${o.id} has invalid goal parent ${gid}`);
  }
  for (const q of entry.quests || []) {
    const gid = q.goal_id || q.parent_id;
    if (!exists("goal", gid)) throw new ApiError(422, "invalid_parent", `quest ${q.id} has invalid goal parent ${gid}`);
  }
  void goalIds; void questIds; void askIds;
  for (const plural of ["checks", "results", "asks", "answers"]) {
    for (const e of entry[plural] || []) {
      const qid = e.quest_id || e.parent_id;
      if (plural !== "answers" || qid || e.ask_id) {
        if (qid && !exists("quest", qid)) throw new ApiError(422, "invalid_parent", `${plural} ${e.id} has invalid quest parent ${qid}`);
      }
      if (e.ask_id && !exists("ask", e.ask_id)) throw new ApiError(422, "invalid_parent", `${plural} ${e.id} has invalid ask parent ${e.ask_id}`);
    }
  }
}

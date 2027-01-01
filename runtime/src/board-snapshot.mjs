// Load and validate quest-board-snapshot/1 documents.
// Port of src/quest_board/snapshot.py: the same dependency-free
// validation messages, the same board -> snapshot adaptation, and
// the same fail-closed fetch (one scoped GET per call, nothing is
// cached, any transport/HTTP/JSON/validation problem raises
// SnapshotError so the caller answers an explicit unavailable
// instead of an empty or stale page).

import { spawn } from 'node:child_process';
import { parsePythonJson, pythonFloatRepr } from './python-json.mjs';

export const SNAPSHOT_SCHEMA = 'quest-board-snapshot/1';
export const GROUPS = ['needs-you', 'left-to-do', 'in-flight', 'waiting', 'done'];
export const GOAL_STATES = ['active', 'paused', 'done'];
// NOT-1924: additive Quest owner state on snapshot quest entries,
// derived from Sessions. `lead` is the Quest lead chat label or
// null (unowned); `lead_state` is null exactly when unowned.
export const LEAD_STATES = ['running', 'ended', 'unknown'];

export class SnapshotError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SnapshotError';
  }
}

// Python repr() for the scalars and constant tuples that appear in
// validation messages, so the Node messages match the Python ones
// byte for byte ("got 'bogus'", "must be one of ('a', 'b')").
export function pyRepr(value) {
  if (value === null || value === undefined) return 'None';
  if (value === true) return 'True';
  if (value === false) return 'False';
  if (typeof value === 'number') return String(value);
  // BigInt (a Python int beyond the JS safe range, from the
  // lossless parser) and PythonFloat (a Number object) repr as
  // their Python spellings, like the scalars above.
  if (typeof value === 'bigint') return String(value);
  if (value instanceof Number) return pythonFloatRepr(value.valueOf());
  if (typeof value === 'string') {
    // Python repr(): single quotes by default, double quotes when
    // the string contains a single quote but no double quote.
    const quote = value.includes("'") && !value.includes('"') ? '"' : "'";
    let out = quote;
    for (const ch of value) {
      if (ch === quote || ch === '\\') out += `\\${ch}`;
      else if (ch === '\n') out += '\\n';
      else if (ch === '\r') out += '\\r';
      else if (ch === '\t') out += '\\t';
      else out += ch;
    }
    return out + quote;
  }
  if (Array.isArray(value)) {
    const inner = value.map(pyRepr).join(', ');
    return value.length === 1 ? `(${inner},)` : `(${inner})`;
  }
  if (typeof value === 'object') {
    const inner = Object.entries(value)
      .map(([k, v]) => `${pyRepr(k)}: ${pyRepr(v)}`).join(', ');
    return `{${inner}}`;
  }
  return String(value);
}

function isObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function requireStr(obj, field, where) {
  const value = obj[field];
  if (typeof value !== 'string' || !value) {
    throw new SnapshotError(`${where}: '${field}' must be a non-empty string`);
  }
  return value;
}

function optionalStr(obj, field, where) {
  const value = obj[field];
  if (value !== null && value !== undefined && typeof value !== 'string') {
    throw new SnapshotError(`${where}: '${field}' must be a string`);
  }
}

function checkItem(obj, where, needDetail = false) {
  if (!isObject(obj)) {
    throw new SnapshotError(`${where}: must be an object`);
  }
  requireStr(obj, 'id', where);
  requireStr(obj, 'title', where);
  if (needDetail) optionalStr(obj, 'detail', where);
  validateCost(obj, where);
}

// NOT-1887: cost aggregate ({usd, known_runs, unknown_runs}) on
// objective and quest entries. usd is a number >= 0 or null (null
// when no run has a known cost); counts are integers >= 0.
function validateCost(obj, where) {
  const cost = obj.cost;
  if (cost === null || cost === undefined) return;
  if (!isObject(cost)) {
    throw new SnapshotError(`${where}: cost must be an object`);
  }
  const num = (v) => (v instanceof Number ? v.valueOf() : v);
  const usd = num(cost.usd);
  const usdOk = usd === null
    || (typeof usd === 'number' && Number.isFinite(usd) && usd >= 0)
    || (typeof usd === 'bigint' && usd >= 0n);
  if (!usdOk) {
    throw new SnapshotError(`${where}: cost.usd must be a number >= 0 or null`);
  }
  for (const field of ['known_runs', 'unknown_runs']) {
    const count = num(cost[field]);
    const ok = (typeof count === 'number' && Number.isInteger(count) && count >= 0)
      || (typeof count === 'bigint' && count >= 0n);
    if (!ok) {
      throw new SnapshotError(`${where}: cost.${field} must be an integer >= 0`);
    }
  }
}

export function validateSnapshot(data) {
  if (!isObject(data)) {
    throw new SnapshotError('snapshot: top level must be an object');
  }
  if (data.schema !== SNAPSHOT_SCHEMA) {
    throw new SnapshotError(
      `snapshot: schema must be ${pyRepr(SNAPSHOT_SCHEMA)}, got ${pyRepr(data.schema)}`,
    );
  }
  requireStr(data, 'generated_at', 'snapshot');
  const goals = data.goals;
  if (!Array.isArray(goals)) {
    throw new SnapshotError("snapshot: 'goals' must be an array");
  }
  const owner = data.owner;
  if (owner !== null && owner !== undefined) {
    if (!isObject(owner)) {
      throw new SnapshotError("snapshot: 'owner' must be an object");
    }
    requireStr(owner, 'name', 'snapshot.owner');
  }
  goals.forEach((goal, gi) => validateGoal(goal, `goals[${gi}]`));
  return data;
}

function validateGoal(goal, where) {
  if (!isObject(goal)) {
    throw new SnapshotError(`${where}: must be an object`);
  }
  requireStr(goal, 'id', where);
  requireStr(goal, 'title', where);
  // Snapshot-only unlinked bucket ("none" / "No goal"): present only
  // when the leader has objectives without a goal; not a stored goal.
  if ('unlinked' in goal && typeof goal.unlinked !== 'boolean') {
    throw new SnapshotError(`${where}: unlinked must be a boolean`);
  }
  const state = goal.state;
  if (state !== null && state !== undefined && !GOAL_STATES.includes(state)) {
    throw new SnapshotError(
      `${where}: state must be one of ${pyRepr(GOAL_STATES)}, got ${pyRepr(state)}`,
    );
  }
  const priority = goal.priority;
  // Python isinstance(True, int) is True, so a JSON boolean priority
  // passes the Python validator; keep that observable behavior. A
  // BigInt is the Node representation of an arbitrary-precision
  // Python int (e.g. an imported goal priority beyond the JS safe
  // range, carried in-memory by getBoard), so it passes too.
  const priorityOk = typeof priority === 'boolean'
    || typeof priority === 'bigint'
    || (typeof priority === 'number' && Number.isInteger(priority));
  if (priority !== null && priority !== undefined && !priorityOk) {
    throw new SnapshotError(`${where}: priority must be an integer`);
  }
  for (const field of ['why', 'done_when']) optionalStr(goal, field, where);
  // Absent fields default to []; an explicit null is present, not
  // absent, and is refused below (Python dict.get(field, []) returns
  // None for an explicit null, which fails the list check too).
  const objectives = goal.objectives === undefined ? [] : goal.objectives;
  if (!Array.isArray(objectives)) {
    throw new SnapshotError(`${where}: objectives must be an array`);
  }
  objectives.forEach((objective, oi) => {
    checkItem(objective, `${where}.objectives[${oi}]`, true);
  });
  const quests = goal.quests === undefined ? [] : goal.quests;
  if (!Array.isArray(quests)) {
    throw new SnapshotError(`${where}: quests must be an array`);
  }
  quests.forEach((quest, qi) => validateQuest(quest, `${where}.quests[${qi}]`));
  const done = goal.done === undefined ? [] : goal.done;
  if (!Array.isArray(done)) {
    throw new SnapshotError(`${where}: done must be an array`);
  }
  done.forEach((item, di) => {
    checkItem(item, `${where}.done[${di}]`);
    optionalStr(item, 'date', `${where}.done[${di}]`);
  });
}

function validateQuest(quest, where) {
  if (!isObject(quest)) {
    throw new SnapshotError(`${where}: must be an object`);
  }
  requireStr(quest, 'id', where);
  requireStr(quest, 'title', where);
  const group = quest.group;
  if (group !== null && group !== undefined && !GROUPS.includes(group)) {
    throw new SnapshotError(
      `${where}: group must be one of ${pyRepr(GROUPS)}, got ${pyRepr(group)}`,
    );
  }
  for (const field of ['status', 'waiting_on', 'next', 'updated', 'check_by', 'ask', 'latest_answer', 'session']) {
    optionalStr(quest, field, where);
  }
  // NOT-1924 additive owner fields: absent on legacy snapshots,
  // string-or-null `lead`, and `lead_state` one of the Sessions
  // states (or null when there is no lead). Anything else is a
  // malformed snapshot, refused like the other fields above.
  optionalStr(quest, 'lead', where);
  const leadState = quest.lead_state;
  if (leadState !== null && leadState !== undefined && !LEAD_STATES.includes(leadState)) {
    throw new SnapshotError(
      `${where}: lead_state must be one of ${pyRepr(LEAD_STATES)}, got ${pyRepr(leadState)}`,
    );
  }
  const evidence = quest.evidence ?? [];
  if (quest.evidence !== null && quest.evidence !== undefined
      && (!Array.isArray(evidence) || !evidence.every((e) => typeof e === 'string'))) {
    throw new SnapshotError(`${where}: evidence must be an array of strings`);
  }
  validateCost(quest, where);
}

// Translate a quest-service board document into snapshot shape.
// Port of adapt_board(): the board *is* a quest-board-snapshot/1
// document (schema const, revision); only the goal-state vocabulary
// differs. Goal and Quest records use active/inactive where the
// snapshot schema allows active/paused/done, so inactive maps to
// paused and any other unknown state is dropped rather than failing
// an otherwise healthy board. Rendered quests take their status
// line from the quest record's state. A board's leader becomes the
// snapshot owner name when the board carries no owner. Everything
// else passes through untouched.
export function adaptBoard(data) {
  if (!isObject(data)) {
    throw new SnapshotError('board: top level must be an object');
  }
  const board = { ...data };
  const goals = board.goals;
  if (Array.isArray(goals)) {
    const adaptedGoals = [];
    for (let goal of goals) {
      if (!isObject(goal)) {
        adaptedGoals.push(goal);
        continue;
      }
      goal = { ...goal };
      const state = goal.state;
      if (state !== null && state !== undefined && !GOAL_STATES.includes(state)) {
        if (state === 'inactive') {
          goal.state = 'paused';
        } else {
          delete goal.state;
        }
      }
      const quests = goal.quests;
      if (Array.isArray(quests)) {
        const adaptedQuests = [];
        for (let quest of quests) {
          if (isObject(quest) && !('status' in quest) && typeof quest.state === 'string') {
            quest = { ...quest, status: quest.state };
          }
          adaptedQuests.push(quest);
        }
        goal.quests = adaptedQuests;
      }
      adaptedGoals.push(goal);
    }
    board.goals = adaptedGoals;
  }
  const owner = board.owner;
  const leader = board.leader;
  if (!(isObject(owner) && owner.name) && typeof leader === 'string' && leader) {
    board.owner = { name: leader };
  }
  return board;
}

// urllib.parse.quote(leader, safe=""): percent-encode everything
// except the unreserved set Python leaves alone.
function quoteLeader(leader) {
  return encodeURIComponent(leader).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

// GET <questUrl>/v1/leaders/<leader>/board and validate it. One
// scoped read per call; nothing is cached, so the first load after
// a service commit already shows it. Any transport failure,
// timeout, non-200 answer, malformed JSON, or malformed/partial
// board raises SnapshotError -- the caller answers an explicit
// unavailable instead of an empty or stale page.
// `revalidate` (optional, mutable { etag, snapshot }): send the last
// 200's ETag as If-None-Match and, only when the service answers
// 304 for that same revision, return that load's validated
// snapshot. The service confirmed it is current, so this is never a
// stale copy: every call still makes the one scoped fetch, and any
// failure still raises. A 200 replaces the entry.
export async function fetchBoardSnapshot(questUrl, leader, {
  token = null, timeout = 5, fetchImpl = fetch, revalidate = null,
} = {}) {
  if (!questUrl) {
    throw new SnapshotError('quest URL is empty');
  }
  if (!leader) {
    throw new SnapshotError('leader is empty');
  }
  if (timeout === null || timeout === undefined || !(timeout > 0)) {
    throw new SnapshotError('board timeout must be positive');
  }
  const path = `/v1/leaders/${quoteLeader(leader)}/board`;
  const url = String(questUrl).replace(/\/+$/, '') + path;
  const headers = { Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const known = revalidate && revalidate.etag && revalidate.snapshot ? revalidate.etag : '';
  if (known) headers['If-None-Match'] = known;
  let resp;
  try {
    resp = await fetchImpl(url, {
      method: 'GET',
      headers,
      // A redirect must never turn this one scoped read into a
      // second fetch (possibly to a different board or origin):
      // fail closed as unavailable instead.
      redirect: 'error',
      signal: AbortSignal.timeout(timeout * 1000),
    });
  } catch (exc) {
    throw new SnapshotError(`quest service board unavailable: ${exc?.message ?? exc}`);
  }
  // Exactly 200: resp.ok also accepts 201/204/etc., and a valid
  // board must never be served from a non-200 answer. A response
  // that arrived via a followed redirect (resp.redirected) is not
  // the one scoped board either, even when it ends in a 200: with
  // a real fetch redirect:'error' already throws above, and this
  // guards injected/alternate fetch implementations that report
  // the followed redirect on the response instead.
  const etagOf = (r) => (r && r.headers && typeof r.headers.get === 'function' ? r.headers.get('etag') || '' : '');
  if (known && resp.status === 304 && resp.redirected !== true && etagOf(resp) === known) {
    return revalidate.snapshot;
  }
  if (resp.status !== 200 || resp.redirected === true) {
    let detail = resp.redirected === true ? ': redirect followed' : '';
    try {
      const bodyText = await resp.text();
      const parsed = bodyText ? JSON.parse(bodyText) : {};
      if (parsed && typeof parsed === 'object' && parsed.message) {
        detail += `: ${String(parsed.message).slice(0, 200)}`;
      }
    } catch { /* keep the bare status */ }
    throw new SnapshotError(
      `quest service board request failed with HTTP ${resp.status}${detail}`,
    );
  }
  let raw;
  try {
    raw = new Uint8Array(await resp.arrayBuffer());
  } catch (exc) {
    throw new SnapshotError(`quest service board unavailable: ${exc?.message ?? exc}`);
  }
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
  } catch (exc) {
    throw new SnapshotError(`quest service board was not UTF-8: ${exc?.message ?? exc}`);
  }
  let data;
  try {
    // Lossless parse, not JSON.parse: the service board can carry
    // Python ints beyond the JS safe range (an imported goal
    // priority such as 9007199254740993), and JSON.parse would
    // round them to 9007199254740992 before validation. The
    // validator accepts the resulting BigInt as Python
    // isinstance(prio, int) does.
    data = parsePythonJson(text);
  } catch (exc) {
    throw new SnapshotError(`quest service board did not print JSON: ${exc?.message ?? exc}`);
  }
  const snapshot = validateSnapshot(adaptBoard(data));
  if (revalidate) {
    revalidate.etag = etagOf(resp);
    revalidate.snapshot = revalidate.etag ? snapshot : null;
  }
  return snapshot;
}

// POSIX shlex.split(): whitespace separates, single quotes are
// literal, double quotes allow backslash escapes of " \ $ ` and
// newline, and a backslash outside quotes escapes the next char.
export function shlexSplit(cmd) {
  const tokens = [];
  let current = '';
  let hasCurrent = false;
  let i = 0;
  const s = String(cmd);
  while (i < s.length) {
    const c = s[i];
    if (c === ' ' || c === '\t' || c === '\r' || c === '\n') {
      if (hasCurrent) { tokens.push(current); current = ''; hasCurrent = false; }
      i += 1;
    } else if (c === "'") {
      hasCurrent = true;
      i += 1;
      while (i < s.length && s[i] !== "'") { current += s[i]; i += 1; }
      i += 1; // closing quote (or end of string)
    } else if (c === '"') {
      hasCurrent = true;
      i += 1;
      while (i < s.length && s[i] !== '"') {
        if (s[i] === '\\' && i + 1 < s.length && '"\\$`'.includes(s[i + 1])) {
          current += s[i + 1];
          i += 2;
        } else if (s[i] === '\\' && i + 1 < s.length && s[i + 1] === '\n') {
          i += 2;
        } else {
          current += s[i];
          i += 1;
        }
      }
      i += 1;
    } else if (c === '\\') {
      hasCurrent = true;
      if (i + 1 < s.length) { current += s[i + 1]; i += 2; } else { i += 1; }
    } else {
      hasCurrent = true;
      current += c;
      i += 1;
    }
  }
  if (hasCurrent) tokens.push(current);
  return tokens;
}

// Run a command (no shell), capturing stdout/stderr/exit code.
// Resolves {code, stdout, stderr}; rejects with an Error carrying
// isTimeout on timeout and the spawn error itself on spawn failure.
export function runCommandCapture(argv, { input = '', timeoutMs = 10000 } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const proc = spawn(argv[0], argv.slice(1), { shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill('SIGKILL');
    }, timeoutMs);
    proc.stdout.on('data', (d) => { stdout += d; });
    proc.stderr.on('data', (d) => { stderr += d; });
    proc.on('error', (err) => {
      clearTimeout(timer);
      rejectPromise(err);
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) {
        const err = new Error(`Command '${argv.join(' ')}' timed out after ${timeoutMs / 1000} seconds`);
        err.isTimeout = true;
        rejectPromise(err);
        return;
      }
      resolvePromise({ code: code ?? -1, stdout, stderr });
    });
    proc.stdin.on('error', () => { /* broken pipe surfaces via close/code */ });
    proc.stdin.end(input);
  });
}

function lastStderrLine(stderr) {
  const stripped = String(stderr ?? '').trim();
  if (!stripped) return '';
  const lines = stripped.split(/\r\n|\r|\n/);
  return lines[lines.length - 1].slice(0, 200);
}

// Run a snapshot command (no shell), parse and validate its stdout.
// This is the pre-cutover legacy source only; live mode never runs it.
export async function runSnapshotCmd(cmd, timeout = 10) {
  const argv = shlexSplit(cmd);
  if (!argv.length) {
    throw new SnapshotError('snapshot command is empty');
  }
  let proc;
  try {
    proc = await runCommandCapture(argv, { timeoutMs: timeout * 1000 });
  } catch (exc) {
    throw new SnapshotError(`snapshot command failed to run: ${exc?.message ?? exc}`);
  }
  if (proc.code !== 0) {
    const detail = lastStderrLine(proc.stderr);
    throw new SnapshotError(
      `snapshot command exited ${proc.code}` + (detail ? `: ${detail}` : ''),
    );
  }
  let data;
  try {
    data = JSON.parse(proc.stdout);
  } catch (exc) {
    throw new SnapshotError(`snapshot command did not print JSON: ${exc?.message ?? exc}`);
  }
  return validateSnapshot(data);
}

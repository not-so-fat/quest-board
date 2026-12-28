// Test harness and fixture loading.
// loadState mirrors load_state() in http_api.py write-for-write so
// revision stamps after seeding are identical to the Python fake
// (two-leaders.json seeds to revision 29). startService boots a
// real loopback HTTP server on an ephemeral port with an injected
// fixed clock; runCli spawns a bin entry point and captures
// stdout/stderr/exit code separately. compareContractCase is the
// portable-case comparator: status and picked headers/JSON must
// match exactly — a mutated status or missing operation fails.

import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { ApiError } from './errors.mjs';
import { FixedClock } from './clock.mjs';
import { MemoryRepository } from './repository.mjs';
import { HandlerRegistry, loadOpenApi } from './registry.mjs';
import { registerHandlers } from './handlers.mjs';
import { createServiceServer } from './http.mjs';
import { stringifyPreservingPythonFloats } from './python-json.mjs';

const here = dirname(fileURLToPath(import.meta.url));
export const RUNTIME_ROOT = resolve(here, '..');
export const REPO_ROOT = resolve(RUNTIME_ROOT, '..');
export const OPENAPI_PATH = resolve(REPO_ROOT, 'openapi/quest-service.openapi.json');
export const TWO_LEADERS_PATH = resolve(REPO_ROOT, 'tests/fixtures/quest-service/two-leaders.json');
export const FIXED_NOW = '2026-01-15T12:00:00-08:00';

export function loadState(repo, state) {
  repo.clear();
  for (const tok of state.tokens ?? []) {
    if (!tok.id || !tok.secret) {
      throw new ApiError(400, 'validation_failed', 'invalid state at /tokens: token needs id and secret', '/tokens');
    }
    const rec = structuredClone(tok);
    rec._secret = rec.secret;
    delete rec.secret;
    repo.putToken(rec);
  }
  for (const g of state.goals ?? []) repo.upsertGoal(structuredClone(g));
  for (const q of state.quests ?? []) repo.upsertQuest(structuredClone(q));
  for (const [leader, focus] of Object.entries(state.focus ?? {})) repo.setFocus(leader, focus);
  for (const o of state.objectives ?? []) repo.upsertObjective(structuredClone(o));
  for (const a of state.attempts ?? []) repo.upsertAttempt(structuredClone(a));
  for (const c of state.claims ?? []) repo.upsertClaim(structuredClone(c));
  for (const ev of state.evidence ?? []) repo.putObjectiveEvent(structuredClone(ev));
  for (const s of state.signals ?? []) repo.putSignal(structuredClone(s));
  for (const r of state.results ?? []) repo.putResult(structuredClone(r));
  for (const imp of state.imports ?? []) repo.upsertImport(structuredClone(imp));
  for (const r of state.routines ?? []) repo.upsertRoutine(structuredClone(r));
  for (const f of state.routine_firings ?? []) repo.putRoutineFiring(structuredClone(f));
  for (const e of state.events ?? []) repo.appendEvent(structuredClone(e));
  for (const [leader, rec0] of Object.entries(state.auto_start ?? {})) {
    const rec = structuredClone(rec0);
    rec.leader ??= leader;
    repo.putSetting('auto_start', leader, rec);
  }
  if (state.board) {
    repo.putSetting('board', state.board.leader ?? '', structuredClone(state.board));
  }
  for (const [leader, b0] of Object.entries(state.boards ?? {})) {
    const b = structuredClone(b0);
    b.leader ??= leader;
    repo.putSetting('board', leader, b);
  }
  if (state.work) {
    repo.putSetting('work', state.work.leader ?? '', structuredClone(state.work));
  }
  return repo;
}

export function loadFixtureFile(repo, path) {
  return loadState(repo, JSON.parse(readFileSync(path, 'utf8')));
}

export function makeService({ repo = new MemoryRepository(), clock = new FixedClock(FIXED_NOW), doc = null, mode = 'fake' } = {}) {
  const openapi = doc ?? loadOpenApi(OPENAPI_PATH);
  const registry = new HandlerRegistry(openapi);
  registerHandlers(registry, repo, clock, { mode, doc: openapi });
  const server = createServiceServer({ repo, clock, registry, doc: openapi, mode });
  return { repo, clock, registry, server, doc: openapi, mode };
}

export async function startService(options = {}) {
  const svc = makeService(options);
  await new Promise((resolveListen) => svc.server.listen(0, '127.0.0.1', resolveListen));
  const port = svc.server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    ...svc,
    port,
    baseUrl,
    async request(method, path, { body = null, token = null, headers = {} } = {}) {
      const h = { 'Content-Type': 'application/json', ...headers };
      if (token) h.Authorization = `Bearer ${token}`;
      const res = await fetch(`${baseUrl}${path}`, {
        method,
        headers: h,
        // A string body is sent verbatim (raw wire JSON), so tests can
        // put literals like 1.0 on the wire that a JS object cannot
        // distinguish from 1. Object bodies serialize PythonFloat /
        // BigInt values with their Python types intact (1.0, -0.0,
        // exact big ints) instead of collapsing them via JSON.stringify.
        body: body == null ? undefined : typeof body === 'string' ? body : stringifyPreservingPythonFloats(body),
      });
      const text = await res.text();
      let json = null;
      try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text }; }
      const hdrs = {};
      res.headers.forEach((v, k) => { hdrs[k] = v; });
      return { status: res.status, body: json, headers: hdrs, text };
    },
    async close() {
      await new Promise((r) => svc.server.close(r));
    },
  };
}

export function seedTwoLeaders(repo) {
  return loadFixtureFile(repo, TWO_LEADERS_PATH);
}

// Run a CLI bin entry point, capturing streams and exit code.
// Async spawn (not spawnSync) so cases against an in-process
// service started by the same test process can be answered.
export function runCli(binRelativePath, args, { input = '', env = {} } = {}) {
  const bin = resolve(RUNTIME_ROOT, binRelativePath);
  return new Promise((resolvePromise) => {
    const proc = spawn(process.execPath, [bin, ...args], {
      env: { ...process.env, ...env },
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => proc.kill('SIGKILL'), 30000);
    proc.stdout.on('data', (d) => { stdout += d; });
    proc.stderr.on('data', (d) => { stderr += d; });
    proc.on('error', (error) => {
      clearTimeout(timer);
      resolvePromise({ status: null, stdout, stderr, error });
    });
    proc.on('close', (status) => {
      clearTimeout(timer);
      resolvePromise({ status, stdout, stderr, error: null });
    });
    proc.stdin.end(input);
  });
}

// Pick dotted paths out of a JSON value: 'items[].id' collects ids,
// 'a.b' walks objects. Missing paths yield undefined (kept absent
// by the comparator only when the case lists them explicitly).
export function pick(value, path) {
  const parts = path.split('.');
  function walk(v, i) {
    if (i === parts.length) return v;
    const seg = parts[i];
    if (seg.endsWith('[]')) {
      const key = seg.slice(0, -2);
      const arr = v?.[key];
      if (!Array.isArray(arr)) return undefined;
      return arr.map((item) => walk(item, i + 1));
    }
    if (v == null || typeof v !== 'object') return undefined;
    return walk(v[seg], i + 1);
  }
  return walk(value, 0);
}

function deepEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a == null || b == null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length
      && a.every((v, i) => deepEqual(v, b[i]));
  }
  if (typeof a === 'object') {
    const ka = Object.keys(a).sort();
    const kb = Object.keys(b).sort();
    return deepEqual(ka, kb) && ka.every((k) => deepEqual(a[k], b[k]));
  }
  return false;
}

export function assertDeepEqual(label, actual, expected) {
  if (!deepEqual(actual, expected)) {
    throw new Error(
      `${label} mismatch\n  actual:   ${JSON.stringify(actual)}\n  expected: ${JSON.stringify(expected)}`,
    );
  }
}

// Compare one observed HTTP result against a frozen case step.
// Exact status, subset of headers (case-insensitive), and either
// exact JSON or exact picked projections.
export function compareHttpStep(caseName, stepLabel, observed, expect) {
  if (observed.status !== expect.status) {
    throw new Error(
      `${caseName} ${stepLabel}: status mutated — actual ${observed.status}, expected ${expect.status} ` +
      `(body: ${JSON.stringify(observed.body)})`,
    );
  }
  for (const [name, value] of Object.entries(expect.headers ?? {})) {
    const actual = observed.headers[name.toLowerCase()];
    if (actual !== value) {
      throw new Error(`${caseName} ${stepLabel}: header ${name} actual ${JSON.stringify(actual)}, expected ${JSON.stringify(value)}`);
    }
  }
  if ('json' in expect) {
    assertDeepEqual(`${caseName} ${stepLabel} json`, observed.body, expect.json);
  }
  if (expect.jsonPick) {
    const picked = {};
    for (const path of Object.keys(expect.jsonPick)) picked[path] = pick(observed.body, path);
    assertDeepEqual(`${caseName} ${stepLabel} jsonPick`, picked, expect.jsonPick);
  }
  if ('text' in expect && observed.text !== expect.text) {
    throw new Error(`${caseName} ${stepLabel}: text actual ${JSON.stringify(observed.text)}, expected ${JSON.stringify(expect.text)}`);
  }
}

export function compareCliResult(caseName, observed, expect) {
  if (observed.status !== expect.exit) {
    throw new Error(`${caseName}: exit mutated — actual ${observed.status}, expected ${expect.exit} (stdout: ${observed.stdout} stderr: ${observed.stderr})`);
  }
  if ('stdout' in expect && observed.stdout !== expect.stdout) {
    throw new Error(`${caseName}: stdout actual ${JSON.stringify(observed.stdout)}, expected ${JSON.stringify(expect.stdout)}`);
  }
  if ('stderr' in expect && observed.stderr !== expect.stderr) {
    throw new Error(`${caseName}: stderr actual ${JSON.stringify(observed.stderr)}, expected ${JSON.stringify(expect.stderr)}`);
  }
  for (const s of expect.stdoutContains ?? []) {
    if (!observed.stdout.includes(s)) throw new Error(`${caseName}: stdout missing ${JSON.stringify(s)}: ${observed.stdout}`);
  }
  for (const s of expect.stderrContains ?? []) {
    if (!observed.stderr.includes(s)) throw new Error(`${caseName}: stderr missing ${JSON.stringify(s)}: ${observed.stderr}`);
  }
  if (expect.stdoutJsonPick) {
    let parsed;
    try { parsed = JSON.parse(observed.stdout); } catch {
      throw new Error(`${caseName}: stdout is not JSON: ${observed.stdout}`);
    }
    const picked = {};
    for (const path of Object.keys(expect.stdoutJsonPick)) picked[path] = pick(parsed, path);
    assertDeepEqual(`${caseName} stdoutJsonPick`, picked, expect.stdoutJsonPick);
  }
}

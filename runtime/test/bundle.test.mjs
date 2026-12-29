// Clean-room bundle gate (NOT-1661): copy runtime/ alone to a
// scratch tree, scrub PATH so Python/uv/Tack are absent (only a
// node symlink remains), and from that tree only: start both
// servers (serve + fake), exercise quest write/read through the
// `quest` launcher, restart over the same SQLite store, take a
// `quest-service backup`, fire a due routine through the one-shot
// `quest-service tick`, reload the board after a write — tracing
// descendant processes throughout and asserting zero Python/uv/
// Tack processes. Also pins the three executable launchers and
// the byte-identical vendored assets (NOT-1661 self-containment).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const RUNTIME_ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)), '..');
const REPO_ROOT = resolve(RUNTIME_ROOT, '..');

function freePort() {
  return new Promise((resolvePromise, reject) => {
    const srv = createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolvePromise(port));
    });
  });
}

async function waitFor(url, { token = null, timeoutMs = 20000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, token ? { headers: { Authorization: `Bearer ${token}` } } : {});
      if (res.ok) return res;
    } catch (e) { lastError = e; }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`timed out waiting for ${url}: ${lastError}`);
}

// All descendant (pid, comm) pairs of `rootPid` via ps.
function descendantsOf(rootPid) {
  const out = execFileSync('ps', ['-eo', 'pid=,ppid=,comm='], { encoding: 'utf8' });
  const rows = out.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
    const m = /^(\d+)\s+(\d+)\s+(.*)$/.exec(l);
    return m ? { pid: Number(m[1]), ppid: Number(m[2]), comm: m[3] } : null;
  }).filter(Boolean);
  const byPpid = new Map();
  for (const r of rows) {
    if (!byPpid.has(r.ppid)) byPpid.set(r.ppid, []);
    byPpid.get(r.ppid).push(r);
  }
  const found = [];
  const queue = [...(byPpid.get(rootPid) ?? [])];
  while (queue.length) {
    const cur = queue.shift();
    found.push(cur);
    queue.push(...(byPpid.get(cur.pid) ?? []));
  }
  return found;
}

function assertNoPythonDescendants(pid, label) {
  const desc = descendantsOf(pid);
  const bad = desc.filter((d) => /python|uv|tack/i.test(d.comm));
  assert.deepEqual(bad, [], `${label} (pid ${pid}) must spawn no Python/uv/Tack children: ${JSON.stringify(bad)}`);
  return desc;
}


function waitClose(child) {
  return new Promise((resolvePromise) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return resolvePromise();
    child.once('close', resolvePromise);
  });
}

test('vendored assets are byte-identical and launchers executable', () => {
  const pairs = [
    ['openapi/quest-service.openapi.json', 'openapi/quest-service.openapi.json'],
    ['schema/agent-result-1.schema.json', 'schema/agent-result-1.schema.json'],
    ['fixtures/two-leaders.json', 'tests/fixtures/quest-service/two-leaders.json'],
  ];
  for (const [vendored, source] of pairs) {
    const a = readFileSync(join(RUNTIME_ROOT, vendored));
    const b = readFileSync(join(REPO_ROOT, source));
    assert.ok(a.equals(b), `${vendored} must match ${source} byte-for-byte`);
  }
  for (const name of ['quest', 'quest-service.mjs', 'quest-board']) {
    assert.ok(readFileSync(join(RUNTIME_ROOT, 'bin', name)).length > 0, `bin/${name} present`);
    assert.ok(statSync(join(RUNTIME_ROOT, 'bin', name)).mode & 0o111, `bin/${name} executable`);
  }
});

test('clean runtime tree: serve+fake+cli+restart+backup+tick+board, zero Python', async (t) => {
  const scratch = mkdtempSync(join(tmpdir(), 'quest-bundle-'));
  const cleanRuntime = join(scratch, 'runtime');
  const binDir = join(scratch, 'bin-only');
  const children = [];
  const env = { PATH: binDir };
  let serve = null;
  let fake = null;
  let board = null;
  try {
    cpSync(RUNTIME_ROOT, cleanRuntime, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    symlinkSync(process.execPath, join(binDir, 'node'));

    // Python/uv/Tack truly absent under the scrubbed PATH.
    for (const tool of ['python3', 'python', 'uv', 'tack']) {
      const probe = spawnSync(tool, ['--version'], { env, encoding: 'utf8' });
      assert.equal(probe.error?.code, 'ENOENT', `${tool} must be absent (got ${probe.error} ${probe.stdout} ${probe.stderr})`);
    }

    const spawnBin = (rel, args) => {
      const child = spawn(join(cleanRuntime, 'bin', rel), args, {
        cwd: scratch, env, stdio: ['ignore', 'pipe', 'pipe'],
      });
      children.push(child);
      child.stderr.on('data', () => {});
      return child;
    };
    const runBin = (rel, args, input = '') => new Promise((resolvePromise) => {
      const child = spawn(join(cleanRuntime, 'bin', rel), args, { cwd: scratch, env, stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = ''; let stderr = '';
      const timer = setTimeout(() => child.kill('SIGKILL'), 30000);
      child.stdout.on('data', (d) => { stdout += d; });
      child.stderr.on('data', (d) => { stderr += d; });
      child.on('close', (status) => { clearTimeout(timer); resolvePromise({ status, stdout, stderr }); });
      child.on('error', (error) => { clearTimeout(timer); resolvePromise({ status: null, stdout, stderr, error }); });
      child.stdin.end(input);
    });

    const dbPath = join(scratch, 'quest.db');
    const tokenFile = join(scratch, 'tokens.json');
    writeFileSync(tokenFile, JSON.stringify([
      { id: 'tok-admin', secret: 'bundle-admin', leader: null, label: 'bundle admin', scopes: ['admin'], session: null, run: null, revoked: false, version: 1 },
      { id: 'tok-mara-write', secret: 'bundle-write', leader: 'mara', label: 'bundle writer', scopes: ['write:mara', 'read:mara'], session: 'claude:bundle-1', run: null, revoked: false, version: 1 },
      { id: 'tok-mara-read', secret: 'bundle-read', leader: 'mara', label: 'bundle reader', scopes: ['read:mara'], session: null, run: null, revoked: false, version: 1 },
    ]));

    const createdViaCli = { id: null };
    const servePort = await freePort();
    const serveUrl = `http://127.0.0.1:${servePort}`;
    const startServe = (db) => {
      serve = spawnBin('quest-service.mjs', ['serve', '--host', '127.0.0.1', '--port', String(servePort),
        '--db', db, '--token-file', tokenFile]);
      return waitFor(`${serveUrl}/v1/leaders/mara/board`, { token: 'bundle-read' });
    };
    await t.test('serve starts from the clean tree with no Python descendants', async () => {
      await startServe(dbPath);
      assertNoPythonDescendants(serve.pid, 'serve');
    });

    const api = async (method, path, body, token) => {
      const res = await fetch(`${serveUrl}${path}`, {
        method,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`,
          ...(method !== 'GET' ? { 'Idempotency-Key': `bundle-${method}-${path}-${Math.random()}` } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      let parsed = null;
      try { parsed = JSON.parse(text); } catch { /* keep null */ }
      return { status: res.status, body: parsed, text };
    };

    await t.test('quest write/read through the clean-tree launchers', async () => {
      const goal = await api('POST', '/v1/leaders/mara/goals',
        { id: 'mara/G1', title: 'Bundle goal', why: 'why', state: 'active', owner_quote: 'ship the bundle', source: 'bundle-test' }, 'bundle-admin');
      assert.ok(goal.status < 400, goal.text);
      const quest = await api('POST', '/v1/leaders/mara/quests',
        { id: 'mara/G1/Q1', goal_id: 'mara/G1', title: 'Bundle quest', done_when: 'done when', state: 'active' }, 'bundle-admin');
      assert.ok(quest.status < 400, quest.text);
      const created = await api('POST', '/v1/leaders/mara/objectives',
        { form: 'new', id: 'mara/B1', title: 'Bundle objective one', goal_id: 'mara/G1', quest: 'mara/G1/Q1' }, 'bundle-write');
      assert.ok(created.status < 400, created.text);
      const cli = await runBin('quest', ['--base-url', serveUrl, '--token', 'bundle-read',
        'objectives', 'get', '--leader', 'mara', '--id', 'mara/B1']);
      assert.equal(cli.status, 0, cli.stdout + cli.stderr);
      assert.ok(cli.stdout.includes('Bundle objective one'), cli.stdout);
      const cliCreate = await runBin('quest', ['--base-url', serveUrl, '--token', 'bundle-write',
        'objectives', 'create', '--leader', 'mara', '--form', 'new', '--id', 'mara/B2',
        '--title', 'Bundle objective two', '--goal', 'mara/G1', '--quest', 'mara/G1/Q1']);
      assert.equal(cliCreate.status, 0, cliCreate.stdout + cliCreate.stderr);
      // The CLI create stamps its own id (form=new numbering); read
      // it back from the response for the backup-round-trip check.
      createdViaCli.id = JSON.parse(cliCreate.stdout).id;
      assert.ok(createdViaCli.id, cliCreate.stdout);
    });

    await t.test('fake starts from the clean tree seeded, still no Python', async () => {
      const fakePort = await freePort();
      fake = spawnBin('quest-service.mjs', ['fake', '--host', '127.0.0.1', '--port', String(fakePort)]);
      await waitFor(`http://127.0.0.1:${fakePort}/v1/leaders/mara/board`, { token: 'qs-fixture-mara-read' });
      const res = await fetch(`http://127.0.0.1:${fakePort}/v1/leaders/mara/board`,
        { headers: { Authorization: 'Bearer qs-fixture-mara-read' } });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.ok((body.goals ?? []).length > 0, 'fake board carries seeded goals');
      assertNoPythonDescendants(fake.pid, 'fake');
      fake.kill('SIGTERM');
      await waitClose(fake);
      fake = null;
    });

    await t.test('board reload shows the next write', async () => {
      const boardPort = await freePort();
      board = spawnBin('quest-board', ['serve', '--quest-url', serveUrl, '--leader', 'mara',
        '--quest-token', 'bundle-read', '--host', '127.0.0.1', '--port', String(boardPort)]);
      const page = `http://127.0.0.1:${boardPort}/`;
      await waitFor(page);
      let html = await (await fetch(page)).text();
      assert.ok(html.includes('Bundle objective one'), 'first load shows B1');
      const created = await api('POST', '/v1/leaders/mara/objectives',
        { form: 'new', id: 'mara/B3', title: 'Bundle objective three', goal_id: 'mara/G1', quest: 'mara/G1/Q1' }, 'bundle-write');
      assert.ok(created.status < 400, created.text);
      html = await (await fetch(page)).text();
      assert.ok(html.includes('Bundle objective three'), 'reload shows the new write');
      assertNoPythonDescendants(board.pid, 'board');
    });

    await t.test('scheduled tick fires a due routine exactly once', async () => {
      const mod = await import(pathToFileURL(join(cleanRuntime, 'src/sqlite_repository.mjs')).href);
      const repo = new mod.SqliteRepository(dbPath);
      const twoDaysAgo = new Date(Date.now() - 2 * 86400000).toISOString();
      repo.upsertRoutine({
        id: 'mara/bundle-morning', leader: 'mara', title: 'Bundle morning',
        label: null, schedule: 'daily 06:00', timezone: 'America/Los_Angeles',
        instructions: 'Run the bundle morning check.', enabled: true,
        hosted_scheduler: false, goal_id: 'mara/G1', quest: 'mara/G1/Q1',
        no_goal_reason: null, action_class: 'internal', done_tier: 'file',
        done_check: 'bundle output exists', owner: 'leader:mara',
        created_at: twoDaysAgo, last_fired_at: null, last_objective_id: null,
        version: 1, extra: { enabled_at: twoDaysAgo },
      });
      repo.close();
      const tick1 = await runBin('quest-service.mjs', ['tick', '--db', dbPath]);
      assert.equal(tick1.status, 0, tick1.stdout + tick1.stderr);
      const out1 = JSON.parse(tick1.stdout);
      const fired = out1.leaders.flatMap((l) => l.fired);
      assert.equal(fired.length, 1, tick1.stdout);
      assert.ok(fired[0].objective_id, tick1.stdout);
      const tick2 = await runBin('quest-service.mjs', ['tick', '--db', dbPath]);
      assert.equal(tick2.status, 0, tick2.stdout + tick2.stderr);
      const out2 = JSON.parse(tick2.stdout);
      assert.equal(out2.leaders.flatMap((l) => l.fired).length, 0, 'second tick fires nothing');
    });

    await t.test('restart over the same store and backup round-trip', async () => {
      serve.kill('SIGTERM');
      await waitClose(serve);
      serve = null;
      await startServe(dbPath);
      const reread = await api('GET', '/v1/leaders/mara/objectives/mara/B1', undefined, 'bundle-read');
      assert.equal(reread.status, 200, reread.text);
      assert.equal(reread.body.title, 'Bundle objective one');

      const backupPath = join(scratch, 'backup.db');
      const backup = await runBin('quest-service.mjs', ['backup', '--db', dbPath, '--out', backupPath]);
      assert.equal(backup.status, 0, backup.stdout + backup.stderr);
      const parsed = JSON.parse(backup.stdout);
      assert.equal(parsed.out, backupPath);
      assert.ok(Number.isInteger(parsed.revision));

      serve.kill('SIGTERM');
      await waitClose(serve);
      serve = null;
      board?.kill('SIGTERM');
      await waitClose(board);
      board = null;
      await startServe(backupPath);
      const fromBackup = await api('GET', `/v1/leaders/mara/objectives/${createdViaCli.id}`, undefined, 'bundle-read');
      assert.equal(fromBackup.status, 200, fromBackup.text);
      assert.equal(fromBackup.body.title, 'Bundle objective two');
      assertNoPythonDescendants(serve.pid, 'serve-from-backup');
    });
  } finally {
    for (const child of children) {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
    }
    rmSync(scratch, { recursive: true, force: true });
  }
});

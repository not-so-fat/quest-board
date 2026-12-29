#!/usr/bin/env node
// quest-service serve|fake|tick|backup — local bin layout for the Node runtime.
// serve boots over the node:sqlite store when --db (or QUEST_SERVICE_DB)
// is given, opening existing quest databases in place; without --db it
// stays in-memory as in the frozen boundary. fake always boots over
// memory seeded from the two-leaders fixture, as in Python.
// With --routine-tick-interval SECONDS (> 0) serve ticks due
// routines in-process on that interval (NOT-1658, as in cli.py);
// 0 (the default) disables the ticker — the routines/tick endpoint
// still works when called explicitly, and nothing external (no
// Tack/hosted scheduler) is ever contacted.
// backup --db PATH --out PATH prints {"out": PATH, "revision": N},
// the same JSON shape as the Python backup command.
// tick --db PATH fires every leader's due routines once (the same
// in-process engine serve's --routine-tick-interval drives, exposed
// as a one-shot command for a host scheduler/cron) and prints
// {"leaders": [{leader, now, fired, skipped}, ...]}.
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { PTClock } from '../src/clock.mjs';
import { MemoryRepository } from '../src/repository.mjs';
import { SqliteRepository } from '../src/sqlite_repository.mjs';
import { loadFixtureFile, makeService, TWO_LEADERS_PATH } from '../src/harness.mjs';
import { createRoutineHandlers, startRoutineTicker } from '../src/routines.mjs';
import { RUNTIME_VERSION } from '../src/version.mjs';

const argv = process.argv.slice(2);
// Top-level `--version` prints the runtime package version and
// exits 0 (NOT-1670), matching `quest` and `quest-board`.
if (argv[0] === '--version') {
  process.stdout.write(`${RUNTIME_VERSION}\n`);
  process.exit(0);
}
const command = argv[0];
const flags = {};
for (let i = 1; i < argv.length; i += 1) {
  if (argv[i].startsWith('--')) {
    const raw = argv[i].slice(2);
    const eq = raw.indexOf('=');
    if (eq >= 0) {
      flags[raw.slice(0, eq)] = raw.slice(eq + 1);
    } else {
      const value = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
      flags[raw] = value;
    }
  }
}

if (command === 'backup') {
  if (!flags.db || !flags.out) {
    process.stderr.write('usage: quest-service backup --db PATH --out PATH\n');
    process.exit(2);
  }
  let repo;
  try {
    repo = new SqliteRepository(String(flags.db));
    const revision = repo.backup(String(flags.out));
    process.stdout.write(`${JSON.stringify({ out: String(flags.out), revision })}\n`);
  } catch (err) {
    process.stderr.write(`quest-service backup: ${err.message}\n`);
    process.exit(2);
  } finally {
    repo?.close();
  }
  process.exit(0);
}
if (command === 'tick') {
  if (!flags.db && !process.env.QUEST_SERVICE_DB) {
    process.stderr.write('usage: quest-service tick --db PATH\n');
    process.exit(2);
  }
  let repo;
  try {
    repo = new SqliteRepository(String(flags.db ?? process.env.QUEST_SERVICE_DB));
    const clock = new PTClock();
    const leaders = createRoutineHandlers(repo, clock).tickAllLeaders();
    process.stdout.write(`${JSON.stringify({ leaders })}\n`);
  } catch (err) {
    process.stderr.write(`quest-service tick: ${err.message}\n`);
    process.exit(2);
  } finally {
    repo?.close();
  }
  process.exit(0);
}
if (command !== 'serve' && command !== 'fake') {
  process.stderr.write('usage: quest-service serve|fake [--host H] [--port N] [--db PATH] [--fixtures PATH] [--token-file PATH] [--routine-tick-interval SECONDS]\n');
  process.stderr.write('usage: quest-service tick --db PATH\n');
  process.stderr.write('usage: quest-service backup --db PATH --out PATH\n');
  process.exit(2);
}

// Python argparse (type=float) rejects a nonnumeric
// --routine-tick-interval with a usage error and exit 2 before
// serving. Mirror that here: Number('nope') is NaN, which
// startRoutineTicker would otherwise treat as a silently disabled
// ticker while the service starts normally.
let routineTickInterval = 0;
if (flags['routine-tick-interval'] !== undefined) {
  const raw = flags['routine-tick-interval'];
  const text = typeof raw === 'string' ? raw.trim() : '';
  const seconds = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(text)
    ? Number(text) : NaN;
  if (!Number.isFinite(seconds)) {
    process.stderr.write('usage: quest-service serve|fake [--host H] [--port N] [--db PATH] [--fixtures PATH] [--token-file PATH] [--routine-tick-interval SECONDS]\n');
    process.stderr.write(`quest-service ${command}: error: argument --routine-tick-interval: invalid float value: ${JSON.stringify(String(raw))}\n`);
    process.exit(2);
  }
  routineTickInterval = seconds;
}

const dbPath = command === 'serve' ? (flags.db ?? process.env.QUEST_SERVICE_DB) : null;
let repo;
try {
  repo = dbPath ? new SqliteRepository(String(dbPath)) : new MemoryRepository();
  repo.compactReplays?.();
} catch (err) {
  process.stderr.write(`quest-service ${command}: ${err.message}\n`);
  process.exit(2);
}
if (flags['token-file']) {
  const data = JSON.parse(readFileSync(String(flags['token-file']), 'utf8'));
  const tokens = Array.isArray(data) ? data : (data.tokens ?? []);
  for (const tok of tokens) {
    const rec = { ...tok };
    if ('secret' in rec) { rec._secret = rec.secret; delete rec.secret; }
    const existing = repo.getToken(rec.id);
    const same = existing && !existing.revoked
      && ['_secret', 'leader', 'session', 'run', 'scopes', 'label']
        .every((k) => JSON.stringify(existing[k]) === JSON.stringify(rec[k]));
    if (!same) repo.putToken(rec);
  }
}
if (command === 'fake') {
  const fixtures = String(flags.fixtures ?? TWO_LEADERS_PATH);
  if (existsSync(fixtures)) loadFixtureFile(repo, resolve(fixtures));
}

const clock = new PTClock();
// serve enforces the serve-mode scoped rules (ServiceHandlers);
// fake keeps the FakeHandlers surface plus the two fake objective
// writes. The handlers are mode-selected, never shared blindly.
const mode = command === 'serve' ? 'serve' : 'fake';
const { server, registry } = makeService({ repo, clock, mode });
registry.assertComplete();
server.warmReads();
// In-process routine ticker (serve only, as in cli.py): a positive
// --routine-tick-interval ticks every leader's due routines on
// that interval; 0/absent disables it and creates nothing.
const routineTicker = command === 'serve'
  ? startRoutineTicker(createRoutineHandlers(repo, clock), routineTickInterval)
  : null;
void routineTicker;
const host = String(flags.host ?? '127.0.0.1');
const port = Number(flags.port ?? (command === 'serve' ? 1913 : 8765));
server.listen(port, host, () => {
  const addr = server.address();
  process.stderr.write(`quest-service ${command} listening on http://${addr.address}:${addr.port}\n`);
});
process.on('SIGINT', () => server.close(() => { repo.close?.(); process.exit(0); }));
process.on('SIGTERM', () => server.close(() => { repo.close?.(); process.exit(0); }));

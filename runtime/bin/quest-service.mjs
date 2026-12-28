#!/usr/bin/env node
// quest-service serve|fake — local bin layout for the Node runtime.
// serve/fake boot the frozen boundary over the in-memory repository
// (the node:sqlite adapter lands with its own ticket; --db is parsed
// for CLI compatibility and noted on stderr). fake seeds the
// two-leaders fixture by default, as in Python.
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { PTClock } from '../src/clock.mjs';
import { MemoryRepository } from '../src/repository.mjs';
import { loadFixtureFile, makeService, TWO_LEADERS_PATH } from '../src/harness.mjs';

const argv = process.argv.slice(2);
const command = argv[0];
const flags = {};
for (let i = 1; i < argv.length; i += 1) {
  if (argv[i].startsWith('--')) {
    const name = argv[i].slice(2);
    const value = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
    flags[name] = value;
  }
}

if (command === 'backup') {
  process.stderr.write('quest-service backup: node:sqlite store not in this boundary slice\n');
  process.exit(2);
}
if (command !== 'serve' && command !== 'fake') {
  process.stderr.write('usage: quest-service serve|fake [--host H] [--port N] [--fixtures PATH] [--token-file PATH]\n');
  process.exit(2);
}

const repo = new MemoryRepository();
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
if (flags.db) {
  process.stderr.write('quest-service: --db accepted; in-memory store in this boundary slice\n');
}

const clock = new PTClock();
// serve enforces the serve-mode scoped rules (ServiceHandlers);
// fake keeps the FakeHandlers surface plus the two fake objective
// writes. The handlers are mode-selected, never shared blindly.
const mode = command === 'serve' ? 'serve' : 'fake';
const { server, registry } = makeService({ repo, clock, mode });
registry.assertComplete();
const host = String(flags.host ?? '127.0.0.1');
const port = Number(flags.port ?? (command === 'serve' ? 1913 : 8765));
server.listen(port, host, () => {
  const addr = server.address();
  process.stderr.write(`quest-service ${command} listening on http://${addr.address}:${addr.port}\n`);
});
process.on('SIGINT', () => server.close(() => process.exit(0)));

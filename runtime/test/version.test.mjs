// NOT-1670: one clean install provides quest, quest-service and
// quest-board at the same tag. Every CLI's `--version` must print
// the runtime package version (the value bumped to match the git
// tag before a release), so a tagged install can be checked with
// three identical version lines.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BOARD_VERSION } from '../src/board-server.mjs';
import { RUNTIME_VERSION } from '../src/version.mjs';

const RUNTIME_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(resolve(RUNTIME_ROOT, 'package.json'), 'utf8'));

function runBin(rel, args) {
  return spawnSync(process.execPath, [resolve(RUNTIME_ROOT, 'bin', rel), ...args], {
    encoding: 'utf8',
  });
}

test('all three CLIs --version print the runtime package version', () => {
  assert.equal(pkg.version, RUNTIME_VERSION);
  assert.equal(BOARD_VERSION, pkg.version);
  for (const rel of ['quest.mjs', 'quest-service.mjs', 'quest-board']) {
    const res = runBin(rel, ['--version']);
    assert.equal(res.status, 0, `${rel} --version: ${res.stdout} ${res.stderr}`);
    assert.equal(res.stdout.trim(), pkg.version, `${rel} --version`);
  }
});

test('runtime package is the scoped public release package', () => {
  assert.equal(pkg.name, '@not-so-fat/quest-service');
  assert.notEqual(pkg.private, true);
  assert.equal(pkg.publishConfig?.access, 'public');
  assert.equal(pkg.engines?.node, '>=22');
  for (const name of ['quest', 'quest-service', 'quest-board']) {
    assert.ok(pkg.bin?.[name], `bin.${name} present`);
  }
});

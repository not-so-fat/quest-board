// NOT-1699: the runtime npm test entry point must stay on Node 22
// built-in test discovery (`node --test` with no file list), so a new
// matching *.test.mjs suite runs without editing a manifest. A
// hand-maintained list or glob here silently stops covering nested
// suites, which is exactly the regression this test guards.
// Run: node --test runtime/test/discovery.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const pkg = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
);

test('runtime npm test uses Node built-in discovery without a file list', () => {
  assert.equal(pkg.scripts?.test, 'node --test');
  assert.doesNotMatch(pkg.scripts.test, /test\//);
  assert.doesNotMatch(pkg.scripts.test, /\*\.test\.mjs/);
});

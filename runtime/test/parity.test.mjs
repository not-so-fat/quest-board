// Parity gate (NOT-1661): every vendored agent-box case in
// tests/parity/cases replays against the real Node HTTP service
// over node:sqlite (runtime/src/parity-replay.mjs, a port of
// tests/parity/replay.py). Coverage rows must list vendored
// accepted + refused/contrast cases with the unchanged
// mapping.json / coverage.json / accepted-differences.json, and a
// deliberately changed expected result must fail by name.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  loadCases, runCase, PARITY_DIR,
} from '../src/parity-replay.mjs';

test('every vendored parity case passes against Node HTTP + SQLite', async (t) => {
  const cases = loadCases();
  const ids = Object.keys(cases).sort();
  assert.ok(ids.length > 0, 'vendored cases loaded');
  let failures = 0;
  for (const cid of ids) {
    await t.test(cid, async () => {
      const caseFailures = await runCase(cases[cid]);
      if (caseFailures.length) failures += 1;
      assert.deepEqual(caseFailures, [], caseFailures.join('\n'));
    });
  }
  assert.equal(failures, 0, `${failures} failing case(s)`);
});

test('coverage rows have accepted and refused/contrast cases', () => {
  const cases = loadCases();
  const coverage = JSON.parse(readFileSync(join(PARITY_DIR, 'coverage.json'), 'utf8'));
  // NOT-1927: R16/R17/R39 had only wait-rule refusals, which now
  // warn instead of refusing; those rows are accepted-only.
  const warnedOnlyRows = new Set(['R16', 'R17', 'R39']);
  for (const [row, spec] of Object.entries(coverage.rows ?? {})) {
    const accepted = spec.accepted ?? [];
    const refused = spec.refused_or_contrast ?? [];
    assert.ok(accepted.length > 0, `${row}: accepted`);
    assert.ok(refused.length > 0 || warnedOnlyRows.has(row), `${row}: refused_or_contrast`);
    for (const cid of [...accepted, ...refused]) {
      assert.ok(cid in cases, `${row}: ${cid} vendored`);
      assert.equal(cases[cid].row, row, `${row}: ${cid} row`);
    }
  }
});

test('accepted-differences.json stays empty', () => {
  const doc = JSON.parse(
    readFileSync(join(PARITY_DIR, 'accepted-differences.json'), 'utf8') || '[]',
  );
  assert.deepEqual(doc, []);
});

test('a deliberately changed expected result fails by name', async () => {
  const cases = loadCases();
  const accepted = cases['R01-accepted-valid-item'];
  assert.deepEqual(await runCase(accepted), []);
  const flipped = structuredClone(accepted);
  flipped.then.accepted = !flipped.then.accepted;
  const flipFailures = await runCase(flipped);
  assert.ok(flipFailures.length > 0, 'flipped accepted must fail');
  assert.match(flipFailures.join('\n'), /accepted mismatch|validate accepted mismatch/);

  const mutated = structuredClone(accepted);
  const firstObjective = Object.values(mutated.then.state_after.objectives)[0];
  assert.ok(firstObjective && 'title' in firstObjective, 'case carries a title to mutate');
  firstObjective.title = 'DELIBERATELY WRONG TITLE';
  const mutateFailures = await runCase(mutated);
  assert.ok(mutateFailures.length > 0, 'mutated state_after must fail');
  assert.match(mutateFailures.join('\n'), /state_after .*\.title/);
});

test('replay detects the disabled-hold regression', async () => {
  const cases = loadCases();
  const held = cases['R19-refused-prepare-held-misc'];
  assert.deepEqual(await runCase(held), []);
  const failures = await runCase(held, { disableHold: true });
  assert.ok(failures.length > 0, 'disabled-hold build must fail the case');
  const joined = failures.join('\n');
  assert.ok(
    joined.includes('accepted mismatch') || joined.includes('refusal code mismatch'),
    joined,
  );
});

// Self-contained asset resolution for the versioned runtime tree
// (NOT-1661). The runtime vendors its OpenAPI document, the
// agent-result schema and the two-leaders fake fixture under
// runtime/{openapi,schema,fixtures}/ so a clean copy of runtime/
// alone — installed immutably from git, with no Python tree beside
// it — runs stand-alone. When the vendored copies are absent (a
// partial checkout) resolution falls back to the same files at the
// repository root, preserving the pre-NOT-1661 layout byte-for-byte.
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SRC_DIR = dirname(fileURLToPath(import.meta.url));
export const RUNTIME_ROOT = resolve(SRC_DIR, '..');
export const REPO_ROOT = resolve(RUNTIME_ROOT, '..');

function vendoredOrRepo(vendoredRel, repoRel) {
  const vendored = resolve(RUNTIME_ROOT, vendoredRel);
  return existsSync(vendored) ? vendored : resolve(REPO_ROOT, repoRel);
}

export const OPENAPI_PATH = vendoredOrRepo(
  'openapi/quest-service.openapi.json',
  'openapi/quest-service.openapi.json',
);
export const RESULT_SCHEMA_PATH = vendoredOrRepo(
  'schema/agent-result-1.schema.json',
  'schema/agent-result-1.schema.json',
);
export const TWO_LEADERS_PATH = vendoredOrRepo(
  'fixtures/two-leaders.json',
  'tests/fixtures/quest-service/two-leaders.json',
);

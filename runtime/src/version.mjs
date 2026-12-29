// Single version source for the Node runtime release (NOT-1670):
// every CLI (`quest`, `quest-service`, `quest-board`) prints the
// runtime package.json version for `--version`, so one tagged
// install is verifiable as three identical version lines equal to
// the tag. The release process bumps runtime/package.json to the
// tag version before tagging; nothing else hardcodes a version.
import { readFileSync } from 'node:fs';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

export const RUNTIME_VERSION = pkg.version;

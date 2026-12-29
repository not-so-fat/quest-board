#!/usr/bin/env node
// quest — thin HTTP client CLI (see src/cli.mjs for the contract).
// Also linked as bin/quest. Stdin is read only for a `result submit`
// that parses cleanly without --input, matching cli.py (parse first,
// then read): abbreviated flags are resolved by the real parser, and
// --help / usage errors never wait on stdin.
import { runQuest, readStdin, shouldReadStdin } from '../src/cli.mjs';

let stdinText = '';
if (shouldReadStdin(process.argv.slice(2))) {
  stdinText = await readStdin();
}
process.exit(await runQuest(process.argv.slice(2), { stdinText }));

#!/usr/bin/env node
// quest — thin HTTP client CLI (see src/cli.mjs for the contract).
// Also linked as bin/quest. Stdin is read only for `result submit`
// without --input, matching cli.py.
import { runQuest, readStdin } from '../src/cli.mjs';

function wantsStdin(argv) {
  const valueGlobals = new Set(['--base-url', '--token', '--token-file']);
  const positionals = [];
  for (let i = 0; i < argv.length && positionals.length < 2; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const name = arg.split('=')[0];
      if (valueGlobals.has(name) && !arg.includes('=')) i += 1;
      continue;
    }
    if (arg.length > 1 && arg.startsWith('-')) continue;
    positionals.push(arg);
  }
  const hasInput = argv.some((a) => a === '--input' || a.startsWith('--input='));
  return positionals[0] === 'result' && positionals[1] === 'submit' && !hasInput;
}

let stdinText = '';
if (wantsStdin(process.argv.slice(2))) {
  stdinText = await readStdin();
}
process.exit(await runQuest(process.argv.slice(2), { stdinText }));

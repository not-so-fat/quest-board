#!/usr/bin/env node
// quest — thin HTTP client CLI (see src/cli.mjs for the contract).
import { runQuest, readStdin } from '../src/cli.mjs';

let stdinText = '';
if (process.argv.includes('result') && !process.argv.includes('--input')) {
  stdinText = await readStdin();
}
process.exit(await runQuest(process.argv.slice(2), { stdinText }));

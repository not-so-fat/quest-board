#!/usr/bin/env node
// quest-board — board page server + snapshot validator (see
// src/board-cli.mjs). Live mode serves the scoped quest-service
// board per request; --snapshot-cmd is the isolated legacy source.
import { main } from '../src/board-cli.mjs';

process.exit(await main(process.argv.slice(2)));

// quest-board CLI: --version, serve, and validate.
// Port of src/quest_board/cli.py: same flags, same serve-source
// rules and messages, same validate behavior and exit codes
// (0 ok, 1 invalid snapshot, 2 usage/source errors). The legacy
// --snapshot-cmd source is preserved in isolation: it can never
// be combined with --quest-url, and live mode never runs it.

import { readFileSync } from 'node:fs';
import { BOARD_VERSION, createBoardServer } from './board-server.mjs';
import { SnapshotError, validateSnapshot } from './board-snapshot.mjs';

export const VERSION = BOARD_VERSION;

const USAGE = 'usage: quest-board [-h] [--version] {serve,validate} ...';
const SERVE_USAGE = 'usage: quest-board serve [-h] [--snapshot-cmd SNAPSHOT_CMD] [--quest-url QUEST_URL] [--leader LEADER] [--leader-token LEADER=TOKEN] [--quest-token QUEST_TOKEN] [--quest-token-file QUEST_TOKEN_FILE] [--quest-timeout QUEST_TIMEOUT] [--action-cmd ACTION_CMD] [--host HOST] [--port PORT] [--tack]';
const VALIDATE_USAGE = 'usage: quest-board validate [-h] path';

const SERVE_VALUE_FLAGS = new Set([
  'snapshot-cmd', 'quest-url', 'leader', 'leader-token', 'quest-token', 'quest-token-file',
  'quest-timeout', 'action-cmd', 'host', 'port',
]);
// Repeatable value flags (tack.scope.v1 configured grants):
// --leader may repeat to configure several leaders and
// --leader-token LEADER=TOKEN gives each its own grant token.
const SERVE_REPEATABLE_FLAGS = new Set(['leader', 'leader-token']);
// Boolean serve flags: --tack publishes the Tack shell
// (tack.shell.v1) at / and /tack; bare --tack (or --tack=true).
const SERVE_BOOLEAN_FLAGS = new Set(['tack']);

function flagKey(name) {
  return name.replace(/-([a-z])/g, (_m, c) => c.toUpperCase());
}

// Parse `--flag value` / `--flag=value` pairs from args. Returns
// {values, positionals} or {error} with an argparse-style message.
function parseFlags(args, valueFlags, booleanFlags = new Set(), repeatableFlags = new Set()) {
  const values = {};
  const positionals = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg.startsWith('--') && arg.length > 2) {
      const eq = arg.indexOf('=');
      const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
      if (booleanFlags.has(name)) {
        const raw = eq === -1 ? 'true' : arg.slice(eq + 1);
        if (raw === 'true' || raw === '1') values[flagKey(name)] = true;
        else if (raw === 'false' || raw === '0') values[flagKey(name)] = false;
        else return { error: `argument --${name}: invalid boolean value: '${raw}'` };
        continue;
      }
      if (!valueFlags.has(name)) {
        return { error: `unrecognized arguments: --${name}` };
      }
      let value;
      if (eq !== -1) {
        value = arg.slice(eq + 1);
      } else if (i + 1 < args.length) {
        value = args[i + 1];
        i += 1;
      } else {
        return { error: `argument --${name}: expected one argument` };
      }
      values[flagKey(name)] = value;
      if (repeatableFlags.has(name)) {
        const listKey = `${flagKey(name)}List`;
        if (!Array.isArray(values[listKey])) values[listKey] = [];
        values[listKey].push(value);
      }
    } else if (arg === '-h' || arg === '--help') {
      values.help = true;
    } else {
      positionals.push(arg);
    }
  }
  return { values, positionals };
}

function usageError(message, usage, stderr) {
  stderr.write(`${usage}\n`);
  stderr.write(`quest-board: error: ${message}\n`);
  return 2;
}

export async function main(argv = [], { stdout = process.stdout, stderr = process.stderr, env = process.env } = {}) {
  const args = [...argv];

  // --version is a top-level flag: anywhere before the subcommand
  // (argparse rejects it after `serve`, as an unrecognized flag).
  const firstPositional = args.findIndex((a) => !a.startsWith('-'));
  const topLevel = firstPositional === -1 ? args : args.slice(0, firstPositional);
  if (topLevel.includes('--version')) {
    stdout.write(`${VERSION}\n`);
    return 0;
  }
  if (args.length === 0 || args[0] === '-h' || args[0] === '--help') {
    if (args.length === 0) {
      stderr.write(`${USAGE}\n`);
      return 2;
    }
    stdout.write(`${USAGE}\n`);
    return 0;
  }

  const command = args[0];
  const rest = args.slice(1);

  if (command === 'serve') {
    return serveCommand(rest, { stdout, stderr, env });
  }
  if (command === 'validate') {
    return validateCommand(rest, { stdout, stderr });
  }
  stderr.write(`${USAGE}\n`);
  stderr.write(`quest-board: error: argument command: invalid choice: '${command}' (choose from 'serve', 'validate')\n`);
  return 2;
}

export const runBoard = main;

async function serveCommand(rest, { stderr, env }) {
  const parsed = parseFlags(rest, SERVE_VALUE_FLAGS, SERVE_BOOLEAN_FLAGS, SERVE_REPEATABLE_FLAGS);
  if (parsed.error) return usageError(parsed.error, SERVE_USAGE, stderr);
  const { values, positionals } = parsed;
  if (values.help) {
    process.stdout.write(`${SERVE_USAGE}\n`);
    return 0;
  }
  if (positionals.length) {
    return usageError(`unrecognized arguments: ${positionals.join(' ')}`, SERVE_USAGE, stderr);
  }

  const snapshotCmd = values.snapshotCmd ?? '';
  const questUrl = values.questUrl ?? '';
  // tack.scope.v1 grants: --leader repeats for each configured
  // leader; the first is the legacy primary leader.
  const leaderList = Array.isArray(values.leaderList) && values.leaderList.length
    ? [...values.leaderList]
    : (values.leader ? [values.leader] : []);
  const leader = leaderList[0] ?? '';
  const actionCmd = values.actionCmd ?? '';
  const host = values.host ?? '127.0.0.1';
  const portRaw = values.port ?? '8765';
  const timeoutRaw = values.questTimeout ?? '5';
  const questToken = 'questToken' in values ? values.questToken : env.QUEST_SERVICE_TOKEN;
  const questTokenFile = 'questTokenFile' in values ? values.questTokenFile : env.QUEST_SERVICE_TOKEN_FILE;

  const port = Number(portRaw);
  if (!/^-?\d+$/.test(String(portRaw).trim()) || !Number.isInteger(port)) {
    stderr.write(`${SERVE_USAGE}\n`);
    stderr.write(`quest-board serve: error: argument --port: invalid int value: '${portRaw}'\n`);
    return 2;
  }
  const questTimeout = Number(timeoutRaw);
  if (String(timeoutRaw).trim() === '' || !Number.isFinite(questTimeout)) {
    stderr.write(`${SERVE_USAGE}\n`);
    stderr.write(`quest-board serve: error: argument --quest-timeout: invalid float value: '${timeoutRaw}'\n`);
    return 2;
  }

  // Source-selection rules in Python order, with Python messages.
  const fail = (message) => {
    stderr.write(`quest-board serve: ${message}\n`);
    stderr.write(`${USAGE}\n`);
    return 2;
  };
  if (Boolean(snapshotCmd) === Boolean(questUrl)) {
    return fail('pass exactly one of --snapshot-cmd and --quest-url');
  }
  if (questUrl && !leaderList.length) {
    return fail('--leader is required with --quest-url');
  }
  if (leaderList.length && !questUrl) {
    return fail('--leader requires --quest-url');
  }
  if (new Set(leaderList).size !== leaderList.length) {
    return fail('--leader must not repeat a leader');
  }
  if (questTimeout <= 0) {
    return fail('--quest-timeout must be positive');
  }

  // Per-leader grant tokens: --leader-token LEADER=TOKEN, repeated.
  const leaderTokens = {};
  for (const raw of values.leaderTokenList ?? []) {
    const eq = String(raw).indexOf('=');
    if (eq <= 0) {
      return usageError(`argument --leader-token: expected LEADER=TOKEN, got '${raw}'`, SERVE_USAGE, stderr);
    }
    leaderTokens[String(raw).slice(0, eq)] = String(raw).slice(eq + 1);
  }

  let token = null;
  if (questUrl) {
    if (questTokenFile) {
      try {
        token = readFileSync(String(questTokenFile), 'utf8').trim();
      } catch (exc) {
        stderr.write(`quest-board serve: cannot read token file: ${exc?.message ?? exc}\n`);
        return 2;
      }
    } else {
      token = questToken ?? null;
    }
  }

  let server;
  try {
    server = createBoardServer({
      snapshotCmd, actionCmd, host, port,
      questUrl, leader, questToken: token, questTimeout,
      leaders: leaderList.length
        ? leaderList.map((name) => ({ leader: name, token: leaderTokens[name] ?? null }))
        : null,
      tack: values.tack === true,
    });
  } catch (exc) {
    stderr.write(`quest-board serve: ${exc?.message ?? exc}\n`);
    return 2;
  }

  return new Promise((resolvePromise) => {
    let settled = false;
    const finish = (code) => {
      if (!settled) { settled = true; resolvePromise(code); }
    };
    server.on('error', (exc) => {
      stderr.write(`quest-board serve: ${exc?.message ?? exc}\n`);
      finish(1);
    });
    server.listen(port, host, () => {
      const addr = server.address();
      stderr.write(`quest-board ${VERSION} listening on http://${addr.address}:${addr.port}\n`);
    });
    const shutdown = () => {
      server.close(() => finish(0));
      // Do not let keep-alive sockets hold the CLI open.
      if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections();
      setTimeout(() => { try { server.closeAllConnections?.(); } catch { /* gone */ } }, 250).unref?.();
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  });
}

function validateCommand(rest, { stdout, stderr }) {
  const parsed = parseFlags(rest, new Set());
  if (parsed.error) return usageError(parsed.error, VALIDATE_USAGE, stderr);
  if (parsed.values.help) {
    stdout.write(`${VALIDATE_USAGE}\n`);
    return 0;
  }
  if (parsed.positionals.length !== 1) {
    if (parsed.positionals.length === 0) {
      return usageError('the following arguments are required: path', VALIDATE_USAGE, stderr);
    }
    return usageError(`unrecognized arguments: ${parsed.positionals.slice(1).join(' ')}`, VALIDATE_USAGE, stderr);
  }
  let data;
  try {
    const text = readFileSync(parsed.positionals[0], 'utf8');
    data = JSON.parse(text);
  } catch (exc) {
    stderr.write(`invalid snapshot: ${exc?.message ?? exc}\n`);
    return 1;
  }
  try {
    validateSnapshot(data);
  } catch (exc) {
    if (exc instanceof SnapshotError) {
      stderr.write(`invalid snapshot: ${exc.message}\n`);
      return 1;
    }
    throw exc;
  }
  stdout.write('ok\n');
  return 0;
}

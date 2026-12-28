#!/usr/bin/env node
// Quest-service CLI.
//   node service/cli.mjs serve [--host 127.0.0.1] [--port 1913]
//                              [--db path] [--tokens-file file]
//   node service/cli.mjs backup  --db path --to backup.db [--journal journal.json]
//   node service/cli.mjs restore --from backup.db [--journal journal.json]
// Tokens: --tokens-file JSON or QUEST_SERVICE_TOKENS env JSON mapping
// token -> "leader:read,write" | {leader, scopes} (admin: scopes incl "admin").
import { QuestStore } from "./store.mjs";
import { startQuestService, tokensFromEnvOrFile } from "./server.mjs";

function arg(args, name, fallback) {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}

const [command, ...rest] = process.argv.slice(2);
const dbPath = arg(rest, "--db", process.env.QUEST_SERVICE_DB || "quest-service.db");

if (command === "serve") {
  const host = arg(rest, "--host", "127.0.0.1");
  const port = Number(arg(rest, "--port", process.env.QUEST_SERVICE_PORT || 1913));
  const tokens = tokensFromEnvOrFile(arg(rest, "--tokens-file", null));
  const { port: actual } = await startQuestService({
    dbPath, host, port, tokens,
  });
  console.log(`quest-service listening on http://${host}:${actual} db=${dbPath}`);
} else if (command === "backup") {
  const to = arg(rest, "--to", null);
  const journal = arg(rest, "--journal", null);
  if (!to) { console.error("backup requires --to <path>"); process.exit(2); }
  const store = new QuestStore(dbPath).open();
  const out = store.backupTo(to, journal);
  store.close();
  console.log(JSON.stringify(out));
} else if (command === "restore") {
  const from = arg(rest, "--from", null);
  const journal = arg(rest, "--journal", null);
  if (!from) { console.error("restore requires --from <path>"); process.exit(2); }
  const store = QuestStore.restoreFrom(from, journal);
  const info = { revisions: store.revisions(), user_version: store.userVersion() };
  store.close();
  console.log(JSON.stringify(info));
} else {
  console.error("usage: cli.mjs serve|backup|restore [options]");
  process.exit(2);
}

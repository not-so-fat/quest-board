// HTTP server: serves the board page, its assets, and action
// proxying. Port of src/quest_board/server.py.
//
// Two snapshot sources, exactly one per server:
// - live: questUrl + leader -- every page request performs one
//   scoped GET /v1/leaders/<leader>/board against the quest
//   service. Nothing stale is served and no fallback copy is kept, so
//   the first load after a service commit already shows it, and
//   an unavailable service answers an explicit 502 instead of a
//   stale page. The fetch carries If-None-Match with the last 200's
//   ETag; only a 304 for that revision reuses its parsed board, so
//   the page is still exactly the service's current revision. No
//   subprocess runs in live GETs.
// - pre-cutover (legacy, isolated): snapshotCmd -- a command (no
//   shell) whose stdout is the snapshot document, run on every
//   page request.
//
// Actions are proxied to an action command in both modes:
// POST /actions/<name> with a JSON body runs `<action-cmd> <name>`
// with the envelope JSON on stdin and returns the command's JSON
// stdout. Commands are split with POSIX shlex rules and run
// without a shell. The server binds loopback by default, and the
// quest-service bearer token is only ever sent to the quest
// service -- it never appears in a page, header, or log line.

import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderPage, scriptJson } from './board-render.mjs';
import { journalModel, needsCount } from './board-journal.mjs';
import { pythonFloatRepr } from './python-json.mjs';
import {
  SNAPSHOT_SCHEMA,
  SnapshotError,
  fetchBoardSnapshot,
  runCommandCapture,
  runSnapshotCmd,
  shlexSplit,
} from './board-snapshot.mjs';

import { RUNTIME_VERSION } from './version.mjs';

export const BOARD_VERSION = RUNTIME_VERSION;

// Tack shell contract: the installed board's shared Tack design
// system (lemon header, sky navigation, contextual rail), served
// only when the server is started with tack enabled (--tack).
// Without it the standalone journal is unchanged at /.
export const TACK_CONTRACT = 'tack.shell.v1';

const ACTION_NAME_RE = /^[a-z][a-z0-9-]*$/;
export const ASSETS = {
  'board.css': 'text/css; charset=utf-8',
  'board.js': 'text/javascript; charset=utf-8',
  'tack.css': 'text/css; charset=utf-8',
  'tack.js': 'text/javascript; charset=utf-8',
  'favicon.svg': 'image/svg+xml; charset=utf-8',
  'barlow-condensed-medium.ttf': 'font/ttf',
};
// The font never changes between releases; styles and script
// revalidate so a deploy shows at once.
const ASSET_CACHE = { 'barlow-condensed-medium.ttf': 'public, max-age=86400' };

const here = dirname(fileURLToPath(import.meta.url));
// Journal assets ship with the Node runtime (runtime/assets/).
const DEFAULT_ASSETS_DIR = resolve(here, '..', 'assets');

// Python json.dumps() defaults: ', ' / ': ' separators and
// ensure_ascii=True. Numbers that JSON.parse cannot distinguish
// (1 vs 1.0) serialize the JS way; everything else matches.
export function pyJsonDumps(value) {
  if (value === null) return 'null';
  if (value === true) return 'true';
  if (value === false) return 'false';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'null';
  // A BigInt from the lossless board fetch is a Python int: emit
  // it as a JSON number, never the quoted string fallback below.
  // A PythonFloat (Number object) likewise emits its Python float
  // spelling instead of collapsing to an empty object.
  if (typeof value === 'bigint') return String(value);
  if (value instanceof Number) {
    const v = value.valueOf();
    return Number.isFinite(v) ? pythonFloatRepr(v) : 'null';
  }
  if (typeof value === 'string') return pyJsonString(value);
  if (Array.isArray(value)) return `[${value.map(pyJsonDumps).join(', ')}]`;
  if (typeof value === 'object') {
    const parts = [];
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue;
      parts.push(`${pyJsonString(k)}: ${pyJsonDumps(v)}`);
    }
    return `{${parts.join(', ')}}`;
  }
  return pyJsonString(String(value));
}

function pyJsonString(s) {
  let out = '"';
  for (const ch of s) {
    const code = ch.codePointAt(0);
    if (ch === '"') out += '\\"';
    else if (ch === '\\') out += '\\\\';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (ch === '\b') out += '\\b';
    else if (ch === '\f') out += '\\f';
    else if (code < 0x20) out += `\\u${code.toString(16).padStart(4, '0')}`;
    else if (code < 0x80) out += ch;
    else if (code <= 0xffff) out += `\\u${code.toString(16).padStart(4, '0')}`;
    else {
      // Astral characters serialize as a UTF-16 surrogate pair.
      const pair = String.fromCodePoint(code);
      out += `\\u${pair.charCodeAt(0).toString(16).padStart(4, '0')}`;
      out += `\\u${pair.charCodeAt(1).toString(16).padStart(4, '0')}`;
    }
  }
  return `${out}"`;
}

function lastStderrLine(stderr) {
  const stripped = String(stderr ?? '').trim();
  if (!stripped) return '';
  const lines = stripped.split(/\r\n|\r|\n/);
  return lines[lines.length - 1].slice(0, 200);
}

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#x27;');
}

function tackBadge(task) {
  if (task.ask) return '<span class="tack-badge" data-state="needs-you">Needs you</span>';
  if (task.live) return '<span class="tack-badge" data-state="active">Active</span>';
  if (task.done) return '<span class="tack-badge" data-state="done">Done</span>';
  if (task.planned) return '<span class="tack-badge" data-state="planned">Planned</span>';
  return '<span class="tack-badge" data-state="open">Open</span>';
}

// The Tack shell page for this load's scoped board. Data is the
// journal model (board-journal.mjs) — the same server-side scoped
// read the journal uses, so no evidence or raw records reach the
// page. Route slots for sibling screens exist as landmarks
// (data-route-slot); only links whose routes this server actually
// serves are rendered, unavailable ones stay hidden. The
// needs-you answers sit in a closed <details> in the rail:
// secondary choices stay closed until invoked.
export function renderTackPage(snapshot) {
  const model = journalModel(snapshot);
  const title = snapshot.title || 'Quests';
  const leader = String(snapshot.leader || '');
  const needs = [];
  const rows = [];
  const allQuests = [...model.quests, model.misc];
  for (const q of allQuests) {
    for (const t of q.tasks) {
      rows.push({ quest: q.title, task: t });
      // The rail only carries asks the summary count claims:
      // needsCount() excludes done quests, so a done quest's ask
      // renders no answer form here either.
      if (t.ask && !q.done) needs.push({ quest: q, task: t });
    }
  }
  const diagnostics = Array.isArray(snapshot.diagnostics) ? snapshot.diagnostics : [];
  const notice = diagnostics.length
    ? `<p class="tack-notice" role="status">Partial data: ${diagnostics.length} record${diagnostics.length === 1 ? '' : 's'} could not be read in full and ${diagnostics.length === 1 ? 'is' : 'are'} shown as unknown below. Reload to retry.</p>`
    : '';
  const goalCards = Object.entries(model.goals).map(([id, g]) => {
    const mine = model.quests.filter((q) => q.goal === id);
    const items = mine.map((q) => `<li>${esc(q.title)}</li>`).join('');
    return `<section class="tack-card"><h2>${esc(g[0])}</h2><ul>${items || '<li>No open quests</li>'}</ul></section>`;
  }).join('');
  const tableRows = rows.map(({ quest, task }) => (
    `<tr><td data-label="Objective">${esc(task.label)}</td>`
    + `<td data-label="Quest">${esc(quest)}</td>`
    + `<td data-label="Worker">${esc(task.worker)}</td>`
    + `<td data-label="State">${tackBadge(task)}</td></tr>`
  )).join('') || '<tr><td data-label="Objective" colspan="4">No objectives</td></tr>';
  const railAsks = needs.map(({ quest, task }) => (
    `<div class="tack-ask"><p><strong>${esc(task.label)}</strong> — ${esc(task.ask)}</p>`
    + `<form class="tack-answer-form" data-goal="${esc(quest.goal)}" data-quest="${esc(quest.id)}" data-objective="${esc(task.id)}">`
    + '<input name="answer" aria-label="Your answer" placeholder="Your answer" autocomplete="off" required>'
    + '<button type="submit">Answer</button><span class="tack-answer-status" role="status"></span></form></div>'
  )).join('');
  const sessionLabels = new Set();
  for (const sig of snapshot.signals || []) {
    if (sig && sig.kind === 'session' && sig.key) sessionLabels.add(String(sig.key));
  }
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="tack-contract" content="${TACK_CONTRACT}">
<title>${esc(title)} · Tack</title>
<link rel="icon" href="/assets/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/assets/tack.css">
</head><body class="tack-shell" data-tack-contract="${TACK_CONTRACT}" data-revision="${esc(snapshot.revision ?? '')}">
<header class="tack-header">
<button class="tack-menu" id="tack-menu" aria-expanded="false" aria-controls="tack-nav" aria-label="Menu">Menu</button>
<p class="tack-brand">Tack</p><span class="tack-title">${esc(title)}</span>
<label class="tack-leader">Leader <select id="tack-leader" aria-label="Leader"><option selected>${esc(leader)}</option></select></label>
</header>
<div class="tack-layout">
<nav class="tack-nav" id="tack-nav" aria-label="Tack" data-route-slot="nav">
<a href="/tack" aria-current="page">Board</a>
<a href="/journal">Journal</a>
</nav>
<main class="tack-main" data-route="board">
<h1>${esc(title)}</h1>
${notice}
<div class="tack-goals">${goalCards}</div>
<table class="tack-table"><caption>Objectives</caption><thead><tr>
<th scope="col">Objective</th><th scope="col">Quest</th><th scope="col">Worker</th><th scope="col">State</th>
</tr></thead><tbody>${tableRows}</tbody></table>
</main>
<aside class="tack-rail" aria-label="Contextual">
<details class="tack-card tack-details" data-route-slot="needs-you"><summary>Needs you (${needsCount(model)})</summary>
${railAsks || '<p>Nothing needs you right now.</p>'}
</details>
<section class="tack-card" data-route-slot="leader"><h2>Leader</h2><p>${esc(leader)}</p><p><span class="tack-badge" data-state="active">Revision ${esc(snapshot.revision ?? 'unknown')}</span></p></section>
<section class="tack-card" data-route-slot="sessions"><h2>Sessions</h2><p>${sessionLabels.size} session${sessionLabels.size === 1 ? '' : 's'} attached to this board.</p></section>
</aside>
</div>
<script id="data" type="application/json">${scriptJson(model)}</script>
<script src="/assets/tack.js"></script>
</body></html>
`;
}

export function validateBoardServerOptions({
  snapshotCmd = '',
  questUrl = '',
  leader = '',
  questTimeout = 5,
} = {}) {
  if (questUrl && snapshotCmd) {
    throw new Error('pass only one of snapshot_cmd and quest_url');
  }
  if (questUrl && !leader) {
    throw new Error('leader is required when quest_url is given');
  }
  if (leader && !questUrl) {
    throw new Error('leader requires quest_url');
  }
  if (!questUrl && !snapshotCmd) {
    throw new Error('one of snapshot_cmd and quest_url is required');
  }
  if (questTimeout === null || questTimeout === undefined || !(questTimeout > 0)) {
    throw new Error('quest_timeout must be positive');
  }
}

export function createBoardServer({
  snapshotCmd = '',
  actionCmd = '',
  host = '127.0.0.1',
  port = 8765,
  questUrl = '',
  leader = '',
  questToken = null,
  questTimeout = 5,
  actionTimeout = 10,
  assetsDir = DEFAULT_ASSETS_DIR,
  version = BOARD_VERSION,
  tack = false,
} = {}) {
  validateBoardServerOptions({ snapshotCmd, questUrl, leader, questTimeout });
  const tackEnabled = Boolean(tack);

  // Last 200 board, reused only when the service answers 304 for
  // its revision (see fetchBoardSnapshot), plus its rendered page.
  const revalidate = { etag: '', snapshot: null };
  let rendered = { snapshot: null, html: '' };
  const pageFor = (snapshot) => {
    if (rendered.snapshot !== snapshot) rendered = { snapshot, html: renderPage(snapshot) };
    return rendered.html;
  };
  let renderedTack = { snapshot: null, html: '' };
  const tackPageFor = (snapshot) => {
    if (renderedTack.snapshot !== snapshot) renderedTack = { snapshot, html: renderTackPage(snapshot) };
    return renderedTack.html;
  };

  async function loadSnapshot() {
    if (questUrl) {
      return fetchBoardSnapshot(questUrl, leader, { token: questToken, timeout: questTimeout, revalidate });
    }
    return runSnapshotCmd(snapshotCmd);
  }

  const server = createServer(async (req, res) => {
    const send = (status, body, contentType = 'text/plain; charset=utf-8', extraHeaders = {}) => {
      const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
      res.writeHead(status, {
        'Content-Type': contentType,
        'Content-Length': buf.length,
        Server: `quest-board/${version}`,
        ...extraHeaders,
      });
      res.end(buf);
    };

    try {
      const path = String(req.url ?? '').split('?', 1)[0];
      const method = req.method ?? 'GET';

      if (method === 'GET') {
        if (path === '/healthz') {
          send(200, pyJsonDumps({ ok: true, version }), 'application/json');
          return;
        }
        if (path.startsWith('/assets/')) {
          const name = path.slice('/assets/'.length);
          if (name in ASSETS) {
            try {
              const data = readFileSync(resolve(assetsDir, name));
              send(200, data, ASSETS[name], { 'Cache-Control': ASSET_CACHE[name] || 'no-cache' });
            } catch {
              send(404, 'not found');
            }
          } else {
            send(404, 'not found');
          }
          return;
        }
        if (path === '/' || path === '/tack' || path === '/journal' || path === '/snapshot.json') {
          // Route slots: the Tack shell exists only when enabled
          // (--tack); without it /tack stays unavailable and /
          // remains the standalone journal exactly as before.
          // /journal always serves the journal page.
          const isTackPage = path === '/tack' || (tackEnabled && path === '/');
          if (path === '/tack' && !tackEnabled) {
            send(404, 'not found');
            return;
          }
          let snapshot;
          try {
            snapshot = await loadSnapshot();
          } catch (err) {
            if (!(err instanceof SnapshotError)) throw err;
            const label = questUrl ? 'quest board unavailable' : 'snapshot unavailable';
            send(502, `${label}: ${err.message}`);
            return;
          }
          const headers = {};
          const revision = snapshot.revision;
          if ((typeof revision === 'number' && Number.isInteger(revision)) || typeof revision === 'bigint') {
            headers.ETag = `"${revision}"`;
          }
          if (questUrl) headers['Cache-Control'] = 'no-store';
          if (path === '/snapshot.json') {
            send(200, pyJsonDumps(snapshot), 'application/json', headers);
          } else if (isTackPage) {
            headers['X-Tack-Contract'] = TACK_CONTRACT;
            send(200, tackPageFor(snapshot), 'text/html; charset=utf-8', headers);
          } else {
            send(200, pageFor(snapshot), 'text/html; charset=utf-8', headers);
          }
          return;
        }
        send(404, 'not found');
        return;
      }

      if (method === 'POST') {
        const match = /^\/actions\/([^/]+)$/.exec(path);
        if (!match || !ACTION_NAME_RE.test(match[1])) {
          send(404, 'not found');
          return;
        }
        const action = match[1];
        // Action failures are structured JSON, never bare text:
        // {ok:false, definitive, error}. definitive:true means the
        // write certainly did not run/commit (bad body, no action
        // command, or the action command's documented refusal), so
        // a client may offer an explicit retry. definitive:false
        // means the outcome is unknown (command died with no JSON
        // verdict, timed out, or printed no JSON): a client must
        // not replay blindly — it checks status first. The journal
        // client reads ok/r.ok the same way it read the old text.
        const sendActionError = (status, error, definitive, extra = {}) => {
          send(status, pyJsonDumps({ ok: false, definitive, error, ...extra }), 'application/json');
        };
        if (!actionCmd) {
          sendActionError(501, 'no action command configured', true);
          return;
        }
        // Mirror the Python Content-Length read: an unparsable or
        // absent length means no body bytes are consumed and the
        // payload defaults to {}.
        let length = 0;
        const rawLength = req.headers['content-length'];
        if (rawLength !== undefined) {
          const parsed = Number(String(rawLength).trim());
          length = Number.isFinite(parsed) && /^-?\d+$/.test(String(rawLength).trim()) ? parsed : 0;
        }
        let raw;
        if (length > 0) {
          const chunks = [];
          let total = 0;
          for await (const chunk of req) {
            const remain = length - total;
            if (remain <= 0) break;
            const piece = chunk.subarray(0, remain);
            chunks.push(piece);
            total += piece.length;
          }
          raw = Buffer.concat(chunks);
        } else {
          // Drain whatever arrived so the socket stays consistent;
          // the payload still defaults to {} as in Python.
          for await (const _chunk of req) { /* discard */ }
          raw = Buffer.from('{}', 'utf8');
        }
        let payload;
        try {
          const text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
          payload = JSON.parse(text || '{}');
          if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
            throw new Error('body must be a JSON object');
          }
        } catch (exc) {
          sendActionError(400, `bad action body: ${exc?.message ?? exc}`, true);
          return;
        }
        // Forward the Idempotency-Key header into the envelope the
        // action command receives (payload.idempotency_key): the
        // header is not dropped. An explicit payload key wins; the
        // header is the fallback for clients that send it there.
        const headerKey = req.headers['idempotency-key'];
        if (typeof headerKey === 'string' && headerKey && payload.idempotency_key === undefined) {
          payload.idempotency_key = headerKey;
        }
        const envelope = { action, snapshot_schema: SNAPSHOT_SCHEMA, payload };
        const argv = [...shlexSplit(actionCmd), action];
        let proc;
        try {
          proc = await runCommandCapture(argv, { input: pyJsonDumps(envelope), timeoutMs: actionTimeout * 1000 });
        } catch (exc) {
          // Spawn failure/timeout: the command may have run and
          // committed before dying — outcome unknown.
          sendActionError(502, `action command failed: ${exc?.message ?? exc}`, false);
          return;
        }
        if (proc.code !== 0) {
          const detail = lastStderrLine(proc.stderr);
          const error = `action command exited ${proc.code}` + (detail ? `: ${detail}` : '');
          // Only the documented refusal verdict is definitive:
          // exit 1 with a JSON {code,message,...} object on stdout
          // (the quest CLI's refusal shape — the service refused,
          // nothing committed). Preserve it as `refusal` and mark
          // definitive so clients may retry explicitly. Any other
          // exit code, or JSON that is not that verdict shape (a
          // diagnostic printed after a possible commit), leaves
          // the outcome unknown: definitive:false.
          let refusal = null;
          try {
            const parsed = JSON.parse(proc.stdout);
            if (proc.code === 1
              && parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
              && typeof parsed.code === 'string' && parsed.code
              && typeof parsed.message === 'string' && parsed.message) {
              refusal = parsed;
            }
          } catch { /* no JSON verdict */ }
          if (refusal) sendActionError(502, error, true, { refusal });
          else sendActionError(502, error, false);
          return;
        }
        let result;
        try {
          result = JSON.parse(proc.stdout);
        } catch {
          sendActionError(502, 'action command did not print JSON', false);
          return;
        }
        send(200, pyJsonDumps(result), 'application/json');
        return;
      }

      send(501, `Unsupported method ('${method}')`);
    } catch (err) {
      // Keep the server alive; unexpected handler errors surface
      // the same way BaseHTTPRequestHandler aborts the request.
      try {
        if (!res.headersSent) send(502, `snapshot unavailable: ${err?.message ?? err}`);
        else res.end();
      } catch { /* socket already gone */ }
    }
  });

  server.boardConfig = {
    snapshotCmd, actionCmd, host, port, questUrl, leader, questTimeout,
    tack: tackEnabled,
  };
  return server;
}

// Python name, kept as an alias for ported callers.
export const makeServer = createBoardServer;
export const makeBoardServer = createBoardServer;

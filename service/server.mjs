// Loopback quest-service HTTP API (node:http only).
// One box owns writes: a single QuestStore/SQLite file behind this
// server is the only writer. Board reads serve the transactional
// board row materialized in the same transaction as the write — no
// request-time leader analysis, no periodic snapshot fallback.
import http from "node:http";
import fs from "node:fs";
import { QuestStore, ApiError, StoreUnavailable, KINDS_PLURAL } from "./store.mjs";

export function normalizeTokens(raw = {}) {
  const out = new Map();
  const entries = raw instanceof Map ? raw.entries() : Object.entries(raw);
  for (const [token, v] of entries) {
    if (typeof v === "string") {
      const [leader, scopesCsv] = v.split(":");
      out.set(token, { leader: leader || "*", scopes: (scopesCsv || "read").split(",").map((s) => s.trim()).filter(Boolean) });
    } else if (v && typeof v === "object") {
      out.set(token, {
        leader: v.leader || "*",
        scopes: Array.isArray(v.scopes) ? v.scopes : [v.scope || "read"].flatMap((s) => String(s).split(",")),
      });
    }
  }
  return out;
}

export function tokensFromEnvOrFile(tokensFile) {
  if (tokensFile) return normalizeTokens(JSON.parse(fs.readFileSync(tokensFile, "utf8")));
  const env = process.env.QUEST_SERVICE_TOKENS;
  if (env) return normalizeTokens(JSON.parse(env));
  return new Map();
}

function sendJson(res, status, body, headers = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(payload),
    ...headers,
  });
  res.end(payload);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > 2 * 1024 * 1024) { reject(new ApiError(413, "body_too_large", "body exceeds 2 MiB")); req.destroy(); }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

export function createQuestService({ store, tokens } = {}) {
  const tokenMap = tokens instanceof Map ? tokens : normalizeTokens(tokens || {});

  function auth(req, { scope, leader } = {}) {
    const header = req.headers.authorization || "";
    const m = /^Bearer\s+(.+)$/i.exec(header);
    if (!m) throw new ApiError(401, "unauthorized", "missing bearer token");
    const rec = tokenMap.get(m[1].trim());
    if (!rec) throw new ApiError(401, "unauthorized", "invalid bearer token");
    const isAdmin = rec.scopes.includes("admin");
    if (scope === "admin" && !isAdmin) throw new ApiError(403, "forbidden", "admin scope required");
    if (leader && !isAdmin && rec.leader !== "*" && rec.leader !== leader) {
      throw new ApiError(403, "forbidden", `token is not scoped to leader ${leader}`);
    }
    if (scope === "read" && !isAdmin && !rec.scopes.includes("read") && !rec.scopes.includes("write")) {
      throw new ApiError(403, "forbidden", "read scope required");
    }
    if (scope === "write" && !isAdmin && !rec.scopes.includes("write")) {
      throw new ApiError(403, "forbidden", "write scope required");
    }
    return rec;
  }

  async function handle(req, res) {
    const url = new URL(req.url, "http://127.0.0.1");
    const path = url.pathname;
    const seg = path.split("/").filter(Boolean).map((s) => {
      try { return decodeURIComponent(s); } catch { return s; }
    });
    try {
      if (req.method === "GET" && path === "/healthz") {
        let storeOk = true;
        try { store._assert(); } catch { storeOk = false; }
        return sendJson(res, storeOk ? 200 : 503, { ok: storeOk, store_available: storeOk });
      }
      if (req.method === "GET" && (path === "/openapi.json" || path === "/v1/openapi.json")) {
        const doc = JSON.parse(fs.readFileSync(new URL("../openapi/quest-service.openapi.json", import.meta.url), "utf8"));
        return sendJson(res, 200, doc);
      }

      // /v1/imports...
      if (seg[0] === "v1" && seg[1] === "imports") {
        auth(req, { scope: "admin" });
        if (req.method === "POST" && seg.length === 2) {
          const raw = await readBody(req);
          const body = parseJson(raw);
          const imp = store.stageImport(raw, body);
          return sendJson(res, 201, imp, { Location: `/v1/imports/${imp.id}` });
        }
        if (seg.length === 3 && req.method === "GET") {
          const imp = store.getImport(seg[2]);
          if (!imp) throw new ApiError(404, "not_found", `import ${seg[2]} not found`);
          return sendJson(res, 200, imp);
        }
        if (seg.length === 3 && req.method === "PUT") {
          const raw = await readBody(req);
          const body = parseJson(raw);
          return sendJson(res, 200, store.replaceImport(seg[2], raw, body));
        }
        if (seg.length === 4 && req.method === "POST" && seg[3] === "activate") {
          await readBody(req).catch(() => Buffer.alloc(0));
          const out = store.activateImport(seg[2], { idemKey: req.headers["idempotency-key"] });
          return sendJson(res, out.status, out.body, out.replay ? { "Idempotent-Replay": "true" } : {});
        }
        if (seg.length === 4 && req.method === "POST" && seg[3] === "abort") {
          await readBody(req).catch(() => Buffer.alloc(0));
          return sendJson(res, 200, store.abortImport(seg[2]));
        }
        throw new ApiError(404, "not_found", "route not found");
      }

      // /v1/leaders/{leader}/...
      if (seg[0] === "v1" && seg[1] === "leaders" && seg[2]) {
        const leader = seg[2];
        const rest = seg.slice(3);
        if (rest.length === 1 && rest[0] === "board" && req.method === "GET") {
          auth(req, { scope: "read", leader });
          const { revision, snapshot } = store.board(leader);
          const etag = `"${revision}"`;
          if ((req.headers["if-none-match"] || "").trim() === etag) {
            res.writeHead(304, { ETag: etag }); return res.end();
          }
          return sendJson(res, 200, snapshot, { ETag: etag });
        }
        if (rest.length >= 1 && KINDS_PLURAL.includes(rest[0])) {
          const plural = rest[0];
          if (req.method === "GET" && rest.length === 1) {
            auth(req, { scope: "read", leader });
            const list = store.list(leader, plural, {
              goalId: url.searchParams.get("goal_id") || undefined,
              questId: url.searchParams.get("quest_id") || undefined,
              status: url.searchParams.get("status") || undefined,
            });
            return sendJson(res, 200, { leader, kind: plural, revision: store.revision(leader), items: list });
          }
          if (req.method === "GET" && rest.length >= 2) {
            auth(req, { scope: "read", leader });
            const id = rest.slice(1).join("/");
            const rec = store.get(leader, plural, id);
            if (!rec) throw new ApiError(404, "not_found", `${plural} ${id} not found`);
            return sendJson(res, 200, { ...rec, revision: store.revision(leader) });
          }
          if (req.method === "POST" && rest.length === 1) {
            auth(req, { scope: "write", leader });
            const body = parseJson(await readBody(req));
            const out = store.create(leader, plural, body, writeOpts(req));
            return sendJson(res, out.status, out.body, outHeaders(out));
          }
          if (req.method === "PATCH" && rest.length >= 2) {
            auth(req, { scope: "write", leader });
            const id = rest.slice(1).join("/");
            const body = parseJson(await readBody(req));
            const out = store.patch(leader, plural, id, body, writeOpts(req));
            return sendJson(res, out.status, out.body, outHeaders(out));
          }
        }
        if (rest.length === 2 && rest[0] === "transitions" && req.method === "POST") {
          auth(req, { scope: "write", leader });
          const name = rest[1];
          if (!["admit", "update", "record", "answer"].includes(name)) throw new ApiError(404, "not_found", `unknown transition ${name}`);
          const body = parseJson(await readBody(req));
          const out = store.transition(leader, name, body, writeOpts(req, { requireIfMatch: name === "update" }));
          return sendJson(res, out.status, out.body, outHeaders(out));
        }
        throw new ApiError(404, "not_found", "route not found");
      }

      // Convenience: GET /board?leader=... (scoped board is canonical)
      if (path === "/board" && req.method === "GET") {
        const leader = url.searchParams.get("leader");
        if (!leader) throw new ApiError(400, "leader_required", "leader query parameter is required");
        auth(req, { scope: "read", leader });
        const { revision, snapshot } = store.board(leader);
        return sendJson(res, 200, snapshot, { ETag: `"${revision}"` });
      }

      throw new ApiError(404, "not_found", "route not found");
    } catch (e) {
      if (e instanceof StoreUnavailable) return sendJson(res, 503, { error: "store_unavailable", message: e.message });
      if (e instanceof ApiError) return sendJson(res, e.status, { error: e.code, code: e.code, message: e.message });
      return sendJson(res, 500, { error: "internal", message: String(e && e.message || e) });
    }
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      if (!res.headersSent) sendJson(res, 500, { error: "internal", message: String(e && e.message || e) });
    });
  });
  return server;
}

function parseJson(raw) {
  if (!raw || raw.length === 0) return {};
  try { return JSON.parse(raw.toString("utf8")); }
  catch { throw new ApiError(400, "invalid_json", "request body must be valid JSON"); }
}
function writeOpts(req, extra = {}) {
  return {
    idemKey: req.headers["idempotency-key"],
    ifMatch: req.headers["if-match"],
    ...extra,
  };
}
function outHeaders(out) {
  const h = {};
  if (out.replay) h["Idempotent-Replay"] = "true";
  if (out.body && out.body.revision !== undefined) h.ETag = `"${out.body.revision}"`;
  return h;
}

export function startQuestService({ dbPath, tokens, host = "127.0.0.1", port = 1913, now, hooks } = {}) {
  const store = new QuestStore(dbPath, { now, hooks }).open();
  const server = createQuestService({ store, tokens });
  return new Promise((resolve) => {
    server.listen(port, host, () => resolve({ server, store, port: server.address().port, host }));
  });
}

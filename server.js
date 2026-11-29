import http from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { exec } from "node:child_process";
import { PROVIDERS, authHeaders, fetchModels, normalize, testModel, runTests, estimateCost, friendlyError } from "./core.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, "public");
const HOST = process.env.HOST || "127.0.0.1";
const PORT = Number(process.env.PORT || 3456);
const MAX_CONCURRENCY = 20;
const MAX_MODELS_TESTED = 1000;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".woff2": "font/woff2",
  ".json": "application/json",
  ".svg": "image/svg+xml",
};

function send(res, status, mime, data) {
  res.writeHead(status, { "Content-Type": mime, "Cache-Control": "no-store" });
  res.end(data);
}

async function serveStatic(req, res, pathname) {
  const rel = pathname === "/" ? "index.html" : pathname.slice(1);
  const file = path.resolve(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR + path.sep) && file !== path.join(PUBLIC_DIR, "index.html")) {
    return send(res, 403, "text/plain", "forbidden");
  }
  try {
    const data = await readFile(file);
    send(res, 200, MIME[path.extname(file)] || "application/octet-stream", data);
  } catch {
    send(res, 404, "text/plain", "not found");
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => {
      data += c;
      if (data.length > 1e6) reject(new Error("body too large"));
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

process.on("unhandledRejection", (e) => console.error("[server] unhandled rejection:", e?.stack ?? e));
process.on("uncaughtException", (e) => console.error("[server] uncaught exception:", e?.stack ?? e));

async function handleAudit(req, res, bodyJson) {
  const closed = new AbortController();
  res.on("close", () => closed.abort());

  const sse = (event, data) => {
    if (closed.signal.aborted) return false;
    try {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      return true;
    } catch {
      closed.abort();
      return false;
    }
  };

  try {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
    });
    res.write(": connected\n\n");
  } catch {
    return;
  }

  const { provider: pid, base, key = "", verify = true, concurrency = 5 } = bodyJson;
  const prov = PROVIDERS.find((p) => p.id === pid);
  const request = { provider: pid, base, key, verify, concurrency };

  const fail = (message) => {
    if (sse("error", { message })) res.end();
  };

  if (!prov) return fail(`Unknown provider "${pid}".`);
  if (prov.auth !== "none" && !key) return fail("An API key is required.");
  if (verify && concurrency === undefined) return fail("Concurrency is required when verifying.");
  if (concurrency !== undefined && (!Number.isFinite(concurrency) || concurrency < 1 || concurrency > MAX_CONCURRENCY)) {
    return fail(`Concurrency must be between 1 and ${MAX_CONCURRENCY}.`);
  }

  prov.base = (base || prov.base || "").replace(/\/+$/, "");
  if (!/^https?:\/\//.test(prov.base)) return fail("A valid http(s) base URL is required.");

  try {
    const body = await fetchModels(prov, key);
    if (closed.signal.aborted) return;
    const models = normalize(prov, body).sort((a, b) => a.id.localeCompare(b.id));
    if (!sse("models", {
      provider: prov.id,
      base: prov.base,
      auth: prov.auth,
      count: models.length,
      usable: models.filter((m) => m.usable).length,
      models,
    })) return;

    if (!verify) {
      sse("done", { summary: { total: models.length, working: models.length, failed: 0, avgLatency: null, estCost: null } });
      return res.end();
    }

    const limited = models.slice(0, MAX_MODELS_TESTED);
    const skipped = models.length - limited.length;
    let ok = 0, failCount = 0, msSum = 0;

    await runTests(prov, key, limited, (i, total, id, r) => {
      if (closed.signal.aborted) return;
      if (r.ok) { ok++; msSum += r.ms; } else failCount++;
      sse("progress", {
        done: i + 1,
        total,
        ok,
        failed: failCount,
        current: { model: id, ok: r.ok, ms: r.ms, status: r.status ?? null, err: r.err ?? null },
      });
    }, concurrency, closed.signal);

    if (closed.signal.aborted) return;
    const cost = estimateCost(limited, Array.from({ length: limited.length }, (_, i) => ({ ok: true, ms: 0 })));
    const summary = {
      total: models.length,
      tested: limited.length,
      skipped,
      working: ok,
      failed: failCount,
      avgLatency: ok ? Math.round(msSum / ok) : null,
      estCost: cost.total > 0 ? { total: cost.total, count: cost.count } : null,
      request,
    };
    sse("done", { summary });
    res.end();
  } catch (e) {
    fail(friendlyError(e, prov.base + "/models").error);
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);

  if (req.method === "GET" && url.pathname === "/api/providers") {
    return send(res, 200, MIME[".json"], JSON.stringify({ providers: PROVIDERS, maxConcurrency: MAX_CONCURRENCY }));
  }

  if (req.method === "POST" && url.pathname === "/api/audit") {
    try {
      const body = JSON.parse(await readBody(req) || "{}");
      return await handleAudit(req, res, body);
    } catch (e) {
      return send(res, 400, MIME[".json"], JSON.stringify({ error: "Invalid JSON body." }));
    }
  }

  if (req.method === "GET") {
    return serveStatic(req, res, url.pathname);
  }

  send(res, 405, "text/plain", "method not allowed");
});

server.on("error", (e) => {
  if (e.code === "EADDRINUSE") {
    console.error(`Port ${PORT} is already in use. Pick another with PORT=3457 node server.js`);
  } else {
    console.error(e.message);
  }
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log(`modeldoctor UI running → http://${HOST}:${PORT}`);
  console.log("Your API keys are only sent to the provider you audit. Press Ctrl+C to stop.");
  exec(`xdg-open http://${HOST}:${PORT}`, () => {});
});
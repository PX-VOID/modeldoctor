import { performance } from "node:perf_hooks";

export const PROVIDERS = [
  { id: "openai",     name: "OpenAI",                     base: "https://api.openai.com/v1",                          auth: "bearer" },
  { id: "anthropic",  name: "Anthropic",                  base: "https://api.anthropic.com/v1",                       auth: "anthropic" },
  { id: "gemini",     name: "Google Gemini",              base: "https://generativelanguage.googleapis.com/v1beta",   auth: "query" },
  { id: "openrouter", name: "OpenRouter",                 base: "https://openrouter.ai/api/v1",                       auth: "bearer" },
  { id: "groq",       name: "Groq",                       base: "https://api.groq.com/openai/v1",                     auth: "bearer" },
  { id: "mistral",    name: "Mistral AI",                 base: "https://api.mistral.ai/v1",                          auth: "bearer" },
  { id: "deepseek",   name: "DeepSeek",                   base: "https://api.deepseek.com/v1",                        auth: "bearer" },
  { id: "xai",        name: "xAI",                        base: "https://api.x.ai/v1",                                auth: "bearer" },
  { id: "together",   name: "Together AI",                base: "https://api.together.xyz/v1",                        auth: "bearer" },
  { id: "perplexity", name: "Perplexity",                 base: "https://api.perplexity.ai",                          auth: "bearer" },
  { id: "fireworks",  name: "Fireworks AI",               base: "https://api.fireworks.ai/inference/v1",              auth: "bearer" },
  { id: "nim",        name: "NVIDIA NIM",                 base: "https://integrate.api.nvidia.com/v1",                auth: "bearer" },
  { id: "ollama",     name: "Ollama (local, no key)",     base: "http://localhost:11434",                              auth: "none" },
  { id: "custom",     name: "Custom / OpenAI-compatible", base: "",                                                    auth: "bearer" },
];

const REQUEST_TIMEOUT_MS = 60_000;

export function authHeaders(prov, key) {
  if (prov.auth === "bearer") return { Authorization: `Bearer ${key}` };
  if (prov.auth === "anthropic") return { "x-api-key": key, "anthropic-version": "2023-06-01" };
  return {};
}

export async function fetchModels(prov, key) {
  let url = `${prov.base}/models`;
  const headers = { Accept: "application/json", ...authHeaders(prov, key) };
  if (prov.auth === "query") url += `?key=${encodeURIComponent(key)}`;
  const res = await fetchWithTimeout(url, { headers }, REQUEST_TIMEOUT_MS);
  if (!res.ok) {
    const body = (await res.text().catch(() => "")).slice(0, 300);
    const msg =
      res.status === 401 || res.status === 403 ? "invalid API key (or no permission to list models)" :
      res.status === 429 ? "rate limited" :
      res.status === 404 ? "models endpoint not found (is this provider OpenAI-compatible?)" :
      `HTTP ${res.status}`;
    throw new AuditError(`Request failed: ${msg}${body ? `\n${body}` : ""}`);
  }
  return res.json();
}

export function normalize(prov, body) {
  const out = [];
  if (prov.id === "gemini") {
    for (const m of body.models ?? []) {
      out.push({
        id: m.name.replace(/^models\//, ""),
        name: m.displayName ?? null,
        created: null,
        context: m.inputTokenLimit ?? null,
        output: m.outputTokenLimit ?? null,
        usable: !m.supportedGenerationMethods || m.supportedGenerationMethods.includes("generateContent"),
        pricing: null,
      });
    }
  } else if (prov.id === "ollama") {
    for (const m of body.models ?? []) {
      out.push({
        id: m.name,
        name: m.model ?? m.name,
        created: m.modified_at ? new Date(m.modified_at) : null,
        context: null,
        output: null,
        usable: true,
        pricing: null,
      });
    }
  } else if (Array.isArray(body.data)) {
    for (const m of body.data) {
      const pricing =
        m.pricing != null
          ? { prompt: Number(m.pricing.prompt ?? 0) || 0, completion: Number(m.pricing.completion ?? 0) || 0 }
          : null;
      out.push({
        id: m.id,
        name: m.name ?? m.id,
        created: m.created ? new Date(m.created * 1000) : m.created_at ? new Date(m.created_at) : null,
        context: m.context_length ?? m.context_window ?? null,
        output: m.max_output_tokens ?? null,
        usable: true,
        pricing,
      });
    }
  } else {
    throw new AuditError("Unexpected response shape from the models endpoint.");
  }
  return out;
}

export async function testModel(prov, key, modelId, signal) {
  let url, body;
  const headers = { "Content-Type": "application/json", ...authHeaders(prov, key) };

  if (prov.id === "gemini") {
    url = `${prov.base}/models/${encodeURIComponent(modelId)}:generateContent?key=${encodeURIComponent(key)}`;
    body = { contents: [{ parts: [{ text: "ping" }] }], generationConfig: { maxOutputTokens: 1 } };
  } else if (prov.id === "anthropic") {
    url = `${prov.base}/messages`;
    body = { model: modelId, max_tokens: 1, messages: [{ role: "user", content: "ping" }] };
  } else if (prov.id === "ollama") {
    url = `${prov.base}/api/chat`;
    body = { model: modelId, messages: [{ role: "user", content: "ping" }], stream: false, options: { num_predict: 1 } };
  } else {
    url = `${prov.base}/chat/completions`;
    body = { model: modelId, messages: [{ role: "user", content: "ping" }], max_tokens: 1 };
  }

  const t0 = performance.now();
  let res;
  try {
    res = await fetchWithTimeout(url, { method: "POST", headers, body: JSON.stringify(body) }, REQUEST_TIMEOUT_MS, signal);
  } catch (e) {
    return { ok: false, ms: Math.round(performance.now() - t0), status: 0, err: e.message };
  }
  const ms = Math.round(performance.now() - t0);
  if (!res.ok) {
    const txt = (await res.text().catch(() => "")).slice(0, 200);
    return { ok: false, ms, status: res.status, err: txt };
  }
  return { ok: true, ms };
}

export async function runTests(prov, key, models, onProgress, concurrency = 5, signal) {
  const results = new Array(models.length).fill(null);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, models.length) }, async () => {
    while (cursor < models.length && !signal?.aborted) {
      const i = cursor++;
      const r = await testModel(prov, key, models[i].id, signal);
      results[i] = r;
      onProgress?.(i, models.length, models[i].id, r);
    }
  });
  await Promise.all(workers);
  return results;
}

export function estimateCost(models, results) {
  let prompt = 0, completion = 0, count = 0;
  models.forEach((m, i) => {
    if (!m.pricing || !results?.[i]?.ok) return;
    prompt += m.pricing.prompt ?? 0;
    completion += m.pricing.completion ?? 0;
    count++;
  });
  return { prompt, completion, count, total: prompt + completion };
}

export function friendlyError(e, url) {
  const msg = e instanceof AuditError ? e.message : `Network error while contacting ${url ?? "provider"}: ${e.message}`;
  return { error: msg };
}

export class AuditError extends Error {}

async function fetchWithTimeout(url, init, timeoutMs, externalSignal) {
  const ac = new AbortController();
  const onExternalAbort = () => ac.abort();
  externalSignal?.addEventListener("abort", onExternalAbort, { once: true });
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: ac.signal });
  } catch (e) {
    if (ac.signal.aborted && !externalSignal?.aborted) throw new Error("timed out after " + Math.round(timeoutMs / 1000) + "s");
    throw e;
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener("abort", onExternalAbort);
  }
}

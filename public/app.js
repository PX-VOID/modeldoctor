"use strict";

const $ = (id) => document.getElementById(id);

const el = {
  setup: $("setup"),
  provider: $("provider"),
  baseField: $("baseField"),
  base: $("base"),
  endpoint: $("endpoint"),
  key: $("key"),
  toggleKey: $("toggleKey"),
  verify: $("verify"),
  concurrency: $("concurrency"),
  concOut: $("concOut"),
  remember: $("remember"),
  run: $("run"),
  strip: $("strip"),
  stripLine: $("stripLine"),
  stripFill: $("stripFill"),
  summary: $("summary"),
  filter: $("filter"),
  onlyWorking: $("onlyWorking"),
  exportBtn: $("export"),
  tbody: $("tbody"),
  empty: $("empty"),
};

const state = {
  providers: [],
  meta: null,       // { provider, base, auth, count, usable }
  models: [],       // normalized models, sorted
  results: {},      // modelId -> { ok, ms, status, err }
  summary: null,
  running: false,
  abort: null,
  sortKey: null,
  sortDir: 1,
  startMs: 0,
};

const KEY = "modeldoctor.session";
const AUTH_LABEL = { bearer: "bearer key", anthropic: "x-api-key", query: "key param", none: "no auth" };

const fmtInt = new Intl.NumberFormat("en-US");
const fmtNum = (n) => {
  if (n == null) return "–";
  if (n >= 1e6) return (n / 1e6).toFixed(2) + "M";
  if (n >= 1e3) return (n / 1e3).toFixed(1) + "k";
  return fmtInt.format(n);
};
const fmtUsd = (n) => (n >= 0.01 ? "$" + n.toFixed(4) : "$" + n.toExponential(3));
const fmtMs = (ms) => (ms == null ? "–" : fmtInt.format(ms) + " ms");
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

/* ---------- setup ---------- */

async function init() {
  try {
    const res = await fetch("/api/providers");
    const data = await res.json();
    state.providers = data.providers;
    fillProviders();
  } catch {
    $("empty").textContent = "Server not reachable — restart with: node server.js";
  }

  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(KEY) || "null"); } catch {}
  if (saved) {
    el.provider.value = saved.provider || "openai";
    if (saved.base) el.base.value = saved.base;
    el.key.value = saved.key || "";
    el.remember.checked = true;
  }

  onProviderChange();
  render();
}

function fillProviders() {
  el.provider.innerHTML = state.providers
    .map((p) => `<option value="${p.id}">${esc(p.name)}</option>`)
    .join("");
}

function currentProvider() {
  return state.providers.find((p) => p.id === el.provider.value) || { id: "custom", base: "", auth: "bearer" };
}

function onProviderChange() {
  const p = currentProvider();
  el.baseField.hidden = p.id !== "custom";
  el.endpoint.textContent = p.id === "custom" ? (el.base.value || "https://host/v1") + "/models" : p.base + "/models";
  el.key.disabled = p.auth === "none";
  el.key.placeholder = p.auth === "none" ? "no key needed" : "sk-…";
}

/* ---------- strip / summary ---------- */

function setStrip(html, cls) {
  el.strip.hidden = false;
  el.strip.className = "strip" + (cls ? " " + cls : "");
  el.stripLine.innerHTML = html;
}

function stripCursor() {
  return state.running ? '<span class="cursor" aria-hidden="true"></span>' : "";
}

function updateStrip(extraSegs, done = false) {
  const t = new Date().toLocaleTimeString("en-GB", { hour12: false });
  const m = state.meta;
  const segs = [
    `<span class="seg">AUDIT</span>${t}`,
    AUTH_LABEL[m.auth] ?? m.auth,
    `${esc(m.base)}/models`,
    `<span class="hi">${fmtInt.format(m.count)}</span> models`,
    ...(extraSegs || []),
  ];
  const elapsed = state.running ? ` ${((performance.now() - state.startMs) / 1000).toFixed(1)}s` : "";
  setStrip(segs.join('<span class="seg"> · </span>') + elapsed + stripCursor(), done ? "done" : "");
}

function renderSummary() {
  const s = state.summary;
  if (!s) { el.summary.hidden = true; el.summary.innerHTML = ""; return; }
  const chips = [
    ["FOUND", fmtInt.format(s.total), "hi"],
    ["WORKING", fmtInt.format(s.working), "good"],
    ["FAILED", fmtInt.format(s.failed), s.failed ? "bad" : ""],
    ["AVG LATENCY", s.avgLatency != null ? fmtInt.format(s.avgLatency) + " ms" : "–", ""],
  ];
  if (s.estCost) chips.push(["EST COST", fmtUsd(s.estCost.total), "hi"]);
  el.summary.hidden = false;
  el.summary.innerHTML = chips
    .map(([k, v, cls]) => `<span class="chip ${cls}">${k}<b>${v}</b></span>`)
    .join("");
}

/* ---------- table ---------- */

function visibleModels() {
  const q = el.filter.value.trim().toLowerCase();
  const only = el.onlyWorking.checked;
  let rows = state.models.map((m, i) => ({ m, i }));
  if (q) rows = rows.filter(({ m }) => (m.id + " " + (m.name || "")).toLowerCase().includes(q));
  if (only) rows = rows.filter(({ m }) => state.results[m.id]?.ok);
  if (state.sortKey) {
    const { sortKey, sortDir } = state;
    rows.sort((a, b) => {
      let x = a.m[sortKey], y = b.m[sortKey];
      if (sortKey === "ms") { x = state.results[a.m.id]?.ok ? state.results[a.m.id].ms : Infinity; y = state.results[b.m.id]?.ok ? state.results[b.m.id].ms : Infinity; }
      if (x == null) x = -Infinity;
      if (y == null) y = -Infinity;
      return (x < y ? -1 : x > y ? 1 : 0) * sortDir;
    });
  }
  return rows;
}

function rowHtml({ m, i }) {
  const r = state.results[m.id];
  const verified = r !== undefined;
  const status = verified
    ? r.ok ? '<span class="ok">✓</span>' : '<span class="fail">✗</span>'
    : state.running ? '<span class="wait">…</span>' : '<span class="wait">–</span>';
  const latency = !verified
    ? ""
    : r.ok
      ? `<span class="ms">${fmtInt.format(r.ms)} ms</span>`
      : `<span class="err" title="${esc(r.err || "")}">${r.status ? "HTTP " + r.status : "timeout"}</span>`;
  const price = m.pricing
    ? `$${(m.pricing.prompt * 1e6).toFixed(2)} / $${(m.pricing.completion * 1e6).toFixed(2)}`
    : "–";
  return `<tr data-model="${esc(m.id)}">
    <td class="status">${status}</td>
    <td class="model${verified ? "" : " pending"}" title="${esc(m.id)}">${esc(m.id)}</td>
    <td class="name">${esc(m.name && m.name !== m.id ? m.name : "")}</td>
    <td class="num context">${fmtNum(m.context)}</td>
    <td class="num output">${fmtNum(m.output)}</td>
    <td class="num price">${price}</td>
    <td class="num latency">${latency}</td>
  </tr>`;
}

function render() {
  const rows = visibleModels();
  el.tbody.innerHTML = rows.map(rowHtml).join("");
  el.empty.hidden = state.models.length > 0;
  el.empty.textContent = state.models.length
    ? "No models match the filter."
    : "No audit yet — pick a provider, enter a key, start.";
  const anyResult = state.models.some((m) => state.results[m.id] !== undefined);
  el.exportBtn.disabled = !state.meta || !anyResult;
}

function updateRow(id) {
  const tr = el.tbody.querySelector(`tr[data-model="${CSS.escape(id)}"]`);
  if (tr) tr.outerHTML = rowHtml({ m: state.models.find((m) => m.id === id), i: 0 });
}

/* ---------- audit ---------- */

async function runAudit() {
  const p = currentProvider();
  const key = el.key.value.trim();
  const base = p.id === "custom" ? el.base.value.trim() : undefined;

  if (p.auth !== "none" && !key) {
    el.key.focus();
    el.key.style.borderColor = "var(--fail)";
    setTimeout(() => (el.key.style.borderColor = ""), 1200);
    return;
  }

  if (p.id === "custom" && !/^https?:\/\//.test(base || "")) {
    el.base.focus();
    el.base.style.borderColor = "var(--fail)";
    setTimeout(() => (el.base.style.borderColor = ""), 1200);
    return;
  }

  state.models = [];
  state.results = {};
  state.summary = null;
  state.meta = null;
  state.running = true;
  state.startMs = performance.now();
  state.abort = new AbortController();
  renderSummary();

  el.run.disabled = true;
  el.run.textContent = "Stop";
  el.run.classList.add("running");
  setStrip(`<span class="seg">CONNECTING</span>${esc(p.base || base)}<span class="cursor"></span>`);
  el.stripFill.style.width = "0%";

  if (el.remember.checked) {
    localStorage.setItem(KEY, JSON.stringify({ provider: p.id, base, key }));
  } else {
    localStorage.removeItem(KEY);
  }

  const payload = {
    provider: p.id,
    base,
    key,
    verify: el.verify.checked,
    concurrency: Number(el.concurrency.value),
  };

let streamOk = false;
  try {
    const res = await fetch("/api/audit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: state.abort.signal,
    });
    if (!res.ok || !res.body) throw new Error("HTTP " + res.status);

    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf("\n\n")) !== -1) {
        const chunk = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        handleChunk(chunk);
      }
    }
    streamOk = true;
  } catch (e) {
    if (e.name === "AbortError") {
      setStrip('<span class="bad">ABORTED</span> by you.', "bad");
    } else {
      let alive = false;
      try { alive = (await fetch("/api/providers")).ok; } catch {}
      if (alive) {
        setStrip(`<span class="bad">LOST CONNECTION</span> mid-audit. ${esc(e.message)} — try again.`, "bad");
      } else {
        setStrip('<span class="bad">SERVER DOWN</span> the local server is not running. Start it in the modeldoctor folder with <span class="hi">node server.js</span>, then refresh this page.', "bad");
      }
    }
  } finally {
    state.running = false;
    el.run.disabled = false;
    el.run.textContent = "Start audit";
    el.run.classList.remove("running");
  }

  if (streamOk && state.summary?.done) {
    updateStrip([`<span class="good">DONE</span> <span class="hi">${fmtInt.format(state.summary.working)}</span> working`], "done");
  }
  renderSummary();
  render();
}

function handleChunk(chunk) {
  let event = "message", data = "";
  for (const line of chunk.split("\n")) {
    if (line.startsWith("event:")) event = line.slice(6).trim();
    else if (line.startsWith("data:")) data += line.slice(5).trim();
  }
  if (!data) return;
  let msg;
  try { msg = JSON.parse(data); } catch { return; }

  switch (event) {
    case "models": {
      state.meta = { provider: msg.provider, base: msg.base, auth: msg.auth, count: msg.count };
      state.models = msg.models;
      if (!msg.count) {
        setStrip(`<span class="bad">EMPTY</span> this key returned no models.`, "bad");
      } else {
        updateStrip([`<span class="hi">${fmtInt.format(msg.count)}</span> models`]);
      }
      render();
      break;
    }
    case "progress": {
      state.results[msg.current.model] = msg.current;
      updateRow(msg.current.model);
      updateStrip([
        `verifying <span class="hi">${fmtInt.format(msg.done)}/${fmtInt.format(msg.total)}</span>`,
        `<span class="good">${fmtInt.format(msg.ok)} ok</span>`,
        msg.failed ? `<span class="bad">${fmtInt.format(msg.failed)} fail</span>` : "",
      ].filter(Boolean));
      el.stripFill.style.width = ((msg.done / msg.total) * 100).toFixed(1) + "%";
      break;
    }
    case "done": {
      state.summary = { ...msg.summary, done: true };
      el.stripFill.style.width = "100%";
      renderSummary();
      break;
    }
    case "error": {
      setStrip(`<span class="bad">REJECTED</span> ${esc(msg.message)}`, "bad");
      break;
    }
  }
}

/* ---------- export ---------- */

function exportJson() {
  if (!state.meta) return;
  const data = {
    tool: "modeldoctor",
    provider: state.meta.provider,
    base: state.meta.base,
    fetchedAt: new Date().toISOString(),
    models: state.models,
    results: state.models.map((m) => ({ model: m.id, ...state.results[m.id] })).filter((r) => r.ok !== undefined || r.ms !== undefined),
    summary: state.summary,
  };
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `modeldoctor-${state.meta.provider}-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
}

/* ---------- events ---------- */

el.provider.addEventListener("change", onProviderChange);
el.base.addEventListener("input", onProviderChange);

el.toggleKey.addEventListener("click", () => {
  const shown = el.key.type === "text";
  el.key.type = shown ? "password" : "text";
  el.toggleKey.textContent = shown ? "show" : "hide";
  el.toggleKey.setAttribute("aria-pressed", String(!shown));
});

el.concurrency.addEventListener("input", () => {
  el.concOut.textContent = el.concurrency.value;
});

el.setup.addEventListener("submit", (e) => {
  e.preventDefault();
  if (state.running) {
    state.abort?.abort();
  } else {
    runAudit();
  }
});

el.filter.addEventListener("input", render);
el.onlyWorking.addEventListener("change", render);
el.exportBtn.addEventListener("click", exportJson);

document.querySelectorAll("th.sortable").forEach((th) => {
  th.addEventListener("click", () => {
    const key = th.dataset.sort;
    if (state.sortKey === key) state.sortDir *= -1;
    else { state.sortKey = key; state.sortDir = 1; }
    document.querySelectorAll("th.sortable").forEach((h) => h.classList.remove("sorted-asc", "sorted-desc"));
    th.classList.add(state.sortDir === 1 ? "sorted-asc" : "sorted-desc");
    render();
  });
});

init();
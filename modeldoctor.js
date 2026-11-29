#!/usr/bin/env node
import { readFile, writeFile, mkdir, chmod } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { PROVIDERS, fetchModels, normalize, runTests, estimateCost } from "./core.js";

const VERSION = "1.1.0";

const configDir = path.join(process.env.XDG_CONFIG_HOME || path.join(homedir(), ".config"), "modeldoctor");
const configFile = path.join(configDir, "config.json");

const isTTY = !!process.stdout.isTTY;
const C = {
  green: (s) => (isTTY ? `\x1b[32m${s}\x1b[0m` : s),
  red: (s) => (isTTY ? `\x1b[31m${s}\x1b[0m` : s),
  yellow: (s) => (isTTY ? `\x1b[33m${s}\x1b[0m` : s),
  dim: (s) => (isTTY ? `\x1b[2m${s}\x1b[0m` : s),
  bold: (s) => (isTTY ? `\x1b[1m${s}\x1b[0m` : s),
  cyan: (s) => (isTTY ? `\x1b[36m${s}\x1b[0m` : s),
};

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(`--${name}`);
  if (i === -1) return undefined;
  return i + 1 < args.length && !args[i + 1].startsWith("--") ? args[i + 1] : true;
};
const has = (name) => args.includes(`--${name}`);

const opts = {
  help: has("help"),
  json: has("json"),
  test: has("test") ? true : has("no-test") ? false : undefined,
  provider: flag("provider"),
  key: flag("key"),
  base: flag("base"),
  forget: has("forget"),
  concurrency: Number(flag("concurrency") === true ? 5 : flag("concurrency")) || 5,
};

const HELP = `${C.bold("modeldoctor")} v${VERSION} - probe any AI provider API key

${C.bold("Usage:")}
  node modeldoctor.js [options]        # CLI audit
  node server.js                       # web UI (http://127.0.0.1:3456)

${C.bold("Options:")}
  --provider <id>     Skip provider menu (${PROVIDERS.map((p) => p.id).join(", ")})
  --base <url>        Override the base URL (any provider, e.g. a gateway or proxy)
  --key <key>         API key (otherwise prompted, hidden input)
  --test              Verify every model with a 1-token live call
  --no-test           Never verify
  --concurrency <n>   Parallel test calls (default 5)
  --json              Machine-readable output (raw model stats + test results)
  --forget            Forget the saved key in ${configFile}
  --help              Show this help

Your API key is only sent to the provider you choose. Keys are never shared
with any third party. The key is stored locally (chmod 600) only if you agree.`;

function parseArgs() {
  const i = args.indexOf("--help");
  if (i >= 0) {
    console.log(HELP);
    process.exit(0);
  }
}

async function loadConfig() {
  try {
    return JSON.parse(await readFile(configFile, "utf8"));
  } catch {
    return {};
  }
}

async function saveConfig(cfg) {
  await mkdir(configDir, { recursive: true });
  await writeFile(configFile, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  await chmod(configFile, 0o600);
}

function hiddenQuestion(query) {
  return new Promise((resolve) => {
    process.stdout.write(query);
    if (!isTTY) {
      let buf = "";
      const onData = (c) => {
        buf += c;
        if (c.includes("\n")) {
          process.stdin.off("data", onData);
          resolve(buf.trim());
        }
      };
      process.stdin.on("data", onData);
      return;
    }
    process.stdin.setRawMode(true);
    process.stdin.resume();
    let buf = "";
    const onData = (c) => {
      const ch = String(c);
      if (ch === "\n" || ch === "\r" || ch === "\u0004") {
        process.stdin.setRawMode(false);
        process.stdin.pause();
        process.stdin.off("data", onData);
        process.stdout.write("\n");
        resolve(buf);
      } else if (ch === "\u0003") {
        process.exit(130);
      } else if (ch === "\u007f" || ch === "\b") {
        buf = buf.slice(0, -1);
      } else if (ch >= " ") {
        buf += ch;
      }
    };
    process.stdin.on("data", onData);
  });
}

async function chooseProvider() {
  if (opts.provider) {
    const p = PROVIDERS.find((x) => x.id === opts.provider);
    if (!p) {
      console.error(C.red(`Unknown provider "${opts.provider}". Valid: ${PROVIDERS.map((x) => x.id).join(", ")}`));
      process.exit(1);
    }
    return { ...p };
  }
  console.log(C.bold("Choose a provider:"));
  PROVIDERS.forEach((p, i) => console.log(`  ${C.cyan(String(i + 1).padStart(2))}. ${p.name} ${C.dim(`(${p.id})`)}`));
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const raw = await rl.question(C.bold("  Provider: "));
  rl.close();
  const n = parseInt(raw, 10);
  const sel = !Number.isNaN(n) && n >= 1 && n <= PROVIDERS.length ? PROVIDERS[n - 1] : PROVIDERS.find((x) => x.id === raw.trim());
  if (!sel) {
    console.error(C.red("Invalid choice."));
    process.exit(1);
  }
  return { ...sel };
}

async function getBaseUrl(prov) {
  if (prov.id === "custom" && !opts.base) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    opts.base = await rl.question(C.bold("Base URL (OpenAI-compatible, e.g. https://host/v1): "));
    rl.close();
  }
  const base = opts.base ?? prov.base;
  if (!base || !/^https?:\/\//.test(base)) {
    console.error(C.red("A valid http(s) base URL is required."));
    process.exit(1);
  }
  return base.replace(/\/+$/, "");
}

async function getKey(prov, cfg) {
  if (prov.auth === "none") return "";
  if (opts.key) return opts.key;
  if (cfg.key && !opts.forget) return cfg.key;
  const key = (await hiddenQuestion(C.bold("API key: "))).trim();
  if (!key) {
    console.error(C.red("API key is required."));
    process.exit(1);
  }
  if (isTTY) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const save = (await rl.question(C.bold("Save key locally for next time? (y/N): "))).trim().toLowerCase();
    rl.close();
    if (save === "y" || save === "yes") {
      await saveConfig({ provider: prov.id, key });
      console.log(C.dim(`Saved to ${configFile} (mode 0600). Use --forget to remove.`));
    }
  }
  return key;
}

const fmtNum = (n) => {
  if (n >= 1e6) return (n / 1e6).toFixed(2) + "M";
  if (n >= 1e3) return (n / 1e3).toFixed(1) + "k";
  return String(n);
};

function renderTable(prov, models, results) {
  const tested = !!results;
  const rows = models.map((m, i) => {
    const r = results?.[i];
    const status = tested
      ? r.ok ? C.green(" OK ") : C.red("FAIL")
      : C.dim("  - ");
    const latency = tested ? (r.ok ? `${r.ms}ms` : C.red(r.status ? `HTTP ${r.status}` : "err")) : "";
    const price = m.pricing
      ? `$${((m.pricing.prompt ?? 0) * 1e6).toFixed(2)} / $${((m.pricing.completion ?? 0) * 1e6).toFixed(2)}`
      : "";
    const ctx = m.context ? fmtNum(m.context) : "-";
    return { status, id: m.id, ctx, price, latency };
  });

  const w = (get) => Math.max(...rows.map(get), 0);
  const wid = w((r) => r.id.length);
  const wctx = Math.max(w((r) => r.ctx.length), C.bold("CONTEXT").length);
  const wpr = Math.max(w((r) => r.price.length), C.bold("PRICE $/1M").length);
  const wlat = Math.max(w((r) => r.latency.length), C.bold("LATENCY").length);

  let line = `${C.bold("STATUS".padEnd(6))}  ${C.bold("MODEL".padEnd(wid))}  ${C.bold("CONTEXT".padEnd(wctx))}  ${C.bold("PRICE $/1M".padEnd(wpr))}`;
  if (tested) line += `  ${C.bold("LATENCY".padEnd(wlat))}`;
  console.log(line);
  console.log(C.dim("─".repeat(6 + 2 + wid + 2 + wctx + 2 + wpr + (tested ? 2 + wlat : 0) + 2)));
  for (const r of rows) {
    let l = `${r.status}  ${r.id.padEnd(wid)}  ${r.ctx.padStart(wctx)}  ${r.price.padStart(wpr)}`;
    if (tested) l += `  ${String(r.latency).padStart(wlat)}`;
    console.log(l);
  }
}

async function main() {
  parseArgs();

  if (opts.forget) {
    await saveConfig({});
    console.log(C.yellow("Saved key forgotten."));
    process.exit(0);
  }

  const out = (s = "") => (opts.json ? console.error(s) : console.log(s));
  out(C.bold(`modeldoctor v${VERSION} — model audit for your API key`));
  if (!opts.json) out();

  const prov = await chooseProvider();
  prov.base = await getBaseUrl(prov);
  const cfg = await loadConfig();
  const key = await getKey(prov, cfg);

  out(C.dim(`Fetching models from ${prov.base}/models ...`));
  let body;
  try {
    body = await fetchModels(prov, key);
  } catch (e) {
    console.error(C.red(e.message));
    process.exit(1);
  }
  const models = normalize(prov, body).sort((a, b) => a.id.localeCompare(b.id));

  if (!models.length) {
    out(C.yellow("No models returned by this API key."));
    process.exit(0);
  }

  const usableCount = models.filter((m) => m.usable).length;
  out(C.dim(`${models.length} model(s) accessible${prov.id === "gemini" ? `, ${usableCount} usable (support generateContent)` : ""}.`));
  if (!opts.json) out();

  if (opts.json) {
    const jsonOut = { provider: prov.id, base: prov.base, models };
    if (opts.test) {
      const results = await runTests(prov, key, models, null, opts.concurrency);
      jsonOut.results = models.map((m, i) => ({ model: m.id, ...results[i] }));
    }
    console.log(JSON.stringify(jsonOut, null, 2));
    process.exit(0);
  }

  renderTable(prov, models, null);

  let runTest = opts.test;
  if (runTest === undefined && isTTY) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const a = (await rl.question(C.bold(`\nVerify all ${models.length} model(s) with a live 1-token call? (y/N): `))).trim().toLowerCase();
    rl.close();
    runTest = a === "y" || a === "yes";
  }

  if (runTest) {
    out(`\n${C.bold("Testing models")} (concurrency ${opts.concurrency})...`);
    let done = 0;
    const results = await runTests(prov, key, models, (_i, total, id) => {
      done++;
      process.stdout.write(`\r  ${C.dim(`${String(done).padStart(String(total).length)}/${total}`)} ${id.padEnd(48)}`);
      if (!isTTY && done < total) process.stdout.write("\n");
    }, opts.concurrency);
    process.stdout.write("\n\n");
    renderTable(prov, models, results);

    const ok = results.filter((r) => r.ok).length;
    const fail = results.length - ok;
    const avg = results.filter((r) => r.ok).reduce((s, r) => s + r.ms, 0) / Math.max(ok, 1);
    console.log(`\n${C.bold("Summary:")} ${ok}/${models.length} models working, ${fail} failing, avg latency ${avg.toFixed(0)}ms`);
    const cost = estimateCost(models, results);
    if (cost.count > 0) console.log(C.dim(`Estimated cost of this test run: $${cost.total.toExponential(6)} (${cost.count} paid models)`));
    if (fail > 0) console.log(C.yellow("Failing models may be deprecated, restricted to your plan, or simply not chat models."));
  } else {
    out(C.dim(`\nSkipped verification. Re-run with --test to check each model with a live call.`));
  }
}

main().catch((e) => {
  console.error(C.red(`Unexpected error: ${e.stack ?? e}`));
  process.exit(1);
});
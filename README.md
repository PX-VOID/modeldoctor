# modeldoctor

Probe any AI provider API key: list all accessible models with stats and verify each one with a live test call.

[![GitHub license](https://img.shields.io/github/license/PX-VOID/modeldoctor.svg)](https://github.com/PX-VOID/modeldoctor/blob/master/LICENSE)
[![GitHub stars](https://img.shields.io/github/stars/PX-VOID/modeldoctor.svg)](https://github.com/PX-VOID/modeldoctor/stars)
[![GitHub forks](https://img.shields.io/github/forks/PX-VOID/modeldoctor.svg)](https://github.com/PX-VOID/modeldoctor/network/members)

## 🤖 What it does

modeldoctor is a CLI tool and web UI for auditing AI provider API keys. It:

- **Lists all accessible models** for a given AI provider (OpenAI, Anthropic, Google Gemini, OpenRouter, Groq, Mistral, DeepSeek, xAI, Together AI, Perplexity, Fireworks AI, NVIDIA NIM, Ollama, and Custom/OpenAI-compatible endpoints)
- **Displays model statistics** including context window size, pricing, and usability status
- **Verifies each model** with a live 1-token test call to confirm it's actually working
- **Shows latency measurements** for each tested model
- **Estimates test costs** based on model pricing
- Provides both **CLI** and **web UI** interfaces

## 📦 Installation

```bash
# Clone the repo
git clone https://github.com/PX-VOID/modeldoctor.git
cd modeldoctor

# Install dependencies
npm install
```

## 🚀 Usage

### CLI

```bash
# List models (prompts for API key if not saved)
node modeldoctor.js --provider openai --key sk-YOURKEY

# With live model testing
node modeldoctor.js --provider openai --key sk-YOURKEY --test

# JSON output for programmatic use
node modeldoctor.js --json --provider openai --key sk-YOURKEY

# Save key locally for future runs
# (Answer 'y' when prompted, or use --forget to remove)
```

### Web UI

```bash
node server.js

# Then open http://127.0.0.1:3456
# The UI will automatically open in your default browser
```

## 🛠️ Options

| Option | Description |
|--------|-------------|
| `--provider <id>` | Skip provider menu (use: openai, anthropic, gemini, openrouter, groq, mistral, deepseek, xai, together, perplexity, fireworks, nim, ollama, custom) |
| `--base <url>` | Override the base URL (for gateways or proxies) |
| `--key <key>` | API key (otherwise prompted, hidden input) |
| `--test` | Verify every model with a 1-token live call |
| `--no-test` | Never verify models |
| `--concurrency <n>` | Parallel test calls (default: 5, max: 20) |
| `--json` | Machine-readable output (raw model stats + test results) |
| `--forget` | Forget the saved API key |
| `--help` | Show this help |

## 📊 Supported Providers

modeldoctor supports **13+ AI providers**:

- OpenAI (GPT-4, GPT-3.5, etc.)
- Anthropic (Claude models)
- Google Gemini
- OpenRouter (aggregates multiple providers)
- Groq (fast inference)
- Mistral AI
- DeepSeek
- xAI (Grok)
- Together AI
- Perplexity AI
- Fireworks AI
- NVIDIA NIM
- Ollama (local, no API key required)
- Custom/OpenAI-compatible endpoints

## 📄 License

MIT

---

**modeldoctor** - Know what models you have access to and which ones actually work.

*Your API key is only sent to the provider you choose. Keys are never shared with any third party.*
# modeldoctor

Probe any AI provider API key: list all accessible models with stats and verify each one with a live test call

## Usage

```bash
# List models for a provider
node modeldoctor.js --provider openai --key YOUR_KEY

# Web UI
node server.js

# JSON output
node modeldoctor.js --json --provider openai --key YOUR_KEY
```

# paseo-antseed

Reusable [Paseo](https://paseo.sh) provider plugin that integrates [Antseed](https://antseed.com) peer-to-peer AI inference models directly into Paseo's **Providers** list and **Chat** interface.

## Features

- **Native Paseo Provider (`antseed`)**: Appears automatically in **Settings → Host → Providers** and in Paseo's Chat / New Agent provider picker once installed.
- **Live Model Catalog**: Discovers chat-capable models from `/v1/models` with pricing, active peer counts, reasoning support, vision support, and context windows.
- **Streaming Chat & Reasoning**: Streams OpenAI-compatible SSE replies (`delta.content` and `delta.reasoning_content` / `delta.reasoning`) with cancellation (`session.interrupt`).
- **Multimodal & Attachments**: Supports text prompts, image attachments (vision models), text/file attachments, code reviews, and PR/issue context.
- **Composer Controls & Effort**: Switch models mid-chat, choose full reasoning effort levels (`Default`, `None`, `Minimal`, `Low`, `Medium`, `High`, `Extra High`, `Max`), pin a specific Antseed seller provider/peer (`x-antseed-pin-peer`), or adjust temperature.
- **Agent & Chat Modes**: Choose between `Always Ask`, `Plan Mode` (read-only), `Accept File Edits`, `Full Access`, or `Chat Only` (no workspace tools), with native Paseo tool cards and permission prompts.
- **Session Persistence & Rewind**: Persists conversations on the daemon host (`~/.paseo/plugin-data/paseo-antseed/sessions`) with full replay, archive/unarchive, and conversation rewind.
- **Session Commands & Metrics**: Built-in `/clear` and `/peers` commands plus per-turn and cumulative token, latency, peer, and estimated cost metrics.
- **Zero Runtime Dependencies**: Uses Node built-in `fetch` and host-provided Paseo SDK modules — no build step required on install.

## Requirements

- Paseo `>=0.18.0` with plugins enabled (`pluginsEnabled: true` in `~/.paseo/config.json`)
- A running Antseed buyer proxy (`antseed buyer start`, default `http://127.0.0.1:8377`) or an Antseed gateway endpoint

## Installation

Install directly from GitHub:

```bash
paseo plugin add git:kyoungrok0517/paseo-antseed
```

Verify the plugin is running and discoverable:

```bash
paseo plugin ls
paseo provider diagnostic antseed
```

## Configuration

By default, `paseo-antseed` connects to a local Antseed buyer at `http://127.0.0.1:8377` with no API key required.

To customize the endpoint (for example, to connect to an Antseed gateway or a remote host), open **Settings → Plugins → Antseed** in Paseo:

- **Antseed endpoint URL**: Default `http://127.0.0.1:8377` (also accepts `http://127.0.0.1:8379` or HTTPS gateway URLs)
- **Gateway API key**: Optional Bearer token (you can also pass `ANTSEED_API_KEY` or `ANTSEED_BASE_URL` via daemon environment or `agents.providers.antseed.env` in `~/.paseo/config.json`)
- **Default model**: Optional preferred model ID (e.g. `claude-opus-5.5`, `gpt-6.1-sol`)
- **Only show healthy models**: Filter out models without healthy peers
- **Sort models by**: Peer availability & reputation, lowest price, or model name
- **Test connection**: Live probe against `/v1/models` with model count and latency

## Troubleshooting

1. **Provider shows unavailable**:
   - Check that Antseed buyer is running: `antseed buyer status` or `curl http://127.0.0.1:8377/v1/models`.
   - Start it locally with `antseed buyer start --port 8377`.
   - Run `paseo provider diagnostic antseed` and `paseo plugin logs paseo-antseed`.
2. **Authentication error (`401 Invalid API key`)**:
   - You are pointing at an Antseed gateway (e.g. port `8379`) without a valid key. Either switch to the buyer port (`8377`) or configure a gateway key in **Settings → Plugins → Antseed** (or `ANTSEED_API_KEY`).
3. **Model list looks stale**:
   - Refresh the provider in **Settings → Host → Providers → Antseed**, or reload the plugin with `paseo plugin reload paseo-antseed`.

## Local Development

```bash
git clone https://github.com/kyoungrok0517/paseo-antseed.git
cd paseo-antseed
npm install
npm run typecheck
npm test

# Install local checkout into your Paseo daemon
paseo plugin install "$(pwd)"
paseo plugin reload paseo-antseed
```

## License

MIT

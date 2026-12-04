Antseed connects Paseo's Chat interface to peer-to-peer AI inference models served through an Antseed buyer proxy or Antseed gateway.

## How it works

The plugin registers an Antseed direct provider with the Paseo daemon. It reads the live model catalog from the configured Antseed OpenAI-compatible endpoint (`/v1/models`), exposes chat-capable models in Paseo's provider and model pickers, and streams replies from `/v1/chat/completions`.

## Setup

- Requires Paseo 0.18.0 or later on Linux, macOS, or Windows.
- Run a local Antseed buyer proxy (default `http://127.0.0.1:8377`) or point the plugin to an Antseed gateway URL in **Settings → Plugins → Antseed**.
- Local buyer connections require no API key. Gateway connections accept a Bearer API key via the plugin settings screen or the `ANTSEED_API_KEY` environment variable on the daemon host.
- See the repository README for installation and local development instructions.

## Capabilities and limits

- Live discovery of chat-capable text models from Antseed, including per-model pricing, peer counts, reasoning support, and context window sizes.
- Streaming assistant responses, reasoning blocks with full reasoning effort levels (`none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`), image attachments, mid-session model switching, seller peer/provider pinning (`x-antseed-pin-peer`), and temperature selection.
- Workspace agent modes (`Always Ask`, `Plan Mode`, `Accept File Edits`, `Full Access`, and `Chat Only`) with file reading, searching, editing, writing, and shell command tools gated by Paseo permission prompts.
- Session commands (`/clear` and `/peers`), conversation persistence with history replay, conversation rewind, and turn/session token and cost metrics.

## Data access

Prompts, attachments, conversation history, and optional system prompts are sent from the Paseo daemon to the configured Antseed endpoint (and from there to the selected Antseed network seller peer). Conversation histories for persistence and replay are stored locally on the daemon host under `~/.paseo/plugin-data/paseo-antseed/sessions`.

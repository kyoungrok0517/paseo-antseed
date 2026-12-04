import type { PluginSettings } from "@getpaseo/plugin/server";
import type { ProviderEvent, ProviderPersistence } from "@getpaseo/plugin/server/provider";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_ANTSEED_SETTINGS,
  type AntseedSettings,
  type antseedSettingsSchema,
} from "../../shared/settings";
import { createAntseedProvider } from "../provider";
import { SessionStore } from "../session-store";

interface CapturedRequest {
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Record<string, unknown> | null;
}

function createFakeSettings(values: AntseedSettings): PluginSettings<typeof antseedSettingsSchema> {
  return {
    async read() {
      return { status: "ready", revision: "rev-1", values };
    },
    subscribe() {
      return () => {};
    },
  };
}

async function waitForEvent(
  events: ProviderEvent[],
  predicate: (event: ProviderEvent) => boolean,
  timeoutMs = 3_000,
): Promise<ProviderEvent> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const found = events.find(predicate);
    if (found) return found;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for provider event. Collected: ${JSON.stringify(events.map((e) => e.type))}`);
}

describe("createAntseedProvider", () => {
  let server: http.Server;
  let baseUrl: string;
  let tmpDir: string;
  let requests: CapturedRequest[];
  let streamDelayMs = 0;

  beforeEach(async () => {
    requests = [];
    streamDelayMs = 0;
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "paseo-antseed-test-"));

    server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.from(chunk));
      }
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const parsedBody = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : null;
      requests.push({ url: req.url ?? "", headers: req.headers, body: parsedBody });

      if (req.url?.startsWith("/v1/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: [
              {
                id: "claude-opus-5.5",
                name: "Claude Opus 5.5",
                type: "text",
                supported_protocols: ["openai-chat-completions"],
                context_length: 200000,
                peers: [
                  {
                    peerId: "peer-apex-0001",
                    displayName: "Apex Ant",
                    inputUsdPerMillion: 1.5,
                    outputUsdPerMillion: 7.5,
                    reputationScore: 91,
                    health: { status: "healthy" },
                    capabilities: { reasoning: true, inputs: ["text", "image"] },
                  },
                ],
              },
              {
                id: "gpt-6.1-sol",
                name: "GPT 6.1 Sol",
                type: "text",
                supported_protocols: ["openai-chat-completions"],
                context_length: 128000,
                peers: [
                  {
                    peerId: "peer-sol-0002",
                    displayName: "Sol Node",
                    inputUsdPerMillion: 1.0,
                    outputUsdPerMillion: 4.0,
                    reputationScore: 88,
                    health: { status: "healthy" },
                  },
                ],
              },
            ],
          }),
        );
        return;
      }

      if (req.url === "/v1/chat/completions") {
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "x-antseed-seller-peer": "peer-apex-0001",
        });

        const model = String(parsedBody?.model ?? "claude-opus-5.5");
        const sseFrames = [
          `data: ${JSON.stringify({ model, choices: [{ delta: { reasoning_content: "Thinking..." } }] })}\n\n`,
          `data: ${JSON.stringify({ model, choices: [{ delta: { content: "Hello from " } }] })}\n\n`,
          `data: ${JSON.stringify({ model, choices: [{ delta: { content: "Antseed!" }, finish_reason: "stop" }] })}\n\n`,
          `data: ${JSON.stringify({ model, choices: [], usage: { prompt_tokens: 50, completion_tokens: 12, total_tokens: 62 } })}\n\n`,
          "data: [DONE]\n\n",
        ];

        for (const frame of sseFrames) {
          if (res.destroyed) return;
          if (streamDelayMs > 0) {
            await new Promise((r) => setTimeout(r, streamDelayMs));
          }
          if (res.destroyed) return;
          res.write(frame);
        }
        res.end();
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind test server");
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(tmpDir, { recursive: true, force: true });
  });

  it("reports healthy status and discovers models", async () => {
    const provider = createAntseedProvider({
      settings: createFakeSettings({ ...DEFAULT_ANTSEED_SETTINGS, baseUrl }),
      store: new SessionStore(tmpDir),
    });

    const status = await provider.status!({});
    expect(status.available).toBe(true);
    expect(status.diagnostic).toContain(baseUrl);
    expect(status.diagnostic).toContain("Chat models: 2");

    const conn = await provider.connect({
      versions: [1],
      capabilities: ["prompt.message", "session.persistence", "session.metrics", "request.cancel"],
    });
    const events: ProviderEvent[] = [];
    conn.onEvent((e) => events.push(e));

    await conn.send({ type: "catalog", requestId: "cat-1" });
    const catalogEvent = await waitForEvent(events, (e) => e.type === "catalog");
    expect(catalogEvent.type).toBe("catalog");
    if (catalogEvent.type === "catalog") {
      expect(catalogEvent.catalog.models.map((m) => m.id)).toEqual([
        "claude-opus-5.5",
        "gpt-6.1-sol",
      ]);
      expect(catalogEvent.catalog.defaultModel).toBe("claude-opus-5.5");
    }

    await conn.close();
  });

  it("streams chat turns, persists history, replays, pins peers, and supports revert", async () => {
    const store = new SessionStore(tmpDir);
    const provider = createAntseedProvider({
      settings: createFakeSettings({ ...DEFAULT_ANTSEED_SETTINGS, baseUrl }),
      store,
    });

    const conn = await provider.connect({
      versions: [1],
      capabilities: [
        "prompt.message",
        "prompt.image",
        "prompt.command",
        "session.configure",
        "session.persistence",
        "session.metrics",
        "session.revert.conversation",
        "session.list",
      ],
    });
    const events: ProviderEvent[] = [];
    conn.onEvent((e) => events.push(e));

    await conn.send({
      type: "session.open",
      requestId: "open-1",
      sessionId: "sess-1",
      history: "skip",
      config: {
        cwd: "/tmp/workspace",
        env: {},
        mcpServers: {},
        settings: {},
        model: "claude-opus-5.5",
        persist: true,
      },
    });

    await waitForEvent(events, (e) => e.type === "session.ready" && e.sessionId === "sess-1");

    // Pin peer and switch thinking option
    await conn.send({
      type: "session.configure",
      requestId: "cfg-1",
      sessionId: "sess-1",
      changes: {
        thinkingOption: "high",
        providerOptions: { peer: "peer-apex-0001", temperature: "0.3" },
      },
    });
    await waitForEvent(events, (e) => e.type === "request.completed" && e.requestId === "cfg-1");

    // Send user prompt
    await conn.send({
      type: "session.prompt",
      sessionId: "sess-1",
      prompt: {
        clientMessageId: "msg-1",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Hi Antseed" }] },
      },
    });

    const completedTurn = await waitForEvent(
      events,
      (e) => e.type === "session.turn" && e.state === "completed",
    );
    expect(completedTurn.type).toBe("session.turn");

    const chatReq = requests.find((r) => r.url === "/v1/chat/completions");
    expect(chatReq?.headers["x-antseed-pin-peer"]).toBe("peer-apex-0001");
    expect(chatReq?.body?.reasoning_effort).toBe("high");
    expect(chatReq?.body?.temperature).toBe(0.3);

    const reasoningItems = events.filter(
      (e) => e.type === "timeline.item" && e.item.type === "reasoning",
    );
    const assistantItems = events.filter(
      (e) => e.type === "timeline.item" && e.item.type === "assistant_message",
    );
    expect(reasoningItems.length).toBeGreaterThan(0);
    const lastAssistant = assistantItems.at(-1);
    expect(lastAssistant?.type === "timeline.item" && lastAssistant.item.type === "assistant_message" && lastAssistant.item.text).toBe(
      "Hello from Antseed!",
    );

    // Run /peers slash command
    await conn.send({
      type: "session.prompt",
      sessionId: "sess-1",
      prompt: {
        clientMessageId: "cmd-peers",
        delivery: "auto",
        input: { type: "command", name: "peers", arguments: "" },
      },
    });
    await waitForEvent(
      events,
      (e) => e.type === "session.prompt_result" && e.clientMessageId === "cmd-peers",
    );
    expect(events.some((e) => e.type === "session.notice" && e.notice.title.includes("1 peer"))).toBe(
      true,
    );

    // Grab persistence and reopen with replay
    const openedEvent = events.find((e) => e.type === "session.opened");
    const persistence: ProviderPersistence | undefined =
      openedEvent?.type === "session.opened" ? openedEvent.persistence : undefined;
    expect(persistence).toBeDefined();

    await conn.send({ type: "session.close", requestId: "close-1", sessionId: "sess-1" });
    await waitForEvent(events, (e) => e.type === "request.completed" && e.requestId === "close-1");

    const replayEvents: ProviderEvent[] = [];
    conn.onEvent((e) => replayEvents.push(e));
    await conn.send({
      type: "session.open",
      requestId: "open-2",
      sessionId: "sess-2",
      persistence,
      history: "replay",
      config: {
        cwd: "/tmp/workspace",
        env: {},
        mcpServers: {},
        settings: {},
        persist: true,
      },
    });
    await waitForEvent(replayEvents, (e) => e.type === "session.ready" && e.sessionId === "sess-2");

    const replayedUser = replayEvents.find(
      (e) => e.type === "timeline.item" && e.item.type === "user_message",
    );
    expect(replayedUser?.type === "timeline.item" && replayedUser.item.type === "user_message" && replayedUser.item.text).toBe(
      "Hi Antseed",
    );

    const revertToken =
      replayedUser?.type === "timeline.item" ? replayedUser.item.revertToken : undefined;
    expect(typeof revertToken).toBe("string");

    // Revert conversation back to turn 1
    await conn.send({
      type: "session.revert",
      requestId: "rev-1",
      sessionId: "sess-2",
      scope: "conversation",
      token: revertToken!,
    });
    await waitForEvent(
      replayEvents,
      (e) => e.type === "request.completed" && e.requestId === "rev-1",
    );

    const loaded = await store.load((persistence!.data as { sessionId: string }).sessionId);
    expect(loaded?.turns).toHaveLength(0);

    await conn.close();
  });

  it("cancels an in-flight streaming turn on session.interrupt", async () => {
    streamDelayMs = 200;
    const provider = createAntseedProvider({
      settings: createFakeSettings({ ...DEFAULT_ANTSEED_SETTINGS, baseUrl }),
      store: new SessionStore(tmpDir),
    });

    const conn = await provider.connect({
      versions: [1],
      capabilities: ["prompt.message", "session.persistence"],
    });
    const events: ProviderEvent[] = [];
    conn.onEvent((e) => events.push(e));

    await conn.send({
      type: "session.open",
      requestId: "open-int",
      sessionId: "sess-int",
      history: "skip",
      config: {
        cwd: "/tmp",
        env: {},
        mcpServers: {},
        settings: {},
        model: "claude-opus-5.5",
        persist: false,
      },
    });
    await waitForEvent(events, (e) => e.type === "session.ready");

    await conn.send({
      type: "session.prompt",
      sessionId: "sess-int",
      prompt: {
        clientMessageId: "msg-int",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Slow prompt" }] },
      },
    });
    await waitForEvent(events, (e) => e.type === "session.turn" && e.state === "started");

    await conn.send({ type: "session.interrupt", requestId: "int-1", sessionId: "sess-int" });
    await waitForEvent(events, (e) => e.type === "session.turn" && e.state === "canceled");

    await conn.close();
  });
});

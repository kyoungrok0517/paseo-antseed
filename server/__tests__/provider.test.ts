import type { PluginSettings } from "@getpaseo/plugin/server";
import type { ProviderEvent, ProviderPersistence } from "@getpaseo/plugin/server/provider";
import { mkdtemp, readFile, rm } from "node:fs/promises";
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
  let triggerToolCall = false;

  beforeEach(async () => {
    requests = [];
    streamDelayMs = 0;
    triggerToolCall = false;
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "paseo-antseed-test-"));

    server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.from(chunk));
      }
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const parsedBody = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : null;
      requests.push({ url: req.url ?? "", headers: req.headers, body: parsedBody });

      if (req.url === "/v1/key") {
        if (req.headers.authorization === "Bearer gw-test-key") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              key: { label: "paseo" },
              workspace: { name: "Default" },
            }),
          );
        } else {
          res.writeHead(404);
          res.end();
        }
        return;
      }

      if (req.url?.startsWith("/v1/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: [
              {
                // Intentionally use hyphenated canonical id while alias has dot form
                id: "claude-opus-5-5",
                aliases: ["claude-opus-5-5", "claude-opus-5.5", "opus-5.5"],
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
                    capabilities: { reasoning: true, toolUse: true, inputs: ["text", "image"] },
                  },
                  {
                    peerId: "peer-banter-0002",
                    displayName: "Banter",
                    inputUsdPerMillion: 2.0,
                    outputUsdPerMillion: 10.0,
                    reputationScore: 89,
                    health: { status: "healthy" },
                    capabilities: { reasoning: true, toolUse: true, inputs: ["text", "image"] },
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
        const messages = Array.isArray(parsedBody?.messages) ? parsedBody.messages : [];
        const hasToolResult = messages.some(
          (m) => m && typeof m === "object" && (m as { role?: string }).role === "tool",
        );

        let sseFrames: string[];
        if (triggerToolCall && !hasToolResult) {
          sseFrames = [
            `data: ${JSON.stringify({
              model,
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_write_1",
                        type: "function",
                        function: { name: "write_file", arguments: '{"path":"hello.txt",' },
                      },
                    ],
                  },
                },
              ],
            })}\n\n`,
            `data: ${JSON.stringify({
              model,
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        function: { arguments: '"content":"hi from antseed"}' },
                      },
                    ],
                  },
                  finish_reason: "tool_calls",
                },
              ],
            })}\n\n`,
            "data: [DONE]\n\n",
          ];
        } else {
          sseFrames = [
            `data: ${JSON.stringify({ model, choices: [{ delta: { reasoning_content: "Thinking..." } }] })}\n\n`,
            `data: ${JSON.stringify({ model, choices: [{ delta: { content: hasToolResult ? "File written!" : "Hello from " } }] })}\n\n`,
            `data: ${JSON.stringify({ model, choices: [{ delta: { content: hasToolResult ? "" : "Antseed!" }, finish_reason: "stop" }] })}\n\n`,
            `data: ${JSON.stringify({ model, choices: [], usage: { prompt_tokens: 50, completion_tokens: 12, total_tokens: 62 } })}\n\n`,
            "data: [DONE]\n\n",
          ];
        }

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

  it("reports healthy status, discovers models, and exposes all 5 modes", async () => {
    const provider = createAntseedProvider({
      settings: createFakeSettings({ ...DEFAULT_ANTSEED_SETTINGS, baseUrl }),
      store: new SessionStore(tmpDir),
    });

    const status = await provider.status!({});
    expect(status.available).toBe(true);
    expect(status.diagnostic).toContain(baseUrl);
    expect(status.diagnostic).toContain("Direct Buyer");
    expect(status.diagnostic).toContain("Chat models: 2");

    // Verify Gateway detection when API key is configured and /v1/key responds
    const gatewayProvider = createAntseedProvider({
      settings: createFakeSettings({
        ...DEFAULT_ANTSEED_SETTINGS,
        baseUrl,
        apiKey: "gw-test-key",
      }),
      store: new SessionStore(tmpDir),
    });
    const gwStatus = await gatewayProvider.status!({});
    expect(gwStatus.available).toBe(true);
    expect(gwStatus.diagnostic).toContain("Antseed Gateway");
    expect(gwStatus.diagnostic).toContain("Gateway key: paseo");
    expect(gwStatus.diagnostic).toContain("Workspace: Default");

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
        "claude-opus-5-5",
        "gpt-6.1-sol",
      ]);
      expect(catalogEvent.catalog.modes.map((m) => m.id)).toEqual([
        "ask",
        "plan",
        "accept-edits",
        "full-access",
        "chat",
      ]);
      const opus = catalogEvent.catalog.models[0]!;
      expect(opus.thinkingOptions?.map((o) => o.id)).toContain("xhigh");
      expect(opus.thinkingOptions?.map((o) => o.id)).toContain("max");
    }

    await conn.close();
  });

  it("resolves alias model IDs for peer controls and commits xhigh effort + mode changes", async () => {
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
        "permission",
        "session.configure",
        "session.persistence",
        "session.metrics",
        "session.revert.conversation",
        "session.list",
      ],
    });
    const events: ProviderEvent[] = [];
    conn.onEvent((e) => events.push(e));

    // Open using alias "claude-opus-5.5" while catalog canonical id is "claude-opus-5-5"
    await conn.send({
      type: "session.open",
      requestId: "open-1",
      sessionId: "sess-1",
      history: "skip",
      config: {
        cwd: tmpDir,
        env: {},
        mcpServers: {},
        settings: {},
        model: "claude-opus-5.5",
        mode: "chat",
        persist: true,
      },
    });

    await waitForEvent(events, (e) => e.type === "session.ready" && e.sessionId === "sess-1");

    const initialConfig = events.find((e) => e.type === "session.config");
    expect(initialConfig?.type).toBe("session.config");
    if (initialConfig?.type === "session.config") {
      const peerControl = initialConfig.config.controls?.find((c) => c.key === "peer");
      expect(peerControl?.type).toBe("select");
      if (peerControl?.type === "select") {
        expect(peerControl.choices.map((c) => c.value)).toEqual([
          "auto",
          "peer-apex-0001",
          "peer-banter-0002",
        ]);
      }
      expect(initialConfig.config.thinkingOptions.map((t) => t.id)).toContain("xhigh");
    }

    // Configure xhigh effort, pin peer, and switch mode to plan
    await conn.send({
      type: "session.configure",
      requestId: "cfg-1",
      sessionId: "sess-1",
      changes: {
        mode: "plan",
        thinkingOption: "xhigh",
        providerOptions: { peer: "peer-apex-0001", temperature: "0.3" },
      },
    });
    await waitForEvent(events, (e) => e.type === "request.completed" && e.requestId === "cfg-1");

    const updatedConfig = [...events].reverse().find((e) => e.type === "session.config");
    expect(updatedConfig?.type).toBe("session.config");
    if (updatedConfig?.type === "session.config") {
      expect(updatedConfig.config.thinkingOption).toBe("xhigh");
      expect(updatedConfig.config.mode).toBe("plan");
      expect(updatedConfig.config.providerOptions?.peer).toBe("peer-apex-0001");
    }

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

    await waitForEvent(events, (e) => e.type === "session.turn" && e.state === "completed");

    const chatReq = requests.find((r) => r.url === "/v1/chat/completions");
    expect(chatReq?.headers["x-antseed-pin-peer"]).toBe("peer-apex-0001");
    expect(chatReq?.body?.reasoning_effort).toBe("xhigh");
    expect(chatReq?.body?.temperature).toBe(0.3);
    expect(Array.isArray(chatReq?.body?.tools)).toBe(true);

    // Reopen with replay and revert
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
        cwd: tmpDir,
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
    const revertToken =
      replayedUser?.type === "timeline.item" ? replayedUser.item.revertToken : undefined;
    expect(typeof revertToken).toBe("string");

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

  it("requests permission for write_file in ask mode and executes upon approval", async () => {
    triggerToolCall = true;
    const provider = createAntseedProvider({
      settings: createFakeSettings({ ...DEFAULT_ANTSEED_SETTINGS, baseUrl }),
      store: new SessionStore(tmpDir),
    });

    const conn = await provider.connect({
      versions: [1],
      capabilities: ["prompt.message", "permission", "session.persistence"],
    });
    const events: ProviderEvent[] = [];
    conn.onEvent((e) => events.push(e));

    await conn.send({
      type: "session.open",
      requestId: "open-tool",
      sessionId: "sess-tool",
      history: "skip",
      config: {
        cwd: tmpDir,
        env: {},
        mcpServers: {},
        settings: {},
        model: "claude-opus-5.5",
        mode: "ask",
        persist: false,
      },
    });
    await waitForEvent(events, (e) => e.type === "session.ready");

    await conn.send({
      type: "session.prompt",
      sessionId: "sess-tool",
      prompt: {
        clientMessageId: "msg-tool",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Write hello.txt" }] },
      },
    });

    const permEvent = await waitForEvent(events, (e) => e.type === "session.permission");
    expect(permEvent.type).toBe("session.permission");
    if (permEvent.type === "session.permission") {
      expect(permEvent.request.name).toBe("write_file");
      await conn.send({
        type: "session.permission",
        sessionId: "sess-tool",
        permissionId: permEvent.request.id,
        response: { behavior: "allow", selectedActionId: "allow" },
      });
    }

    await waitForEvent(events, (e) => e.type === "session.turn" && e.state === "completed");
    const written = await readFile(path.join(tmpDir, "hello.txt"), "utf8");
    expect(written).toBe("hi from antseed");

    const completedTool = events.find(
      (e) =>
        e.type === "timeline.item" &&
        e.item.type === "tool_call" &&
        e.item.status === "completed",
    );
    expect(completedTool).toBeDefined();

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
        cwd: tmpDir,
        env: {},
        mcpServers: {},
        settings: {},
        model: "claude-opus-5.5",
        mode: "chat",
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

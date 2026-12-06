import type { PluginSettings } from "@getpaseo/plugin/server";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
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
  throw new Error(`Timed out waiting for event. Got: ${JSON.stringify(events.map((e) => e.type))}`);
}

describe("provider encrypted reasoning, retries, auth, and edge cases", () => {
  let server: http.Server;
  let baseUrl: string;
  let tmpDir: string;
  let requests: CapturedRequest[];
  let scenario:
    | "encrypted-tool-loop"
    | "encrypted-400-retry"
    | "max-completion-tokens-retry"
    | "auth-401"
    | "malformed-tool-args"
    | "text-only-non-reasoning";

  beforeEach(async () => {
    requests = [];
    scenario = "encrypted-tool-loop";
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "paseo-provider-adv-"));
    await writeFile(path.join(tmpDir, "note.txt"), "hello world", "utf8");

    let step2Attempts = 0;

    server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
      requests.push({ url: req.url ?? "", headers: req.headers, body });

      if (req.url === "/v1/key") {
        if (scenario === "auth-401") {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "Invalid API key" } }));
          return;
        }
        res.writeHead(404);
        res.end();
        return;
      }

      if (req.url?.startsWith("/v1/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: [
              {
                id: "gpt-6.2-sol",
                name: "GPT 6.2 Sol",
                type: "text",
                supported_protocols: ["openai-chat-completions"],
                peers: [
                  {
                    peerId: "peer-venice-1",
                    displayName: "Venice",
                    health: { status: "healthy" },
                    capabilities: { reasoning: true, toolUse: true, inputs: ["text", "image"] },
                  },
                ],
              },
              {
                id: "gemini-4-neon",
                name: "Gemini 4 Neon",
                type: "text",
                supported_protocols: ["openai-chat-completions"],
                peers: [
                  {
                    peerId: "peer-venice-1",
                    displayName: "Venice",
                    health: { status: "healthy" },
                    capabilities: { reasoning: true, toolUse: true, inputs: ["text", "image"] },
                  },
                ],
              },
              {
                id: "gemma-plain",
                name: "Gemma Plain",
                type: "text",
                supported_protocols: ["openai-chat-completions"],
                peers: [
                  {
                    peerId: "peer-gemma",
                    displayName: "Gemma",
                    health: { status: "healthy" },
                    capabilities: { reasoning: false, toolUse: false, inputs: ["text"] },
                  },
                ],
              },
            ],
          }),
        );
        return;
      }

      if (req.url === "/v1/chat/completions") {
        const messages = Array.isArray(body?.messages) ? (body.messages as Array<Record<string, unknown>>) : [];
        const hasToolResult = messages.some((m) => m.role === "tool");

        if (scenario === "max-completion-tokens-retry" && body?.max_tokens !== undefined) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              error: {
                message: "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.",
              },
            }),
          );
          return;
        }

        if (scenario === "encrypted-400-retry" && hasToolResult) {
          step2Attempts += 1;
          const assistantMsg = messages.find((m) => m.role === "assistant");
          if (step2Attempts === 1 && assistantMsg?.reasoning_details) {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                error: {
                  code: "invalid_encrypted_content",
                  message: "The encrypted content for item rs_abc could not be verified.",
                },
              }),
            );
            return;
          }
        }

        res.writeHead(200, {
          "content-type": "text/event-stream",
          "x-antseed-seller-peer": "peer-venice-1",
        });

        if (
          (scenario === "encrypted-tool-loop" || scenario === "encrypted-400-retry") &&
          !hasToolResult
        ) {
          res.write(
            `data: ${JSON.stringify({
              model: "gpt-6.2-sol",
              choices: [
                {
                  delta: {
                    reasoning_content: "**Reading note**\n\n__ENCRYPTED_REASONING__id=rs_abc\ngAAA==",
                    reasoning_details: [
                      {
                        type: "reasoning.encrypted",
                        format: "openai-responses-v1",
                        id: "rs_abc",
                        data: "gAAAA_FULL_ENCRYPTED_DATA==",
                        index: 0,
                      },
                    ],
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_read_1",
                        type: "function",
                        function: { name: "read_file", arguments: '{"path":"note.txt"}' },
                        thought_signature: "sig_step1",
                      },
                    ],
                  },
                  finish_reason: "tool_calls",
                },
              ],
            })}\n\n`,
          );
          res.write(
            `data: ${JSON.stringify({
              model: "gpt-6.2-sol",
              choices: [],
              usage: { prompt_tokens: 100, completion_tokens: 20 },
            })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }

        if (scenario === "malformed-tool-args" && !hasToolResult) {
          res.write(
            `data: ${JSON.stringify({
              model: "gpt-6.2-sol",
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_bad",
                        type: "function",
                        function: { name: "read_file", arguments: "{not valid json" },
                      },
                    ],
                  },
                  finish_reason: "tool_calls",
                },
              ],
            })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }

        res.write(
          `data: ${JSON.stringify({
            model: String(body?.model ?? "gpt-6.2-sol"),
            choices: [{ delta: { content: "Final answer!" }, finish_reason: "stop" }],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            model: String(body?.model ?? "gpt-6.2-sol"),
            choices: [],
            usage: { prompt_tokens: 250, completion_tokens: 40 },
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("bind failed");
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(tmpDir, { recursive: true, force: true });
  });

  it("fails status() when Gateway rejects the API key with HTTP 401", async () => {
    scenario = "auth-401";
    const provider = createAntseedProvider({
      settings: createFakeSettings({ ...DEFAULT_ANTSEED_SETTINGS, baseUrl, apiKey: "wrong-key" }),
      store: new SessionStore(tmpDir),
    });

    const status = await provider.status!({});
    expect(status.available).toBe(false);
    expect(status.diagnostic).toContain("401");
  });

  it("replays encrypted reasoning_details without sentinel, pins sticky peer, and reports last-step contextWindowUsedTokens", async () => {
    scenario = "encrypted-tool-loop";
    const provider = createAntseedProvider({
      settings: createFakeSettings({ ...DEFAULT_ANTSEED_SETTINGS, baseUrl }),
      store: new SessionStore(tmpDir),
    });

    const conn = await provider.connect({
      versions: [1],
      capabilities: ["prompt.message", "session.persistence", "session.metrics"],
    });
    const events: ProviderEvent[] = [];
    conn.onEvent((e) => events.push(e));

    await conn.send({
      type: "session.open",
      requestId: "open-1",
      sessionId: "s1",
      history: "skip",
      config: {
        cwd: tmpDir,
        env: {},
        mcpServers: {},
        settings: {},
        model: "gpt-6.2-sol",
        mode: "plan",
        thinkingOption: "max",
        persist: false,
      },
    });
    await waitForEvent(events, (e) => e.type === "session.ready");

    await conn.send({
      type: "session.prompt",
      sessionId: "s1",
      prompt: {
        clientMessageId: "m1",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Read note.txt" }] },
      },
    });
    await waitForEvent(events, (e) => e.type === "session.turn" && e.state === "completed");

    // UI reasoning timeline item must NOT contain __ENCRYPTED_REASONING__
    const reasoningItems = events.filter(
      (e) => e.type === "timeline.item" && e.item.type === "reasoning",
    );
    expect(reasoningItems.length).toBeGreaterThan(0);
    for (const item of reasoningItems) {
      if (item.type === "timeline.item" && item.item.type === "reasoning") {
        expect(item.item.text).toContain("**Reading note**");
        expect(item.item.text).not.toContain("__ENCRYPTED_REASONING__");
      }
    }

    const chatReqs = requests.filter((r) => r.url === "/v1/chat/completions");
    expect(chatReqs).toHaveLength(2);
    // Step 2 must stick to peer-venice-1 and carry intact reasoning_details without reasoning_content
    expect(chatReqs[1]?.headers["x-antseed-pin-peer"]).toBe("peer-venice-1");
    const step2Msgs = chatReqs[1]?.body?.messages as Array<Record<string, unknown>>;
    const assistantMsg = step2Msgs.find((m) => m.role === "assistant")!;
    expect(assistantMsg.reasoning_details).toEqual([
      {
        type: "reasoning.encrypted",
        format: "openai-responses-v1",
        id: "rs_abc",
        data: "gAAAA_FULL_ENCRYPTED_DATA==",
        index: 0,
      },
    ]);
    expect(assistantMsg.reasoning_content).toBeUndefined();
    const tc = (assistantMsg.tool_calls as Array<Record<string, unknown>>)[0]!;
    expect(tc.extra_content).toEqual({ google: { thought_signature: "sig_step1" } });

    // Cumulative tokens: 100+250=350 in, 20+40=60 out; contextWindowUsedTokens = last step 250+40=290
    const usageEvt = events.find((e) => e.type === "session.usage");
    expect(usageEvt?.type).toBe("session.usage");
    if (usageEvt?.type === "session.usage") {
      expect(usageEvt.usage.inputTokens).toBe(350);
      expect(usageEvt.usage.outputTokens).toBe(60);
      expect(usageEvt.usage.contextWindowUsedTokens).toBe(290);
    }

    await conn.close();
  });

  it("recovers automatically from HTTP 400 invalid_encrypted_content by stripping reasoning_details", async () => {
    scenario = "encrypted-400-retry";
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
      requestId: "open-r",
      sessionId: "sr",
      history: "skip",
      config: {
        cwd: tmpDir,
        env: {},
        mcpServers: {},
        settings: {},
        model: "gpt-6.2-sol",
        mode: "plan",
        persist: false,
      },
    });
    await waitForEvent(events, (e) => e.type === "session.ready");

    await conn.send({
      type: "session.prompt",
      sessionId: "sr",
      prompt: {
        clientMessageId: "mr",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Read note.txt" }] },
      },
    });
    await waitForEvent(events, (e) => e.type === "session.turn" && e.state === "completed");

    // 3 chat requests: step 1, step 2 (400), step 2 retry (200 without reasoning_details)
    const chatReqs = requests.filter((r) => r.url === "/v1/chat/completions");
    expect(chatReqs).toHaveLength(3);
    const retryMsgs = chatReqs[2]?.body?.messages as Array<Record<string, unknown>>;
    expect(retryMsgs.find((m) => m.role === "assistant")?.reasoning_details).toBeUndefined();

    await conn.close();
  });

  it("retries with max_completion_tokens on HTTP 400 and gates non-reasoning/text-only models", async () => {
    scenario = "max-completion-tokens-retry";
    const provider = createAntseedProvider({
      settings: createFakeSettings({ ...DEFAULT_ANTSEED_SETTINGS, baseUrl, maxOutputTokens: 2048 }),
      store: new SessionStore(tmpDir),
    });

    const conn = await provider.connect({
      versions: [1],
      capabilities: ["prompt.message", "prompt.image", "session.persistence"],
    });
    const events: ProviderEvent[] = [];
    conn.onEvent((e) => events.push(e));

    await conn.send({
      type: "session.open",
      requestId: "open-g",
      sessionId: "sg",
      history: "skip",
      config: {
        cwd: tmpDir,
        env: {},
        mcpServers: {},
        settings: {},
        model: "gemma-plain",
        mode: "plan",
        thinkingOption: "high",
        persist: false,
      },
    });
    await waitForEvent(events, (e) => e.type === "session.ready");

    await conn.send({
      type: "session.prompt",
      sessionId: "sg",
      prompt: {
        clientMessageId: "mg",
        delivery: "auto",
        input: {
          type: "message",
          content: [
            { type: "text", text: "Describe" },
            { type: "image", mimeType: "image/png", data: "AAAA" },
          ],
        },
      },
    });
    await waitForEvent(events, (e) => e.type === "session.turn" && e.state === "completed");

    const chatReqs = requests.filter((r) => r.url === "/v1/chat/completions");
    expect(chatReqs).toHaveLength(2);
    expect(chatReqs[0]?.body?.max_tokens).toBe(2048);
    expect(chatReqs[1]?.body?.max_completion_tokens).toBe(2048);
    // Non-reasoning model omits reasoning_effort and tools (supportsTools === false)
    expect(chatReqs[1]?.body?.reasoning_effort).toBeUndefined();
    expect(chatReqs[1]?.body?.tools).toBeUndefined();
    // Text-only model degrades image_url to text placeholder
    const userMsg = (chatReqs[1]?.body?.messages as Array<Record<string, unknown>>).find(
      (m) => m.role === "user",
    );
    expect(typeof userMsg?.content).toBe("string");
    expect(String(userMsg?.content)).toContain("Image omitted");

    await conn.close();
  });

  it("reports malformed tool arguments cleanly and feeds error back to model", async () => {
    scenario = "malformed-tool-args";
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
      requestId: "open-bad",
      sessionId: "sbad",
      history: "skip",
      config: {
        cwd: tmpDir,
        env: {},
        mcpServers: {},
        settings: {},
        model: "gpt-6.2-sol",
        mode: "plan",
        persist: false,
      },
    });
    await waitForEvent(events, (e) => e.type === "session.ready");

    await conn.send({
      type: "session.prompt",
      sessionId: "sbad",
      prompt: {
        clientMessageId: "mbad",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Broken tool" }] },
      },
    });
    await waitForEvent(events, (e) => e.type === "session.turn" && e.state === "completed");

    const failedTool = events.find(
      (e) =>
        e.type === "timeline.item" &&
        e.item.type === "tool_call" &&
        e.item.status === "failed",
    );
    expect(failedTool).toBeDefined();

    await conn.close();
  });
});

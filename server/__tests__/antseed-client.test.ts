import http from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_ANTSEED_SETTINGS } from "../../shared/settings";
import {
  AntseedHttpError,
  fetchAntseedModels,
  normalizeBaseUrl,
  probeGatewayKeyInfo,
  resolveConnectionConfig,
  streamChatCompletion,
} from "../antseed-client";

describe("antseed-client", () => {
  let server: http.Server;
  let baseUrl: string;
  let mode: "ok" | "auth-401" | "empty-text-fallback" | "encrypted-stream" | "http-400" = "ok";

  beforeEach(async () => {
    mode = "ok";
    server = http.createServer(async (req, res) => {
      for await (const _chunk of req) {
        // drain
      }

      if (req.url === "/v1/key") {
        if (mode === "auth-401") {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "Invalid Gateway API key" } }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ key: { label: "my-key" }, workspace: { name: "Prod" } }));
        return;
      }

      if (req.url === "/v1/models?type=text") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: mode === "empty-text-fallback" ? [] : [{ id: "m1", type: "text" }],
          }),
        );
        return;
      }

      if (req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ object: "list", data: [{ id: "fallback-model", type: "chat" }] }));
        return;
      }

      if (req.url === "/v1/chat/completions") {
        if (mode === "http-400") {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              error: {
                code: "invalid_encrypted_content",
                message: "The encrypted content for item rs_1 could not be verified.",
              },
            }),
          );
          return;
        }

        if (mode === "encrypted-stream") {
          res.writeHead(200, {
            "content-type": "text/event-stream",
            "x-antseed-seller-peer": "peer-venice",
          });
          res.write(
            `data: ${JSON.stringify({
              model: "gpt-6.2-sol",
              choices: [
                {
                  delta: {
                    reasoning_content: "**Plan**\n\nRead file.\n\n__ENCRYPTED_",
                  },
                },
              ],
            })}\n\n`,
          );
          res.write(
            `data: ${JSON.stringify({
              model: "gpt-6.2-sol",
              choices: [
                {
                  delta: {
                    reasoning_content: "REASONING__id=rs_99\ngAAAA_SECRET_BLOB==",
                    reasoning_details: [
                      {
                        type: "reasoning.encrypted",
                        format: "openai-responses-v1",
                        id: "rs_99",
                        data: "gAAAA_FULL_BLOB==",
                        index: 0,
                      },
                    ],
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_1",
                        type: "function",
                        function: { name: "read_file", arguments: '{"path":' },
                        thought_signature: "sig_1",
                      },
                    ],
                  },
                },
              ],
            })}\n\n`,
          );
          res.write(
            `data: ${JSON.stringify({
              model: "gpt-6.2-sol",
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        // Repeated name in second chunk should NOT concatenate to "read_fileread_file"
                        function: { name: "read_file", arguments: '"README.md"}' },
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
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind");
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("normalizes /v1, /v1/models, and /v1/chat/completions suffixes", () => {
    expect(normalizeBaseUrl("http://127.0.0.1:8379/v1/")).toBe("http://127.0.0.1:8379");
    expect(normalizeBaseUrl("http://127.0.0.1:8379/v1/chat/completions")).toBe(
      "http://127.0.0.1:8379",
    );
    expect(normalizeBaseUrl("http://127.0.0.1:8379/v1/models")).toBe("http://127.0.0.1:8379");
  });

  it("ignores empty string env overrides in resolveConnectionConfig", () => {
    const conn = resolveConnectionConfig(
      { ...DEFAULT_ANTSEED_SETTINGS, baseUrl: "http://127.0.0.1:8379", apiKey: "saved-key" },
      { ANTSEED_BASE_URL: "   ", ANTSEED_API_KEY: "" },
    );
    expect(conn.baseUrl).toBe("http://127.0.0.1:8379");
    expect(conn.apiKey).toBe("saved-key");
  });

  it("detects HTTP 401/403 in probeGatewayKeyInfo as authStatus=invalid", async () => {
    mode = "auth-401";
    const info = await probeGatewayKeyInfo({ baseUrl, apiKey: "bad-key" });
    expect(info.authStatus).toBe("invalid");
    expect(info.authError).toContain("401");
  });

  it("falls back to /v1/models when /v1/models?type=text returns an empty array", async () => {
    mode = "empty-text-fallback";
    const models = await fetchAntseedModels({ baseUrl });
    expect(models.map((m) => m.id)).toEqual(["fallback-model"]);
  });

  it("filters __ENCRYPTED_REASONING__ sentinel, preserves reasoning_details & thought_signature, and guards repeated tool names", async () => {
    mode = "encrypted-stream";
    const seenReasoning: string[] = [];
    const result = await streamChatCompletion(
      { baseUrl },
      { model: "gpt-6.2-sol", messages: [{ role: "user", content: "hi" }] },
      {
        onDelta({ reasoning }) {
          if (reasoning) seenReasoning.push(reasoning);
        },
      },
    );

    expect(result.reasoning).toBe("**Plan**\n\nRead file.");
    expect(result.reasoning).not.toContain("__ENCRYPTED_REASONING__");
    expect(seenReasoning.every((r) => !r.includes("__ENCRYPTED_REASONING__"))).toBe(true);
    expect(result.reasoningDetails).toEqual([
      {
        type: "reasoning.encrypted",
        format: "openai-responses-v1",
        id: "rs_99",
        data: "gAAAA_FULL_BLOB==",
        index: 0,
      },
    ]);
    expect(result.toolCalls).toHaveLength(1);
    expect(result.toolCalls[0]?.function.name).toBe("read_file");
    expect(result.toolCalls[0]?.function.arguments).toBe('{"path":"README.md"}');
    expect(result.toolCalls[0]?.extra_content).toEqual({
      google: { thought_signature: "sig_1" },
    });
  });

  it("throws typed AntseedHttpError with status and errorCode", async () => {
    mode = "http-400";
    let caught: unknown;
    try {
      await streamChatCompletion(
        { baseUrl },
        { model: "gpt-6.2-sol", messages: [{ role: "user", content: "hi" }] },
        { onDelta() {} },
      );
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AntseedHttpError);
    const httpErr = caught as AntseedHttpError;
    expect(httpErr.status).toBe(400);
    expect(httpErr.errorCode).toBe("invalid_encrypted_content");
  });
});

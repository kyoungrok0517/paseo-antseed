import { describe, expect, it } from "vitest";
import { parseOpenAiChunkPayload, SseStreamParser } from "../stream-parser";

describe("SseStreamParser", () => {
  it("parses split SSE chunks with reasoning, content, and usage", () => {
    const parser = new SseStreamParser();

    const chunk1 = [
      ": keepalive",
      'data: {"id":"1","model":"claude-opus-5.5","choices":[{"delta":{"reasoning_content":"Step 1"}}]}',
      "",
      'data: {"id":"1","choices":[{"delta":{"con',
    ].join("\n");

    const chunk2 = [
      'tent":"Hello "}}]}',
      "",
      'data: {"id":"1","choices":[{"delta":{"content":"world!"},"finish_reason":"stop"}]}',
      "",
      'data: {"id":"1","choices":[],"usage":{"prompt_tokens":120,"completion_tokens":18,"total_tokens":138,"prompt_tokens_details":{"cached_tokens":40}}}',
      "",
      "data: [DONE]",
      "",
    ].join("\r\n");

    const u1 = parser.push(chunk1);
    const u2 = parser.push(chunk2);
    const u3 = parser.finish();
    const all = [...u1, ...u2, ...u3];

    expect(all.find((u) => u.model)?.model).toBe("claude-opus-5.5");
    expect(all.map((u) => u.reasoningDelta ?? "").join("")).toBe("Step 1");
    expect(all.map((u) => u.contentDelta ?? "").join("")).toBe("Hello world!");
    expect(all.find((u) => u.finishReason)?.finishReason).toBe("stop");
    expect(all.find((u) => u.usage)?.usage).toEqual({
      promptTokens: 120,
      completionTokens: 18,
      totalTokens: 138,
      cachedInputTokens: 40,
    });
    expect(all.some((u) => u.done)).toBe(true);
  });

  it("extracts inline stream error payloads", () => {
    const update = parseOpenAiChunkPayload(
      JSON.stringify({ error: { message: "Peer disconnected mid-stream" } }),
    );
    expect(update.errorMessage).toBe("Peer disconnected mid-stream");
  });
});

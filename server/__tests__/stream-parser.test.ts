import { describe, expect, it } from "vitest";
import {
  EncryptedReasoningFilter,
  parseOpenAiChunkPayload,
  SseStreamParser,
  stripEncryptedReasoningSentinel,
} from "../stream-parser";

describe("SseStreamParser & EncryptedReasoningFilter", () => {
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

    const all = [...parser.push(chunk1), ...parser.push(chunk2), ...parser.finish()];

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

  it("extracts inline object and string error payloads and SSE event: error", () => {
    expect(
      parseOpenAiChunkPayload(JSON.stringify({ error: { message: "Peer disconnected mid-stream" } }))
        .errorMessage,
    ).toBe("Peer disconnected mid-stream");

    expect(
      parseOpenAiChunkPayload(JSON.stringify({ error: "Upstream rate limit" })).errorMessage,
    ).toBe("Upstream rate limit");

    const parser = new SseStreamParser();
    const updates = [
      ...parser.push("event: error\ndata: Peer crashed unexpectedly\n\n"),
      ...parser.finish(),
    ];
    expect(updates[0]?.errorMessage).toBe("Peer crashed unexpectedly");
  });

  it("does not short-circuit empty string reasoning_content over reasoning field", () => {
    const update = parseOpenAiChunkPayload(
      JSON.stringify({
        choices: [{ delta: { reasoning_content: "", reasoning: "Actual reasoning" } }],
      }),
    );
    expect(update.reasoningDelta).toBe("Actual reasoning");
  });

  it("parses reasoning_details, Gemini thought_signature, and cached token fallbacks", () => {
    const update = parseOpenAiChunkPayload(
      JSON.stringify({
        choices: [
          {
            delta: {
              reasoning_details: [
                {
                  type: "reasoning.encrypted",
                  format: "openai-responses-v1",
                  id: "rs_123",
                  data: "gAAAA_blob",
                  index: 0,
                },
              ],
              tool_calls: [
                {
                  index: 0,
                  id: "call_g1",
                  type: "function",
                  function: { name: "read_file", arguments: '{"path":"a.ts"}' },
                  thought_signature: "sig_gemini_xyz",
                },
              ],
            },
          },
        ],
        usage: {
          prompt_tokens: 200,
          completion_tokens: 30,
          cache_read_input_tokens: 150,
        },
      }),
    );

    expect(update.reasoningDetails).toHaveLength(1);
    expect(update.reasoningDetails?.[0]?.data).toBe("gAAAA_blob");
    expect(update.toolCallDeltas?.[0]?.hasExplicitIndex).toBe(true);
    expect(update.toolCallDeltas?.[0]?.extraContent).toEqual({
      google: { thought_signature: "sig_gemini_xyz" },
    });
    expect(update.usage?.cachedInputTokens).toBe(150);
  });

  it("strips __ENCRYPTED_REASONING__ sentinels even when split across SSE chunks", () => {
    expect(stripEncryptedReasoningSentinel("__ENCRYPTED_REASONING__id=rs_1\ngAAA==")).toBe("");
    expect(
      stripEncryptedReasoningSentinel(
        "**Planning**\n\nChecking files.\n\n__ENCRYPTED_REASONING__id=rs_1\ngAAA==",
      ),
    ).toBe("**Planning**\n\nChecking files.");

    // Split right in the middle of the sentinel prefix
    const filter = new EncryptedReasoningFilter();
    const parts = [
      filter.push("**Summary**\n\nStep 1\n\n__ENCRYPT"),
      filter.push("ED_REASONING__id=rs_abc\ngAAAA"),
      filter.push("BBBCCC=="),
      filter.finish(),
    ];
    expect(parts.join("").trimEnd()).toBe("**Summary**\n\nStep 1");

    // Partial false-positive prefix flushes normally
    const plainFilter = new EncryptedReasoningFilter();
    const plain = [
      plainFilter.push("Use __EN"),
      plainFilter.push("V__ variable here"),
      plainFilter.finish(),
    ];
    expect(plain.join("")).toBe("Use __ENV__ variable here");
  });
});

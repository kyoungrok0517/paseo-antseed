import { describe, expect, it } from "vitest";
import { DEFAULT_ANTSEED_SETTINGS } from "../../shared/settings";
import type { AntseedModelEntry } from "../antseed-client";
import {
  buildCatalog,
  buildSessionControls,
  estimateTurnCostUsd,
  lowerMedian,
  resolveEffectiveTokenLimits,
} from "../catalog";

const SAMPLE_MODELS: AntseedModelEntry[] = [
  {
    id: "video/wan-3",
    name: "Wan 3 Video",
    type: "video",
    supported_protocols: ["fal-video"],
    peers: [{ peerId: "peer-vid", health: { status: "healthy" } }],
  },
  {
    id: "model-cheap",
    name: "Cheap Model",
    type: "text",
    supported_protocols: ["openai-chat-completions"],
    context_length: 128000,
    peers: [
      {
        peerId: "peer-1",
        displayName: "Budget Node",
        inputUsdPerMillion: 0.2,
        outputUsdPerMillion: 0.6,
        reputationScore: 80,
        health: { status: "healthy" },
        capabilities: { reasoning: false, inputs: ["text"] },
      },
    ],
  },
  {
    id: "model-frontier",
    name: "Frontier Model",
    aliases: ["frontier", "model-frontier"],
    type: "text",
    supported_protocols: ["openai-chat-completions", "anthropic-messages"],
    peers: [
      {
        peerId: "peer-a",
        displayName: "Apex Ant",
        inputUsdPerMillion: 2.0,
        outputUsdPerMillion: 8.0,
        cachedInputUsdPerMillion: 0.2,
        effectiveReputationScore: 92,
        health: { status: "healthy" },
        capabilities: { contextWindow: 1000000, reasoning: true, inputs: ["text", "image"] },
      },
      {
        peerId: "peer-b",
        displayName: "Backup Ant",
        inputUsdPerMillion: 2.5,
        outputUsdPerMillion: 9.0,
        effectiveReputationScore: 85,
        health: { status: "healthy" },
        capabilities: { contextWindow: 1000000, reasoning: true, inputs: ["text"] },
      },
    ],
  },
  {
    id: "model-unhealthy",
    name: "Offline Model",
    type: "text",
    supported_protocols: ["openai-chat-completions"],
    peers: [
      {
        peerId: "peer-down",
        displayName: "Down Node",
        health: { status: "unhealthy" },
      },
    ],
  },
];

describe("buildCatalog", () => {
  it("filters out non-text and unhealthy models by default and sorts by peer count", () => {
    const built = buildCatalog(SAMPLE_MODELS, DEFAULT_ANTSEED_SETTINGS);
    expect(built.models.map((m) => m.id)).toEqual(["model-frontier", "model-cheap"]);
    expect(built.defaultModel).toBe("model-frontier");

    const frontier = built.models[0]!;
    expect(frontier.isDefault).toBe(true);
    expect(frontier.aliases).toEqual(["frontier"]);
    expect(frontier.contextWindowMaxTokens).toBe(1000000);
    expect(frontier.thinkingOptions?.length).toBeGreaterThan(0);
    expect(frontier.description).toContain("$2/$8 per 1M");
    expect(frontier.description).toContain("2 peers");
    expect(frontier.description).toContain("reasoning");
    expect(frontier.description).toContain("vision");
  });

  it("supports price sorting and showing unhealthy models", () => {
    const built = buildCatalog(SAMPLE_MODELS, {
      ...DEFAULT_ANTSEED_SETTINGS,
      onlyHealthyModels: false,
      sortBy: "price",
    });
    expect(built.models.map((m) => m.id)).toEqual([
      "model-cheap",
      "model-frontier",
      "model-unhealthy",
    ]);
  });

  it("builds peer selector controls and estimates cached token cost", () => {
    const built = buildCatalog(SAMPLE_MODELS, DEFAULT_ANTSEED_SETTINGS);
    const summary = built.summaries.get("model-frontier");
    const controls = buildSessionControls(summary);
    const peerControl = controls.find((c) => c.key === "peer");
    expect(peerControl?.type).toBe("select");
    if (peerControl?.type === "select") {
      expect(peerControl.choices.map((c) => c.value)).toEqual(["auto", "peer-a", "peer-b"]);
    }

    const cost = estimateTurnCostUsd(summary, "peer-a", 1_000_000, 500_000, 500_000);
    // 0.5M uncached * $2 + 0.5M cached * $0.2 + 0.5M out * $8 = $1 + $0.1 + $4 = $5.1
    expect(cost).toBeCloseTo(5.1, 6);
  });

  it("computes lower-median context/output limits and clamps configured max_tokens safely", () => {
    expect(lowerMedian([16384, 128000, 32768, 65536])).toBe(32768);
    expect(lowerMedian([16384, 128000])).toBe(16384);

    const built = buildCatalog(
      [
        {
          id: "multi-peer-model",
          name: "Multi Peer Model",
          type: "text",
          supported_protocols: ["openai-chat-completions"],
          peers: [
            {
              peerId: "peer-small",
              health: { status: "healthy" },
              capabilities: { contextWindow: 128000, maxOutputTokens: 16384 },
            },
            {
              peerId: "peer-mid",
              health: { status: "healthy" },
              capabilities: { contextWindow: 200000, maxOutputTokens: 32768 },
            },
            {
              peerId: "peer-huge",
              health: { status: "healthy" },
              capabilities: { contextWindow: 1000000, maxOutputTokens: 128000 },
            },
          ],
        },
      ],
      DEFAULT_ANTSEED_SETTINGS,
    );

    const summary = built.summaries.get("multi-peer-model");
    expect(summary?.contextWindow).toBe(200000);
    expect(summary?.maxOutputTokens).toBe(32768);

    // Auto (0): omits max_tokens, reports lower-median context window
    expect(resolveEffectiveTokenLimits(summary, "auto", 0)).toEqual({
      contextWindow: 200000,
      maxTokens: undefined,
    });

    // Configured cap higher than lower-median gets clamped to lower-median
    expect(resolveEffectiveTokenLimits(summary, "auto", 65536)).toEqual({
      contextWindow: 200000,
      maxTokens: 32768,
    });

    // Pinned peer uses that exact peer's contextWindow and clamps maxTokens to it
    expect(resolveEffectiveTokenLimits(summary, "peer-small", 32768)).toEqual({
      contextWindow: 128000,
      maxTokens: 16384,
    });
  });
});

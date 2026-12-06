import type {
  ProviderModel,
  ProviderOptionControl,
  ProviderThinkingOption,
} from "@getpaseo/plugin/server/provider";
import type { AntseedSettings } from "../shared/settings";
import type { AntseedModelEntry, AntseedPeerOffer } from "./antseed-client";

export const REASONING_THINKING_OPTIONS: readonly ProviderThinkingOption[] = [
  { id: "default", label: "Default", description: "Use the model's default reasoning behavior", isDefault: true },
  { id: "none", label: "None", description: "Disable extended reasoning where supported" },
  { id: "minimal", label: "Minimal", description: "Fastest responses with minimal reasoning" },
  { id: "low", label: "Low", description: "Light reasoning for simpler tasks" },
  { id: "medium", label: "Medium", description: "Balanced reasoning depth and speed" },
  { id: "high", label: "High", description: "Deep reasoning for complex problems" },
  { id: "xhigh", label: "Extra High", description: "Very deep reasoning for demanding tasks" },
  { id: "max", label: "Max", description: "Maximum reasoning effort supported by the model" },
];

export const TEMPERATURE_CHOICES = [
  { value: "default", label: "Default", description: "Let the model choose" },
  { value: "0", label: "0.0 (Deterministic)" },
  { value: "0.3", label: "0.3 (Focused)" },
  { value: "0.7", label: "0.7 (Balanced)" },
  { value: "1.0", label: "1.0 (Creative)" },
] as const;

export interface ModelSummary {
  entry: AntseedModelEntry;
  healthyPeers: AntseedPeerOffer[];
  allPeers: AntseedPeerOffer[];
  supportsReasoning: boolean;
  supportsImage: boolean;
  supportsTools: boolean;
  contextWindow?: number;
  maxOutputTokens?: number;
  lowestInputUsdPerMillion?: number;
  lowestOutputUsdPerMillion?: number;
  bestReputation: number;
}

export interface BuiltCatalog {
  models: ProviderModel[];
  defaultModel?: string;
  summaries: Map<string, ModelSummary>;
  aliasIndex: Map<string, ModelSummary>;
  totalTextModels: number;
  healthyTextModels: number;
}

export function normalizeModelLookupKey(id: string): string {
  return id.trim().toLowerCase().replace(/[._]/g, "-");
}

export function findModelSummary(
  catalog: Pick<BuiltCatalog, "summaries" | "aliasIndex"> | undefined,
  modelId: string | undefined,
): ModelSummary | undefined {
  if (!catalog || !modelId) return undefined;
  const direct = catalog.summaries.get(modelId);
  if (direct) return direct;
  const lower = modelId.trim().toLowerCase();
  const byExactLower = catalog.aliasIndex.get(lower);
  if (byExactLower) return byExactLower;
  return catalog.aliasIndex.get(normalizeModelLookupKey(modelId));
}

export function isChatCapableModel(entry: AntseedModelEntry): boolean {
  if (entry.type && entry.type !== "text") {
    return false;
  }
  if (Array.isArray(entry.supported_protocols) && entry.supported_protocols.length > 0) {
    return entry.supported_protocols.includes("openai-chat-completions");
  }
  return true;
}

export function isPeerHealthy(peer: AntseedPeerOffer): boolean {
  const status = peer.health?.status;
  return !status || status === "healthy";
}

function peerReputation(peer: AntseedPeerOffer): number {
  return peer.effectiveReputationScore ?? peer.reputationScore ?? peer.onChainReputationScore ?? 0;
}

export function lowerMedian(values: readonly (number | undefined)[]): number | undefined {
  const positive = values
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value) && value > 0)
    .sort((a, b) => a - b);
  if (positive.length === 0) return undefined;
  return Math.trunc(positive[Math.floor((positive.length - 1) / 2)]!);
}

export function resolveEffectiveTokenLimits(
  summary: ModelSummary | undefined,
  pinnedPeerId: string | undefined,
  configuredMaxOutputTokens: number,
): { contextWindow?: number; maxTokens?: number } {
  const pinnedPeer =
    pinnedPeerId && pinnedPeerId !== "auto" && summary
      ? summary.allPeers.find((p) => p.peerId === pinnedPeerId)
      : undefined;

  const contextWindow =
    pinnedPeer?.capabilities?.contextWindow ?? summary?.contextWindow;

  const peerOrModelMaxOut =
    pinnedPeer?.capabilities?.maxOutputTokens ?? summary?.maxOutputTokens;

  let maxTokens: number | undefined;
  if (configuredMaxOutputTokens > 0) {
    maxTokens =
      peerOrModelMaxOut !== undefined
        ? Math.min(Math.trunc(configuredMaxOutputTokens), Math.trunc(peerOrModelMaxOut))
        : Math.trunc(configuredMaxOutputTokens);
  }

  return { contextWindow, maxTokens };
}

export function summarizeModel(entry: AntseedModelEntry): ModelSummary {
  const allPeers = Array.isArray(entry.peers) ? entry.peers : [];
  const healthyPeers = allPeers
    .filter(isPeerHealthy)
    .sort((a, b) => {
      const repDiff = peerReputation(b) - peerReputation(a);
      if (Math.abs(repDiff) > 0.01) return repDiff;
      return (a.inputUsdPerMillion ?? Number.POSITIVE_INFINITY) - (b.inputUsdPerMillion ?? Number.POSITIVE_INFINITY);
    });

  const referencePeers = healthyPeers.length > 0 ? healthyPeers : allPeers;

  const supportsReasoning =
    entry.capabilities?.reasoning === true ||
    referencePeers.some((p) => p.capabilities?.reasoning === true);

  const supportsImage =
    entry.architecture?.input_modalities?.includes("image") === true ||
    referencePeers.some((p) => p.capabilities?.inputs?.includes("image") === true);

  const supportsTools =
    entry.capabilities?.tool_use === true ||
    referencePeers.some((p) => p.capabilities?.toolUse === true);

  // Use lower median across healthy peers (aligned with opencode-antseed) so a single outlier
  // peer does not inflate the reported context window or output ceiling.
  const peerContextMedian = lowerMedian(referencePeers.map((p) => p.capabilities?.contextWindow));
  const entryContext =
    typeof entry.context_length === "number" && entry.context_length > 0
      ? Math.trunc(entry.context_length)
      : undefined;
  const contextWindow =
    peerContextMedian !== undefined && entryContext !== undefined
      ? Math.min(peerContextMedian, entryContext)
      : (peerContextMedian ?? entryContext);

  const peerMaxOutputMedian = lowerMedian(referencePeers.map((p) => p.capabilities?.maxOutputTokens));
  const entryMaxOutput =
    typeof entry.max_output_tokens === "number" && entry.max_output_tokens > 0
      ? Math.trunc(entry.max_output_tokens)
      : undefined;
  const maxOutputTokens =
    peerMaxOutputMedian !== undefined && entryMaxOutput !== undefined
      ? Math.min(peerMaxOutputMedian, entryMaxOutput)
      : (peerMaxOutputMedian ?? entryMaxOutput);

  let lowestInputUsdPerMillion: number | undefined;
  let lowestOutputUsdPerMillion: number | undefined;
  let bestReputation = 0;

  for (const peer of referencePeers) {
    const rep = peerReputation(peer);
    if (rep > bestReputation) bestReputation = rep;
    if (typeof peer.inputUsdPerMillion === "number") {
      if (lowestInputUsdPerMillion === undefined || peer.inputUsdPerMillion < lowestInputUsdPerMillion) {
        lowestInputUsdPerMillion = peer.inputUsdPerMillion;
        if (typeof peer.outputUsdPerMillion === "number") {
          lowestOutputUsdPerMillion = peer.outputUsdPerMillion;
        }
      }
    }
  }

  return {
    entry,
    healthyPeers,
    allPeers,
    supportsReasoning,
    supportsImage,
    supportsTools,
    contextWindow,
    maxOutputTokens,
    lowestInputUsdPerMillion,
    lowestOutputUsdPerMillion,
    bestReputation,
  };
}

export function formatUsdPerMillion(value: number): string {
  if (value === 0) return "$0";
  if (value < 0.01) return `$${value.toFixed(4)}`;
  if (value < 1) return `$${value.toFixed(3).replace(/0+$/, "").replace(/\.$/, "")}`;
  return `$${value.toFixed(2).replace(/0+$/, "").replace(/\.$/, "")}`;
}

function formatModelDescription(summary: ModelSummary): string {
  const parts: string[] = [];

  if (summary.lowestInputUsdPerMillion !== undefined) {
    const inPrice = formatUsdPerMillion(summary.lowestInputUsdPerMillion);
    if (summary.lowestOutputUsdPerMillion !== undefined) {
      const outPrice = formatUsdPerMillion(summary.lowestOutputUsdPerMillion);
      parts.push(`${inPrice}/${outPrice} per 1M`);
    } else {
      parts.push(`${inPrice}/1M in`);
    }
  }

  const peerCount = summary.healthyPeers.length;
  if (peerCount > 0) {
    parts.push(`${peerCount} ${peerCount === 1 ? "peer" : "peers"}`);
  } else if (summary.allPeers.length > 0) {
    parts.push(`${summary.allPeers.length} unverified`);
  }

  if (summary.supportsReasoning) parts.push("reasoning");
  if (summary.supportsImage) parts.push("vision");

  return parts.join(" · ");
}

function humanizeModelId(id: string): string {
  return id
    .split("/")
    .pop()!
    .replace(/[-_]+/g, " ")
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

export function indexModelSummary(
  aliasIndex: Map<string, ModelSummary>,
  summary: ModelSummary,
): void {
  const keys = new Set<string>([
    summary.entry.id.trim().toLowerCase(),
    normalizeModelLookupKey(summary.entry.id),
  ]);
  for (const alias of summary.entry.aliases ?? []) {
    if (typeof alias !== "string" || !alias.trim()) continue;
    keys.add(alias.trim().toLowerCase());
    keys.add(normalizeModelLookupKey(alias));
  }
  for (const peer of summary.allPeers) {
    if (peer.serviceId?.trim()) {
      keys.add(peer.serviceId.trim().toLowerCase());
      keys.add(normalizeModelLookupKey(peer.serviceId));
    }
  }
  for (const key of keys) {
    if (!aliasIndex.has(key)) {
      aliasIndex.set(key, summary);
    }
  }
}

export function buildCatalog(
  entries: readonly AntseedModelEntry[],
  settings: AntseedSettings,
): BuiltCatalog {
  const chatEntries = entries.filter(isChatCapableModel);
  const allSummaries = chatEntries.map(summarizeModel);
  const healthySummaries = allSummaries.filter(
    (summary) => summary.allPeers.length === 0 || summary.healthyPeers.length > 0,
  );

  const activeSummaries =
    settings.onlyHealthyModels && healthySummaries.length > 0 ? healthySummaries : allSummaries;

  const sorted = [...activeSummaries].sort((a, b) => {
    if (settings.sortBy === "name") {
      const aName = a.entry.name ?? a.entry.id;
      const bName = b.entry.name ?? b.entry.id;
      return aName.localeCompare(bName);
    }
    if (settings.sortBy === "price") {
      const aPrice = a.lowestInputUsdPerMillion ?? Number.POSITIVE_INFINITY;
      const bPrice = b.lowestInputUsdPerMillion ?? Number.POSITIVE_INFINITY;
      if (aPrice !== bPrice) return aPrice - bPrice;
      return b.healthyPeers.length - a.healthyPeers.length;
    }
    const peerDiff = b.healthyPeers.length - a.healthyPeers.length;
    if (peerDiff !== 0) return peerDiff;
    const repDiff = b.bestReputation - a.bestReputation;
    if (Math.abs(repDiff) > 0.5) return repDiff;
    return a.entry.id.localeCompare(b.entry.id);
  });

  const summaries = new Map<string, ModelSummary>();
  const aliasIndex = new Map<string, ModelSummary>();

  for (const summary of sorted) {
    summaries.set(summary.entry.id, summary);
    indexModelSummary(aliasIndex, summary);
  }
  // Also index unhealthy summaries as lookup fallback if a session already chose one.
  for (const summary of allSummaries) {
    if (!summaries.has(summary.entry.id)) {
      indexModelSummary(aliasIndex, summary);
    }
  }

  const preferredDefault = settings.defaultModel.trim();
  const matchedPreferred = preferredDefault
    ? findModelSummary({ summaries, aliasIndex }, preferredDefault)?.entry.id
    : undefined;
  const defaultModel = matchedPreferred ?? sorted[0]?.entry.id;

  const models: ProviderModel[] = sorted.map((summary) => {
    const aliases =
      Array.isArray(summary.entry.aliases) && summary.entry.aliases.length > 0
        ? summary.entry.aliases.filter((alias) => alias !== summary.entry.id)
        : undefined;
    const description = formatModelDescription(summary);
    return {
      id: summary.entry.id,
      label: summary.entry.name?.trim() || humanizeModelId(summary.entry.id),
      ...(aliases && aliases.length > 0 ? { aliases } : {}),
      ...(description ? { description } : {}),
      ...(summary.entry.id === defaultModel ? { isDefault: true } : {}),
      ...(summary.contextWindow ? { contextWindowMaxTokens: summary.contextWindow } : {}),
      ...(summary.supportsReasoning
        ? {
            thinkingOptions: [...REASONING_THINKING_OPTIONS],
            defaultThinkingOptionId: "default",
          }
        : {}),
    };
  });

  return {
    models,
    defaultModel,
    summaries,
    aliasIndex,
    totalTextModels: allSummaries.length,
    healthyTextModels: healthySummaries.length,
  };
}

export function buildSessionControls(summary: ModelSummary | undefined): ProviderOptionControl[] {
  const peers = summary
    ? summary.healthyPeers.length > 0
      ? summary.healthyPeers
      : summary.allPeers
    : [];

  const peerChoices: Array<{ value: string; label: string; description?: string }> = [
    {
      value: "auto",
      label: "Auto (Best peer)",
      description: "Let Antseed router choose the best healthy provider",
    },
  ];

  const seenPeers = new Set<string>();
  for (const peer of peers.slice(0, 20)) {
    if (seenPeers.has(peer.peerId)) continue;
    seenPeers.add(peer.peerId);
    const shortId = peer.peerId.slice(0, 8);
    const name = peer.displayName?.trim() || shortId;
    const price =
      typeof peer.inputUsdPerMillion === "number" && typeof peer.outputUsdPerMillion === "number"
        ? `${formatUsdPerMillion(peer.inputUsdPerMillion)}/${formatUsdPerMillion(peer.outputUsdPerMillion)}`
        : undefined;
    const rep = peerReputation(peer);
    const descParts: string[] = [];
    if (price) descParts.push(`${price} per 1M`);
    if (rep > 0) descParts.push(`rep ${rep.toFixed(0)}`);
    descParts.push(shortId);
    peerChoices.push({
      value: peer.peerId,
      label: price ? `${name} (${price})` : name,
      description: descParts.join(" · "),
    });
  }

  return [
    {
      type: "select",
      key: "peer",
      label: "Provider / Peer",
      description: "Route through Antseed automatically or pin a specific seller provider",
      icon: "Network",
      defaultValue: "auto",
      choices: peerChoices,
    },
    {
      type: "select",
      key: "temperature",
      label: "Temperature",
      description: "Sampling randomness for responses",
      icon: "Thermometer",
      defaultValue: "default",
      choices: [...TEMPERATURE_CHOICES],
    },
  ];
}

export function estimateTurnCostUsd(
  summary: ModelSummary | undefined,
  peerId: string | undefined,
  promptTokens: number | undefined,
  completionTokens: number | undefined,
  cachedInputTokens: number | undefined,
): number | undefined {
  if (!summary || (promptTokens === undefined && completionTokens === undefined)) {
    return undefined;
  }
  const peer =
    (peerId ? summary.allPeers.find((p) => p.peerId === peerId) : undefined) ??
    summary.healthyPeers[0] ??
    summary.allPeers[0];
  if (!peer) return undefined;

  const inputPrice = peer.inputUsdPerMillion;
  const outputPrice = peer.outputUsdPerMillion;
  if (typeof inputPrice !== "number" || typeof outputPrice !== "number") {
    return undefined;
  }

  const cached = Math.min(cachedInputTokens ?? 0, promptTokens ?? 0);
  const uncachedInput = Math.max(0, (promptTokens ?? 0) - cached);
  const cachedPrice = typeof peer.cachedInputUsdPerMillion === "number" ? peer.cachedInputUsdPerMillion : inputPrice;

  const cost =
    (uncachedInput / 1_000_000) * inputPrice +
    (cached / 1_000_000) * cachedPrice +
    ((completionTokens ?? 0) / 1_000_000) * outputPrice;

  return Number.isFinite(cost) ? cost : undefined;
}

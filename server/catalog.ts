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

export const MANDATORY_REASONING_THINKING_OPTIONS: readonly ProviderThinkingOption[] =
  REASONING_THINKING_OPTIONS.filter((opt) => opt.id !== "none");

const MANDATORY_REASONING_PREFIXES = ["gemini-4-"] as const;

export function isMandatoryReasoningModel(modelId: string | undefined): boolean {
  const bare = (modelId ?? "").trim().toLowerCase().split("/").pop() ?? "";
  return bare.length > 0 && MANDATORY_REASONING_PREFIXES.some((prefix) => bare.startsWith(prefix));
}

export function thinkingOptionsForModel(
  modelId: string | undefined,
  supportsReasoning: boolean | undefined,
): ProviderThinkingOption[] {
  if (supportsReasoning === false) return [];
  if (isMandatoryReasoningModel(modelId)) {
    return [...MANDATORY_REASONING_THINKING_OPTIONS];
  }
  return [...REASONING_THINKING_OPTIONS];
}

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
  supportsReasoning: boolean | undefined;
  supportsImage: boolean | undefined;
  supportsTools: boolean | undefined;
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

const CHAT_TYPES = new Set(["text", "chat", "llm"]);
const NON_CHAT_TYPES = new Set([
  "image",
  "image-generation",
  "image_generation",
  "video",
  "video-generation",
  "video_generation",
  "audio",
  "speech",
  "tts",
  "stt",
  "asr",
  "embedding",
  "embeddings",
  "decision",
  "rerank",
  "moderation",
]);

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
  const byNormalized = catalog.aliasIndex.get(normalizeModelLookupKey(modelId));
  if (byNormalized) return byNormalized;
  const bare = lower.includes("/") ? lower.split("/").pop()! : undefined;
  if (bare) {
    return catalog.aliasIndex.get(bare) ?? catalog.aliasIndex.get(normalizeModelLookupKey(bare));
  }
  return undefined;
}

function isPeerChatCompatible(peer: AntseedPeerOffer): boolean {
  const peerType = peer.type?.trim().toLowerCase();
  if (peerType && (NON_CHAT_TYPES.has(peerType) || !CHAT_TYPES.has(peerType))) {
    return false;
  }
  const protos: string[] = [];
  if (typeof peer.protocol === "string" && peer.protocol.trim()) {
    protos.push(peer.protocol.trim().toLowerCase());
  }
  if (Array.isArray(peer.protocols)) {
    for (const p of peer.protocols) {
      if (typeof p === "string" && p.trim()) protos.push(p.trim().toLowerCase());
    }
  }
  if (protos.length > 0 && !protos.includes("openai-chat-completions")) {
    return false;
  }
  return true;
}

export function isChatCapableModel(entry: AntseedModelEntry): boolean {
  const normalizedType = entry.type?.trim().toLowerCase();
  if (normalizedType && (NON_CHAT_TYPES.has(normalizedType) || !CHAT_TYPES.has(normalizedType))) {
    return false;
  }
  if (Array.isArray(entry.supported_protocols) && entry.supported_protocols.length > 0) {
    const protos = entry.supported_protocols.map((p) => String(p).trim().toLowerCase());
    if (!protos.includes("openai-chat-completions")) {
      return false;
    }
  }
  const outputs = entry.architecture?.output_modalities;
  if (Array.isArray(outputs) && outputs.length > 0) {
    const outLower = outputs.map((m) => String(m).trim().toLowerCase());
    if (!outLower.includes("text") && !outLower.includes("chat")) {
      return false;
    }
  }
  if (Array.isArray(entry.peers) && entry.peers.length > 0) {
    if (!entry.peers.some(isPeerChatCompatible)) {
      return false;
    }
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

function positiveInt(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.trunc(value)
    : undefined;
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
    positiveInt(pinnedPeer?.capabilities?.contextWindow) ?? positiveInt(summary?.contextWindow);

  const peerOrModelMaxOut =
    positiveInt(pinnedPeer?.capabilities?.maxOutputTokens) ?? positiveInt(summary?.maxOutputTokens);

  let maxTokens: number | undefined;
  if (Number.isFinite(configuredMaxOutputTokens) && configuredMaxOutputTokens > 0) {
    maxTokens =
      peerOrModelMaxOut !== undefined
        ? Math.min(Math.trunc(configuredMaxOutputTokens), peerOrModelMaxOut)
        : Math.trunc(configuredMaxOutputTokens);
  }

  return { contextWindow, maxTokens };
}

function resolveTriStateCapability(
  entryVal: boolean | undefined,
  peerVals: readonly (boolean | undefined)[],
): boolean | undefined {
  if (typeof entryVal === "boolean") return entryVal;
  const known = peerVals.filter((v): v is boolean => typeof v === "boolean");
  if (known.length === 0) return undefined;
  return known.filter(Boolean).length * 2 >= known.length;
}

export function summarizeModel(entry: AntseedModelEntry): ModelSummary {
  const rawPeers = Array.isArray(entry.peers) ? entry.peers : [];
  const allPeers = rawPeers.filter(isPeerChatCompatible);
  const healthyPeers = allPeers
    .filter(isPeerHealthy)
    .sort((a, b) => {
      const repDiff = peerReputation(b) - peerReputation(a);
      if (Math.abs(repDiff) > 0.01) return repDiff;
      return (a.inputUsdPerMillion ?? Number.POSITIVE_INFINITY) - (b.inputUsdPerMillion ?? Number.POSITIVE_INFINITY);
    });

  const referencePeers = healthyPeers.length > 0 ? healthyPeers : allPeers;

  const supportsReasoning = resolveTriStateCapability(
    entry.capabilities?.reasoning,
    referencePeers.map((p) => p.capabilities?.reasoning),
  );

  const entryHasImage = Array.isArray(entry.architecture?.input_modalities)
    ? entry.architecture!.input_modalities.map((m) => m.toLowerCase()).includes("image")
    : undefined;
  const supportsImage = resolveTriStateCapability(
    entryHasImage,
    referencePeers.map((p) =>
      Array.isArray(p.capabilities?.inputs)
        ? p.capabilities!.inputs.map((m) => m.toLowerCase()).includes("image")
        : undefined,
    ),
  );

  const supportsTools = resolveTriStateCapability(
    entry.capabilities?.tool_use,
    referencePeers.map((p) => p.capabilities?.toolUse),
  );

  const peerContextMedian = lowerMedian(referencePeers.map((p) => p.capabilities?.contextWindow));
  const entryContext = positiveInt(entry.context_length);
  const contextWindow =
    peerContextMedian !== undefined && entryContext !== undefined
      ? Math.min(peerContextMedian, entryContext)
      : (peerContextMedian ?? entryContext);

  const peerMaxOutputMedian = lowerMedian(referencePeers.map((p) => p.capabilities?.maxOutputTokens));
  const entryMaxOutput = positiveInt(entry.max_output_tokens);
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
    const inPrice =
      typeof peer.inputUsdPerMillion === "number" &&
      Number.isFinite(peer.inputUsdPerMillion) &&
      peer.inputUsdPerMillion >= 0
        ? peer.inputUsdPerMillion
        : undefined;
    const outPrice =
      typeof peer.outputUsdPerMillion === "number" &&
      Number.isFinite(peer.outputUsdPerMillion) &&
      peer.outputUsdPerMillion >= 0
        ? peer.outputUsdPerMillion
        : undefined;

    if (inPrice !== undefined) {
      if (lowestInputUsdPerMillion === undefined || inPrice < lowestInputUsdPerMillion) {
        lowestInputUsdPerMillion = inPrice;
        lowestOutputUsdPerMillion = outPrice;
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
  const addKeyVariants = (raw: string, keys: Set<string>) => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    const low = trimmed.toLowerCase();
    keys.add(low);
    keys.add(normalizeModelLookupKey(trimmed));
    if (low.includes("/")) {
      const bare = low.split("/").pop()!;
      if (bare) {
        keys.add(bare);
        keys.add(normalizeModelLookupKey(bare));
      }
    }
  };

  const keys = new Set<string>();
  addKeyVariants(summary.entry.id, keys);
  for (const alias of summary.entry.aliases ?? []) {
    if (typeof alias === "string") addKeyVariants(alias, keys);
  }
  for (const peer of summary.allPeers) {
    if (peer.serviceId?.trim()) addKeyVariants(peer.serviceId, keys);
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
    const thinkingOptions =
      summary.supportsReasoning === true
        ? thinkingOptionsForModel(summary.entry.id, true)
        : undefined;
    return {
      id: summary.entry.id,
      label: summary.entry.name?.trim() || humanizeModelId(summary.entry.id),
      ...(aliases && aliases.length > 0 ? { aliases } : {}),
      ...(description ? { description } : {}),
      ...(summary.entry.id === defaultModel ? { isDefault: true } : {}),
      ...(summary.contextWindow ? { contextWindowMaxTokens: summary.contextWindow } : {}),
      ...(thinkingOptions && thinkingOptions.length > 0
        ? {
            thinkingOptions,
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
    if (peer.provider?.trim()) descParts.push(peer.provider.trim());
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
  if (
    typeof inputPrice !== "number" ||
    !Number.isFinite(inputPrice) ||
    typeof outputPrice !== "number" ||
    !Number.isFinite(outputPrice)
  ) {
    return undefined;
  }

  const cached = Math.min(cachedInputTokens ?? 0, promptTokens ?? 0);
  const uncachedInput = Math.max(0, (promptTokens ?? 0) - cached);
  const cachedPrice =
    typeof peer.cachedInputUsdPerMillion === "number" && Number.isFinite(peer.cachedInputUsdPerMillion)
      ? peer.cachedInputUsdPerMillion
      : inputPrice;

  const cost =
    (uncachedInput / 1_000_000) * inputPrice +
    (cached / 1_000_000) * cachedPrice +
    ((completionTokens ?? 0) / 1_000_000) * outputPrice;

  return Number.isFinite(cost) ? cost : undefined;
}

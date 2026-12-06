import {
  DEFAULT_ANTSEED_BASE_URL,
  type AntseedSettings,
} from "../shared/settings";
import {
  parseOpenAiChunkPayload,
  SseStreamParser,
  type StreamToolCallDelta,
  type StreamUsage,
} from "./stream-parser";

export interface AntseedPeerCapabilities {
  contextWindow?: number;
  maxOutputTokens?: number;
  inputs?: string[];
  outputs?: string[];
  reasoning?: boolean;
  toolUse?: boolean;
  structuredOutput?: boolean;
}

export interface AntseedPeerHealth {
  status?: string;
  checkedAt?: number;
  source?: string;
}

export interface AntseedPeerPerformance {
  requests?: number;
  successRate?: number;
  firstTokenMsP50?: number;
  tokensPerSecondP50?: number;
}

export interface AntseedPeerOffer {
  peerId: string;
  displayName?: string;
  provider?: string;
  serviceId?: string;
  protocol?: string;
  protocols?: string[];
  type?: string;
  capabilities?: AntseedPeerCapabilities;
  categories?: string[];
  reputationScore?: number;
  effectiveReputationScore?: number;
  onChainReputationScore?: number;
  inputUsdPerMillion?: number;
  outputUsdPerMillion?: number;
  cachedInputUsdPerMillion?: number;
  health?: AntseedPeerHealth;
  performance?: AntseedPeerPerformance;
}

export interface AntseedModelEntry {
  id: string;
  name?: string;
  aliases?: string[];
  type?: string;
  owned_by?: string;
  supported_protocols?: string[];
  context_length?: number;
  max_output_tokens?: number;
  architecture?: {
    input_modalities?: string[];
    output_modalities?: string[];
  };
  capabilities?: {
    reasoning?: boolean;
    tool_use?: boolean;
    structured_output?: boolean;
  };
  peers?: AntseedPeerOffer[];
}

export interface AntseedConnectionConfig {
  baseUrl: string;
  apiKey?: string;
}

export type ChatContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

export interface OpenAiToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

export interface OpenAiToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export type ChatMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string | ChatContentPart[] }
  | { role: "assistant"; content: string | null; tool_calls?: OpenAiToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

export interface ChatCompletionRequest {
  model: string;
  messages: ChatMessage[];
  tools?: readonly OpenAiToolDefinition[];
  reasoningEffort?: string;
  temperature?: number;
  maxTokens?: number;
  pinPeerId?: string;
}

export interface AntseedGatewayKeyInfo {
  isGateway: boolean;
  keyLabel?: string;
  workspaceName?: string;
}

export interface ChatStreamCallbacks {
  onDelta(snapshot: { content: string; reasoning: string }): void;
}

export interface ChatCompletionResult {
  content: string;
  reasoning: string;
  toolCalls: OpenAiToolCall[];
  model: string;
  usage?: StreamUsage;
  finishReason?: string;
  peerId?: string;
  freeTier?: boolean;
  elapsedMs: number;
}

export function normalizeBaseUrl(rawUrl: string | undefined): string {
  const trimmed = (rawUrl ?? "").trim();
  if (!trimmed) return DEFAULT_ANTSEED_BASE_URL;
  let normalized = trimmed.replace(/\/+$/, "");
  if (normalized.endsWith("/v1")) {
    normalized = normalized.slice(0, -3);
  }
  return normalized || DEFAULT_ANTSEED_BASE_URL;
}

export function validateBaseUrl(rawUrl: string): string {
  const normalized = normalizeBaseUrl(rawUrl);
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    throw new Error(`Invalid Antseed base URL: ${rawUrl}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Antseed base URL must use http:// or https:// (got ${parsed.protocol})`);
  }
  return normalized;
}

export function resolveConnectionConfig(
  settings: AntseedSettings,
  env?: Readonly<Record<string, string>>,
): AntseedConnectionConfig {
  const rawUrl = env?.ANTSEED_BASE_URL || settings.baseUrl || DEFAULT_ANTSEED_BASE_URL;
  const baseUrl = validateBaseUrl(rawUrl);
  const apiKey =
    (env?.ANTSEED_API_KEY ?? env?.ANTSEED_GATEWAY_KEY ?? settings.apiKey ?? "").trim() ||
    undefined;
  return { baseUrl, apiKey };
}

function buildHeaders(
  config: AntseedConnectionConfig,
  extra?: Record<string, string>,
): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/json",
    ...extra,
  };
  if (config.apiKey) {
    headers.Authorization = `Bearer ${config.apiKey}`;
  }
  return headers;
}

async function readErrorMessage(response: Response): Promise<string> {
  const statusLine = `HTTP ${response.status} ${response.statusText}`.trim();
  try {
    const bodyText = (await response.text()).trim();
    if (!bodyText) return statusLine;
    try {
      const parsed = JSON.parse(bodyText) as Record<string, unknown>;
      if (parsed.error && typeof parsed.error === "object") {
        const err = parsed.error as Record<string, unknown>;
        if (typeof err.message === "string" && err.message.trim()) {
          return `${statusLine}: ${err.message.trim()}`;
        }
      }
      if (typeof parsed.message === "string" && parsed.message.trim()) {
        return `${statusLine}: ${parsed.message.trim()}`;
      }
    } catch {
      // plain text body
    }
    return `${statusLine}: ${bodyText.slice(0, 300)}`;
  } catch {
    return statusLine;
  }
}

export async function fetchAntseedModels(
  config: AntseedConnectionConfig,
  signal?: AbortSignal,
): Promise<AntseedModelEntry[]> {
  const headers = buildHeaders(config);
  const tryUrls = [`${config.baseUrl}/v1/models?type=text`, `${config.baseUrl}/v1/models`];

  let lastError: Error | null = null;
  for (let i = 0; i < tryUrls.length; i += 1) {
    const url = tryUrls[i]!;
    const response = await fetch(url, {
      method: "GET",
      headers,
      signal: signal as RequestInit["signal"],
    });
    if (!response.ok) {
      const message = await readErrorMessage(response);
      lastError = new Error(message);
      if (i === 0 && (response.status === 400 || response.status === 404 || response.status === 422)) {
        continue;
      }
      throw lastError;
    }

    const payload = (await response.json()) as { data?: unknown };
    if (!payload || !Array.isArray(payload.data)) {
      throw new Error(`Unexpected response from ${url}: missing data array`);
    }
    return payload.data.filter(
      (item): item is AntseedModelEntry =>
        Boolean(item) && typeof item === "object" && typeof (item as { id?: unknown }).id === "string",
    );
  }

  throw lastError ?? new Error("Failed to fetch Antseed models");
}

export async function probeGatewayKeyInfo(
  config: AntseedConnectionConfig,
  signal?: AbortSignal,
): Promise<AntseedGatewayKeyInfo> {
  if (!config.apiKey) {
    return { isGateway: false };
  }
  try {
    const response = await fetch(`${config.baseUrl}/v1/key`, {
      method: "GET",
      headers: buildHeaders(config),
      signal: signal as RequestInit["signal"],
    });
    if (!response.ok) {
      return { isGateway: false };
    }
    const payload = (await response.json()) as Record<string, unknown>;
    if (!payload || typeof payload !== "object") {
      return { isGateway: true };
    }
    const keyObj =
      payload.key && typeof payload.key === "object"
        ? (payload.key as Record<string, unknown>)
        : payload;
    const wsObj =
      payload.workspace && typeof payload.workspace === "object"
        ? (payload.workspace as Record<string, unknown>)
        : undefined;
    const keyLabel =
      typeof keyObj.label === "string" && keyObj.label.trim()
        ? keyObj.label.trim()
        : typeof keyObj.name === "string" && keyObj.name.trim()
          ? keyObj.name.trim()
          : undefined;
    const workspaceName =
      typeof wsObj?.name === "string" && wsObj.name.trim()
        ? wsObj.name.trim()
        : typeof payload.workspaceName === "string" && payload.workspaceName.trim()
          ? payload.workspaceName.trim()
          : undefined;
    return { isGateway: true, keyLabel, workspaceName };
  } catch {
    return { isGateway: false };
  }
}

export function inferConnectionMode(
  config: AntseedConnectionConfig,
  keyInfo?: AntseedGatewayKeyInfo,
): "gateway" | "buyer_direct" | "unknown" {
  if (keyInfo?.isGateway) return "gateway";
  if (config.apiKey) return "gateway";
  try {
    const parsed = new URL(config.baseUrl);
    if (
      (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "::1") &&
      (parsed.port === "8377" || parsed.port === "")
    ) {
      return "buyer_direct";
    }
    if (parsed.port === "8379") {
      return "gateway";
    }
  } catch {
    // ignore
  }
  return "buyer_direct";
}

export async function fetchAntseedModelById(
  config: AntseedConnectionConfig,
  modelId: string,
  signal?: AbortSignal,
): Promise<AntseedModelEntry | null> {
  try {
    const url = `${config.baseUrl}/v1/models/${encodeURIComponent(modelId)}`;
    const response = await fetch(url, {
      method: "GET",
      headers: buildHeaders(config),
      signal: signal as RequestInit["signal"],
    });
    if (!response.ok) return null;
    const payload = (await response.json()) as Partial<AntseedModelEntry>;
    if (!payload || typeof payload !== "object" || typeof payload.id !== "string") {
      return null;
    }
    return payload as AntseedModelEntry;
  } catch {
    return null;
  }
}

function accumulateToolCalls(
  target: Map<number, { id: string; name: string; arguments: string }>,
  deltas: readonly StreamToolCallDelta[],
): void {
  for (const delta of deltas) {
    let existing = target.get(delta.index);
    if (!existing) {
      existing = { id: delta.id ?? `call_${delta.index}`, name: "", arguments: "" };
      target.set(delta.index, existing);
    }
    if (delta.id) existing.id = delta.id;
    if (delta.name) existing.name += delta.name;
    if (delta.argumentsDelta) existing.arguments += delta.argumentsDelta;
  }
}

function finalizeToolCalls(
  target: Map<number, { id: string; name: string; arguments: string }>,
): OpenAiToolCall[] {
  return [...target.entries()]
    .sort((a, b) => a[0] - b[0])
    .filter(([, call]) => call.name.length > 0)
    .map(([, call]) => ({
      id: call.id,
      type: "function" as const,
      function: {
        name: call.name,
        arguments: call.arguments || "{}",
      },
    }));
}

export async function streamChatCompletion(
  config: AntseedConnectionConfig,
  request: ChatCompletionRequest,
  callbacks: ChatStreamCallbacks,
  signal?: AbortSignal,
): Promise<ChatCompletionResult> {
  const startedAt = Date.now();
  const extraHeaders: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "text/event-stream, application/json",
  };
  if (request.pinPeerId && request.pinPeerId !== "auto") {
    extraHeaders["x-antseed-pin-peer"] = request.pinPeerId;
  }

  const body: Record<string, unknown> = {
    model: request.model,
    messages: request.messages,
    stream: true,
    stream_options: { include_usage: true },
  };
  if (request.tools && request.tools.length > 0) {
    body.tools = request.tools;
  }
  if (request.reasoningEffort && request.reasoningEffort !== "default") {
    body.reasoning_effort = request.reasoningEffort;
  }
  if (typeof request.temperature === "number" && Number.isFinite(request.temperature)) {
    body.temperature = request.temperature;
  }
  if (typeof request.maxTokens === "number" && Number.isFinite(request.maxTokens) && request.maxTokens > 0) {
    body.max_tokens = Math.trunc(request.maxTokens);
  }

  const response = await fetch(`${config.baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: buildHeaders(config, extraHeaders),
    body: JSON.stringify(body),
    signal: signal as RequestInit["signal"],
  });

  if (!response.ok) {
    throw new Error(await readErrorMessage(response));
  }

  const peerIdHeader =
    response.headers.get("x-antseed-seller-peer") ??
    response.headers.get("x-antseed-peer-id") ??
    response.headers.get("x-antseed-peer") ??
    undefined;
  const freeTierHeader = response.headers.get("x-antseed-free-tier");
  const freeTier = freeTierHeader === "true" || freeTierHeader === "1" ? true : undefined;

  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  const toolCallMap = new Map<number, { id: string; name: string; arguments: string }>();

  if (contentType.includes("application/json") && !contentType.includes("text/event-stream")) {
    const rawText = await response.text();
    const update = parseOpenAiChunkPayload(rawText);
    if (update.errorMessage) {
      throw new Error(update.errorMessage);
    }
    if (update.toolCallDeltas) {
      accumulateToolCalls(toolCallMap, update.toolCallDeltas);
    }
    const content = update.contentDelta ?? "";
    const reasoning = update.reasoningDelta ?? "";
    callbacks.onDelta({ content, reasoning });
    return {
      content,
      reasoning,
      toolCalls: finalizeToolCalls(toolCallMap),
      model: update.model ?? request.model,
      usage: update.usage,
      finishReason: update.finishReason,
      peerId:
        peerIdHeader ??
        (request.pinPeerId && request.pinPeerId !== "auto" ? request.pinPeerId : undefined),
      freeTier,
      elapsedMs: Date.now() - startedAt,
    };
  }

  if (!response.body) {
    throw new Error("Antseed returned an empty response body");
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  const parser = new SseStreamParser();

  let content = "";
  let reasoning = "";
  let resolvedModel = request.model;
  let usage: StreamUsage | undefined;
  let finishReason: string | undefined;
  let lastEmitAt = 0;

  const applyUpdates = (updates: ReturnType<SseStreamParser["push"]>, forceFlush = false) => {
    let changed = false;
    for (const update of updates) {
      if (update.errorMessage) {
        throw new Error(update.errorMessage);
      }
      if (update.model) resolvedModel = update.model;
      if (update.usage) usage = update.usage;
      if (update.finishReason) finishReason = update.finishReason;
      if (update.contentDelta) {
        content += update.contentDelta;
        changed = true;
      }
      if (update.reasoningDelta) {
        reasoning += update.reasoningDelta;
        changed = true;
      }
      if (update.toolCallDeltas) {
        accumulateToolCalls(toolCallMap, update.toolCallDeltas);
      }
    }
    if (changed) {
      const now = Date.now();
      if (forceFlush || now - lastEmitAt >= 50) {
        lastEmitAt = now;
        callbacks.onDelta({ content, reasoning });
      }
    }
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      const chunkText = decoder.decode(value, { stream: true });
      applyUpdates(parser.push(chunkText));
    }
    const tail = decoder.decode();
    if (tail) {
      applyUpdates(parser.push(tail));
    }
    applyUpdates(parser.finish(), true);
  } finally {
    reader.releaseLock();
  }

  callbacks.onDelta({ content, reasoning });

  return {
    content,
    reasoning,
    toolCalls: finalizeToolCalls(toolCallMap),
    model: resolvedModel,
    usage,
    finishReason,
    peerId:
      peerIdHeader ??
      (request.pinPeerId && request.pinPeerId !== "auto" ? request.pinPeerId : undefined),
    freeTier,
    elapsedMs: Date.now() - startedAt,
  };
}

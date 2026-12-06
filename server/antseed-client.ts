import { randomUUID } from "node:crypto";
import {
  DEFAULT_ANTSEED_BASE_URL,
  type AntseedSettings,
} from "../shared/settings";
import {
  EncryptedReasoningFilter,
  parseOpenAiChunkPayload,
  SseStreamParser,
  stripEncryptedReasoningSentinel,
  type ReasoningDetail,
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
  extra_content?: Record<string, unknown>;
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
  | {
      role: "assistant";
      content: string | null;
      tool_calls?: OpenAiToolCall[];
      reasoning_content?: string;
      reasoning_details?: ReasoningDetail[];
    }
  | { role: "tool"; tool_call_id: string; content: string };

export interface ChatCompletionRequest {
  model: string;
  messages: ChatMessage[];
  tools?: readonly OpenAiToolDefinition[];
  reasoningEffort?: string;
  temperature?: number;
  maxTokens?: number;
  maxTokensParam?: "max_tokens" | "max_completion_tokens";
  includeStreamOptions?: boolean;
  pinPeerId?: string;
}

export interface AntseedGatewayKeyInfo {
  isGateway: boolean;
  authStatus: "valid" | "invalid" | "not_gateway" | "unknown";
  authError?: string;
  keyLabel?: string;
  workspaceName?: string;
}

export interface ChatStreamCallbacks {
  onDelta(snapshot: { content: string; reasoning: string }): void;
}

export interface ChatCompletionResult {
  content: string;
  reasoning: string;
  reasoningDetails: ReasoningDetail[];
  toolCalls: OpenAiToolCall[];
  model: string;
  usage?: StreamUsage;
  finishReason?: string;
  peerId?: string;
  freeTier?: boolean;
  elapsedMs: number;
}

export class AntseedHttpError extends Error {
  readonly status: number;
  readonly errorCode?: string;
  readonly errorType?: string;
  readonly bodyText: string;

  constructor(
    message: string,
    opts: { status: number; errorCode?: string; errorType?: string; bodyText?: string },
  ) {
    super(message);
    this.name = "AntseedHttpError";
    this.status = opts.status;
    this.errorCode = opts.errorCode;
    this.errorType = opts.errorType;
    this.bodyText = opts.bodyText ?? "";
  }
}

export function normalizeBaseUrl(rawUrl: string | undefined): string {
  const trimmed = (rawUrl ?? "").trim();
  if (!trimmed) return DEFAULT_ANTSEED_BASE_URL;
  let normalized = trimmed.replace(/\/+$/, "");
  for (const suffix of ["/v1/chat/completions", "/v1/models", "/v1"]) {
    if (normalized.toLowerCase().endsWith(suffix)) {
      normalized = normalized.slice(0, -suffix.length);
      break;
    }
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
  const rawUrl = env?.ANTSEED_BASE_URL?.trim() || settings.baseUrl.trim() || DEFAULT_ANTSEED_BASE_URL;
  const baseUrl = validateBaseUrl(rawUrl);
  const apiKey =
    env?.ANTSEED_API_KEY?.trim() ||
    env?.ANTSEED_GATEWAY_KEY?.trim() ||
    settings.apiKey.trim() ||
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

async function readHttpError(response: Response): Promise<AntseedHttpError> {
  const statusLine = `HTTP ${response.status} ${response.statusText}`.trim();
  let bodyText = "";
  let errorCode: string | undefined;
  let errorType: string | undefined;
  let detail = "";
  try {
    bodyText = (await response.text()).trim();
    if (bodyText) {
      try {
        const parsed = JSON.parse(bodyText) as Record<string, unknown>;
        if (typeof parsed.error === "string" && parsed.error.trim()) {
          detail = parsed.error.trim();
        } else if (parsed.error && typeof parsed.error === "object") {
          const err = parsed.error as Record<string, unknown>;
          if (typeof err.message === "string" && err.message.trim()) {
            detail = err.message.trim();
          }
          if (typeof err.code === "string" && err.code.trim()) {
            errorCode = err.code.trim();
          }
          if (typeof err.type === "string" && err.type.trim()) {
            errorType = err.type.trim();
          }
        }
        if (!detail && typeof parsed.message === "string" && parsed.message.trim()) {
          detail = parsed.message.trim();
        }
      } catch {
        detail = bodyText.slice(0, 300);
      }
      if (!detail) {
        detail = bodyText.slice(0, 300);
      }
    }
  } catch {
    // ignore body read failures
  }
  const message = detail ? `${statusLine}: ${detail}` : statusLine;
  return new AntseedHttpError(message, {
    status: response.status,
    errorCode,
    errorType,
    bodyText,
  });
}

async function parseJsonPayload<T>(response: Response, url: string): Promise<T> {
  const raw = await response.text();
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new Error(`Invalid JSON response from ${url}: ${raw.trim().slice(0, 160)}`);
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
      const err = await readHttpError(response);
      lastError = err;
      if (i === 0 && (response.status === 400 || response.status === 404 || response.status === 422)) {
        continue;
      }
      throw err;
    }

    const payload = await parseJsonPayload<{ data?: unknown }>(response, url);
    if (!payload || !Array.isArray(payload.data)) {
      throw new Error(`Unexpected response from ${url}: missing data array`);
    }
    const filtered = payload.data.filter(
      (item): item is AntseedModelEntry =>
        Boolean(item) && typeof item === "object" && typeof (item as { id?: unknown }).id === "string",
    );
    if (i === 0 && filtered.length === 0) {
      continue;
    }
    return filtered;
  }

  throw lastError ?? new Error("Failed to fetch Antseed models");
}

export async function probeGatewayKeyInfo(
  config: AntseedConnectionConfig,
  signal?: AbortSignal,
): Promise<AntseedGatewayKeyInfo> {
  if (!config.apiKey) {
    return { isGateway: false, authStatus: "not_gateway" };
  }
  try {
    const response = await fetch(`${config.baseUrl}/v1/key`, {
      method: "GET",
      headers: buildHeaders(config),
      signal: signal as RequestInit["signal"],
    });
    if (response.status === 401 || response.status === 403) {
      const err = await readHttpError(response);
      return {
        isGateway: true,
        authStatus: "invalid",
        authError: err.message,
      };
    }
    if (response.status === 404) {
      return { isGateway: false, authStatus: "not_gateway" };
    }
    if (!response.ok) {
      return { isGateway: false, authStatus: "unknown" };
    }
    const payload = await parseJsonPayload<Record<string, unknown>>(response, `${config.baseUrl}/v1/key`);
    if (!payload || typeof payload !== "object") {
      return { isGateway: true, authStatus: "valid" };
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
    return { isGateway: true, authStatus: "valid", keyLabel, workspaceName };
  } catch {
    return { isGateway: false, authStatus: "unknown" };
  }
}

export function inferConnectionMode(
  config: AntseedConnectionConfig,
  keyInfo?: AntseedGatewayKeyInfo,
): "gateway" | "buyer_direct" | "unknown" {
  if (keyInfo?.isGateway) return "gateway";
  try {
    const parsed = new URL(config.baseUrl);
    const isLoopback =
      parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "::1";
    if (isLoopback && parsed.port === "8377") {
      return "buyer_direct";
    }
    if (parsed.port === "8379") {
      return "gateway";
    }
  } catch {
    // ignore
  }
  if (keyInfo?.authStatus === "not_gateway") {
    return "buyer_direct";
  }
  if (config.apiKey) return "gateway";
  return "buyer_direct";
}

export async function fetchAntseedModelById(
  config: AntseedConnectionConfig,
  modelId: string,
  signal?: AbortSignal,
): Promise<AntseedModelEntry | null> {
  try {
    const encodedPath = modelId
      .split("/")
      .map((segment) => encodeURIComponent(segment))
      .join("/");
    const url = `${config.baseUrl}/v1/models/${encodedPath}`;
    const response = await fetch(url, {
      method: "GET",
      headers: buildHeaders(config),
      signal: signal as RequestInit["signal"],
    });
    if (!response.ok) return null;
    const payload = await parseJsonPayload<Partial<AntseedModelEntry>>(response, url);
    if (!payload || typeof payload !== "object" || typeof payload.id !== "string") {
      return null;
    }
    return payload as AntseedModelEntry;
  } catch {
    return null;
  }
}

interface AccumulatedToolCall {
  id: string;
  hasExplicitId: boolean;
  name: string;
  arguments: string;
  extraContent?: Record<string, unknown>;
}

function accumulateToolCalls(
  target: Map<number, AccumulatedToolCall>,
  deltas: readonly StreamToolCallDelta[],
): void {
  for (const delta of deltas) {
    let slotIndex = delta.index;
    let existing = target.get(slotIndex);

    // If a provider omits `index` across separate tool calls with distinct IDs, allocate a new slot.
    if (
      existing &&
      !delta.hasExplicitIndex &&
      delta.id &&
      existing.hasExplicitId &&
      existing.id !== delta.id
    ) {
      slotIndex = target.size;
      while (target.has(slotIndex)) slotIndex += 1;
      existing = undefined;
    }

    if (!existing) {
      existing = {
        id: delta.id ?? `call_${randomUUID().slice(0, 8)}`,
        hasExplicitId: Boolean(delta.id),
        name: "",
        arguments: "",
      };
      target.set(slotIndex, existing);
    }
    if (delta.id && !existing.hasExplicitId) {
      existing.id = delta.id;
      existing.hasExplicitId = true;
    }
    if (delta.name) {
      // Guard against providers repeating the full function name on subsequent chunks.
      if (!existing.name) {
        existing.name = delta.name;
      } else if (delta.name !== existing.name) {
        existing.name += delta.name;
      }
    }
    if (delta.argumentsDelta) existing.arguments += delta.argumentsDelta;
    if (delta.extraContent) {
      existing.extraContent = { ...(existing.extraContent ?? {}), ...delta.extraContent };
    }
  }
}

function finalizeToolCalls(target: Map<number, AccumulatedToolCall>): OpenAiToolCall[] {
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
      ...(call.extraContent ? { extra_content: call.extraContent } : {}),
    }));
}

function mergeReasoningDetails(
  target: ReasoningDetail[],
  incoming: readonly ReasoningDetail[],
): void {
  for (const item of incoming) {
    const match = target.find(
      (existing) =>
        existing.type === item.type &&
        (item.index !== undefined ? existing.index === item.index : existing.id === item.id && item.id !== undefined),
    );
    if (!match) {
      target.push({ ...item });
      continue;
    }
    if (typeof item.text === "string") {
      match.text = typeof match.text === "string" ? match.text + item.text : item.text;
    }
    if (typeof item.summary === "string") {
      match.summary = typeof match.summary === "string" ? match.summary + item.summary : item.summary;
    }
    if (typeof item.data === "string" && item.data.length > 0) {
      // Encrypted blobs arrive complete or as replacement payloads; keep the latest non-empty blob.
      match.data = item.data;
    }
    if (typeof item.signature === "string" && item.signature.length > 0) {
      match.signature = item.signature;
    }
    if (typeof item.id === "string" && item.id.length > 0 && !match.id) {
      match.id = item.id;
    }
    if (typeof item.format === "string" && item.format.length > 0 && !match.format) {
      match.format = item.format;
    }
  }
}

function extractReadableTextFromReasoningDetails(details: readonly ReasoningDetail[]): string {
  const parts: string[] = [];
  for (const detail of details) {
    if (typeof detail.summary === "string" && detail.summary.trim()) {
      parts.push(detail.summary);
    } else if (typeof detail.text === "string" && detail.text.trim()) {
      parts.push(detail.text);
    }
  }
  return parts.join("\n\n");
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
  };
  if (request.includeStreamOptions !== false) {
    body.stream_options = { include_usage: true };
  }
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
    const paramName = request.maxTokensParam ?? "max_tokens";
    body[paramName] = Math.trunc(request.maxTokens);
  }

  const response = await fetch(`${config.baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: buildHeaders(config, extraHeaders),
    body: JSON.stringify(body),
    signal: signal as RequestInit["signal"],
  });

  if (!response.ok) {
    throw await readHttpError(response);
  }

  const peerIdHeader =
    response.headers.get("x-antseed-seller-peer") ??
    response.headers.get("x-antseed-peer-id") ??
    response.headers.get("x-antseed-peer") ??
    undefined;
  const freeTierHeader = response.headers.get("x-antseed-free-tier");
  const freeTier = freeTierHeader === "true" || freeTierHeader === "1" ? true : undefined;

  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  const toolCallMap = new Map<number, AccumulatedToolCall>();
  const reasoningDetails: ReasoningDetail[] = [];

  if (contentType.includes("application/json") && !contentType.includes("text/event-stream")) {
    const rawText = await response.text();
    const update = parseOpenAiChunkPayload(rawText);
    if (update.errorMessage) {
      throw new Error(update.errorMessage);
    }
    if (update.toolCallDeltas) {
      accumulateToolCalls(toolCallMap, update.toolCallDeltas);
    }
    if (update.reasoningDetails) {
      mergeReasoningDetails(reasoningDetails, update.reasoningDetails);
    }
    const content = update.contentDelta ?? "";
    const rawReasoning = update.reasoningDelta ? stripEncryptedReasoningSentinel(update.reasoningDelta) : "";
    const reasoning = rawReasoning || extractReadableTextFromReasoningDetails(reasoningDetails);
    const toolCalls = finalizeToolCalls(toolCallMap);
    if (!content && !reasoning && toolCalls.length === 0 && !update.finishReason) {
      throw new Error("Antseed returned an empty response");
    }
    callbacks.onDelta({ content, reasoning });
    return {
      content,
      reasoning,
      reasoningDetails,
      toolCalls,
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
  const reasoningFilter = new EncryptedReasoningFilter();

  let content = "";
  let reasoning = "";
  let sawRawReasoning = false;
  let sawAnyChunk = false;
  let resolvedModel = request.model;
  let usage: StreamUsage | undefined;
  let finishReason: string | undefined;
  let lastEmitAt = 0;
  let reachedEof = false;

  const applyUpdates = (updates: ReturnType<SseStreamParser["push"]>, forceFlush = false) => {
    let changed = false;
    for (const update of updates) {
      if (Object.keys(update).length > 0) {
        sawAnyChunk = true;
      }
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
        sawRawReasoning = true;
        const cleanDelta = reasoningFilter.push(update.reasoningDelta);
        if (cleanDelta) {
          reasoning += cleanDelta;
          changed = true;
        }
      }
      if (update.reasoningDetails) {
        mergeReasoningDetails(reasoningDetails, update.reasoningDetails);
        if (!sawRawReasoning) {
          const fallback = extractReadableTextFromReasoningDetails(reasoningDetails);
          if (fallback && fallback !== reasoning) {
            reasoning = fallback;
            changed = true;
          }
        }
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
      if (done) {
        reachedEof = true;
        break;
      }
      const chunkText = decoder.decode(value, { stream: true });
      applyUpdates(parser.push(chunkText));
    }
    const tail = decoder.decode();
    if (tail) {
      applyUpdates(parser.push(tail));
    }
    applyUpdates(parser.finish(), true);
    const reasoningTail = reasoningFilter.finish();
    if (reasoningTail) {
      reasoning += reasoningTail;
    }
  } finally {
    if (!reachedEof) {
      await reader.cancel().catch(() => {});
    }
    reader.releaseLock();
  }

  reasoning = stripEncryptedReasoningSentinel(reasoning).trimEnd();
  if (!reasoning && reasoningDetails.length > 0) {
    reasoning = extractReadableTextFromReasoningDetails(reasoningDetails);
  }

  const toolCalls = finalizeToolCalls(toolCallMap);
  if (!content && !reasoning && toolCalls.length === 0 && !finishReason && !sawAnyChunk) {
    throw new Error("Antseed stream closed without returning any response data");
  }

  callbacks.onDelta({ content, reasoning });

  return {
    content,
    reasoning,
    reasoningDetails,
    toolCalls,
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

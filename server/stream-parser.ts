export const ENCRYPTED_REASONING_PREFIX = "__ENCRYPTED_REASONING__";

export interface StreamUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  cachedInputTokens?: number;
}

export interface ReasoningDetail {
  type: string;
  id?: string;
  index?: number;
  format?: string;
  text?: string;
  summary?: string;
  data?: string;
  signature?: string;
  [key: string]: unknown;
}

export interface StreamToolCallDelta {
  index: number;
  hasExplicitIndex: boolean;
  id?: string;
  name?: string;
  argumentsDelta?: string;
  extraContent?: Record<string, unknown>;
}

export interface StreamChunkUpdate {
  contentDelta?: string;
  reasoningDelta?: string;
  reasoningDetails?: ReasoningDetail[];
  toolCallDeltas?: StreamToolCallDelta[];
  model?: string;
  finishReason?: string;
  usage?: StreamUsage;
  errorMessage?: string;
  done?: boolean;
}

/**
 * Strip Antseed/relay's `__ENCRYPTED_REASONING__` sentinel block (whether leading or
 * appended after plaintext summary text) without altering genuine plaintext reasoning.
 */
export function stripEncryptedReasoningSentinel(text: string): string {
  const idx = text.indexOf(ENCRYPTED_REASONING_PREFIX);
  if (idx === -1) return text;
  return text.slice(0, idx).trimEnd();
}

/**
 * Streaming-safe filter for `__ENCRYPTED_REASONING__` sentinel blocks.
 * Buffers trailing characters that match a prefix of `__ENCRYPTED_REASONING__` across
 * SSE chunk boundaries so partial sentinels never flicker into thinking bubbles, and
 * suppresses all ciphertext once the sentinel begins.
 */
export class EncryptedReasoningFilter {
  private pending = "";
  private suppressed = false;

  push(chunk: string): string {
    if (!chunk || this.suppressed) return "";
    const combined = this.pending + chunk;
    const hit = combined.indexOf(ENCRYPTED_REASONING_PREFIX);
    if (hit !== -1) {
      this.suppressed = true;
      this.pending = "";
      return combined.slice(0, hit).trimEnd();
    }

    // Hold back the longest suffix of `combined` that is a proper prefix of the sentinel.
    const maxHold = Math.min(combined.length, ENCRYPTED_REASONING_PREFIX.length - 1);
    let holdLen = 0;
    for (let len = maxHold; len >= 1; len -= 1) {
      if (combined.endsWith(ENCRYPTED_REASONING_PREFIX.slice(0, len))) {
        holdLen = len;
        break;
      }
    }

    this.pending = holdLen > 0 ? combined.slice(combined.length - holdLen) : "";
    return holdLen > 0 ? combined.slice(0, combined.length - holdLen) : combined;
  }

  finish(): string {
    if (this.suppressed) {
      this.pending = "";
      return "";
    }
    const tail = this.pending;
    this.pending = "";
    return tail;
  }

  get sawSentinel(): boolean {
    return this.suppressed;
  }
}

function extractTextFromDeltaValue(value: unknown): string | undefined {
  if (typeof value === "string") {
    return value.length > 0 ? value : undefined;
  }
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const part of value) {
      if (typeof part === "string" && part.length > 0) {
        parts.push(part);
      } else if (part && typeof part === "object") {
        const record = part as Record<string, unknown>;
        if (typeof record.text === "string" && record.text.length > 0) {
          parts.push(record.text);
        }
      }
    }
    const joined = parts.join("");
    return joined.length > 0 ? joined : undefined;
  }
  return undefined;
}

function parseReasoningDetails(raw: unknown): ReasoningDetail[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const details: ReasoningDetail[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    if (typeof record.type !== "string" || !record.type.trim()) continue;
    details.push({ ...record, type: record.type });
  }
  return details.length > 0 ? details : undefined;
}

function extractExtraContent(record: Record<string, unknown>): Record<string, unknown> | undefined {
  if (record.extra_content && typeof record.extra_content === "object" && !Array.isArray(record.extra_content)) {
    return { ...(record.extra_content as Record<string, unknown>) };
  }
  if (typeof record.thought_signature === "string" && record.thought_signature.trim()) {
    return { google: { thought_signature: record.thought_signature } };
  }
  const fn =
    record.function && typeof record.function === "object"
      ? (record.function as Record<string, unknown>)
      : null;
  if (fn && typeof fn.thought_signature === "string" && fn.thought_signature.trim()) {
    return { google: { thought_signature: fn.thought_signature } };
  }
  return undefined;
}

function parseToolCallDeltas(raw: unknown): StreamToolCallDelta[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const result: StreamToolCallDelta[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const hasExplicitIndex = typeof record.index === "number" && Number.isFinite(record.index);
    const index = hasExplicitIndex ? (record.index as number) : i;
    const id = typeof record.id === "string" && record.id.length > 0 ? record.id : undefined;
    const fn =
      record.function && typeof record.function === "object"
        ? (record.function as Record<string, unknown>)
        : null;
    const name = fn && typeof fn.name === "string" && fn.name.length > 0 ? fn.name : undefined;
    const argumentsDelta =
      fn && typeof fn.arguments === "string" && fn.arguments.length > 0 ? fn.arguments : undefined;
    const extraContent = extractExtraContent(record);
    if (
      id !== undefined ||
      name !== undefined ||
      argumentsDelta !== undefined ||
      extraContent !== undefined
    ) {
      result.push({ index, hasExplicitIndex, id, name, argumentsDelta, extraContent });
    }
  }
  return result.length > 0 ? result : undefined;
}

function parseUsage(raw: unknown): StreamUsage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const usage = raw as Record<string, unknown>;
  const promptTokens = typeof usage.prompt_tokens === "number" ? usage.prompt_tokens : undefined;
  const completionTokens =
    typeof usage.completion_tokens === "number" ? usage.completion_tokens : undefined;
  const totalTokens = typeof usage.total_tokens === "number" ? usage.total_tokens : undefined;

  let cachedInputTokens: number | undefined;
  if (usage.prompt_tokens_details && typeof usage.prompt_tokens_details === "object") {
    const details = usage.prompt_tokens_details as Record<string, unknown>;
    if (typeof details.cached_tokens === "number") {
      cachedInputTokens = details.cached_tokens;
    }
  }
  if (cachedInputTokens === undefined && typeof usage.cached_input_tokens === "number") {
    cachedInputTokens = usage.cached_input_tokens;
  }
  if (cachedInputTokens === undefined && typeof usage.cache_read_input_tokens === "number") {
    cachedInputTokens = usage.cache_read_input_tokens;
  }

  if (
    promptTokens === undefined &&
    completionTokens === undefined &&
    totalTokens === undefined &&
    cachedInputTokens === undefined
  ) {
    return undefined;
  }
  return { promptTokens, completionTokens, totalTokens, cachedInputTokens };
}

export function parseOpenAiChunkPayload(rawJson: string, sseEvent?: string): StreamChunkUpdate {
  const trimmed = rawJson.trim();
  if (!trimmed) return {};
  if (trimmed === "[DONE]") return { done: true };

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    if (sseEvent === "error") {
      return { errorMessage: trimmed.slice(0, 500) };
    }
    return {};
  }
  if (!parsed || typeof parsed !== "object") return {};
  const obj = parsed as Record<string, unknown>;

  if (typeof obj.error === "string" && obj.error.trim()) {
    return { errorMessage: obj.error.trim() };
  }
  if (obj.error && typeof obj.error === "object") {
    const errObj = obj.error as Record<string, unknown>;
    const msg = typeof errObj.message === "string" ? errObj.message : JSON.stringify(obj.error);
    return { errorMessage: msg };
  }
  if (sseEvent === "error" && typeof obj.message === "string" && obj.message.trim()) {
    return { errorMessage: obj.message.trim() };
  }

  const update: StreamChunkUpdate = {};
  if (typeof obj.model === "string" && obj.model.length > 0) {
    update.model = obj.model;
  }

  const usage = parseUsage(obj.usage);
  if (usage) {
    update.usage = usage;
  }

  if (Array.isArray(obj.choices) && obj.choices.length > 0) {
    const first = obj.choices[0];
    if (first && typeof first === "object") {
      const choice = first as Record<string, unknown>;
      if (typeof choice.finish_reason === "string" && choice.finish_reason.length > 0) {
        update.finishReason = choice.finish_reason;
      }

      const delta =
        choice.delta && typeof choice.delta === "object"
          ? (choice.delta as Record<string, unknown>)
          : choice.message && typeof choice.message === "object"
            ? (choice.message as Record<string, unknown>)
            : null;

      if (delta) {
        const content = extractTextFromDeltaValue(delta.content);
        if (content) update.contentDelta = content;

        const reasoning =
          extractTextFromDeltaValue(delta.reasoning_content) ??
          extractTextFromDeltaValue(delta.reasoning) ??
          extractTextFromDeltaValue(delta.thinking);
        if (reasoning) update.reasoningDelta = reasoning;

        const reasoningDetails = parseReasoningDetails(delta.reasoning_details);
        if (reasoningDetails) update.reasoningDetails = reasoningDetails;

        const toolCallDeltas = parseToolCallDeltas(delta.tool_calls);
        if (toolCallDeltas) update.toolCallDeltas = toolCallDeltas;
      }
    }
  }

  return update;
}

/**
 * Incremental Server-Sent Events (SSE) parser for OpenAI-compatible chat streams.
 */
export class SseStreamParser {
  private buffer = "";
  private dataLines: string[] = [];
  private currentEvent: string | undefined;

  push(chunk: string): StreamChunkUpdate[] {
    this.buffer += chunk;
    const updates: StreamChunkUpdate[] = [];
    const lines = this.buffer.split(/\r?\n/);
    this.buffer = lines.pop() ?? "";

    for (const line of lines) {
      if (line === "") {
        this.flushEvent(updates);
        continue;
      }
      if (line.startsWith(":")) {
        continue;
      }
      if (line.startsWith("event:")) {
        this.currentEvent = line.slice(6).trim().toLowerCase() || undefined;
        continue;
      }
      if (line.startsWith("data:")) {
        const value = line.slice(5);
        this.dataLines.push(value.startsWith(" ") ? value.slice(1) : value);
      }
    }
    return updates;
  }

  finish(): StreamChunkUpdate[] {
    const updates: StreamChunkUpdate[] = [];
    if (this.buffer.length > 0) {
      const line = this.buffer;
      this.buffer = "";
      if (line.startsWith("event:")) {
        this.currentEvent = line.slice(6).trim().toLowerCase() || undefined;
      } else if (line.startsWith("data:")) {
        const value = line.slice(5);
        this.dataLines.push(value.startsWith(" ") ? value.slice(1) : value);
      }
    }
    this.flushEvent(updates);
    return updates;
  }

  private flushEvent(updates: StreamChunkUpdate[]): void {
    const eventName = this.currentEvent;
    this.currentEvent = undefined;
    if (this.dataLines.length === 0) return;
    const payload = this.dataLines.join("\n");
    this.dataLines = [];
    const update = parseOpenAiChunkPayload(payload, eventName);
    if (Object.keys(update).length > 0) {
      updates.push(update);
    }
  }
}

export interface StreamUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  cachedInputTokens?: number;
}

export interface StreamToolCallDelta {
  index: number;
  id?: string;
  name?: string;
  argumentsDelta?: string;
}

export interface StreamChunkUpdate {
  contentDelta?: string;
  reasoningDelta?: string;
  toolCallDeltas?: StreamToolCallDelta[];
  model?: string;
  finishReason?: string;
  usage?: StreamUsage;
  errorMessage?: string;
  done?: boolean;
}

function extractTextFromDeltaValue(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const part of value) {
      if (typeof part === "string") {
        parts.push(part);
      } else if (part && typeof part === "object") {
        const record = part as Record<string, unknown>;
        if (typeof record.text === "string") {
          parts.push(record.text);
        }
      }
    }
    return parts.length > 0 ? parts.join("") : undefined;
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
    const index = typeof record.index === "number" ? record.index : i;
    const id = typeof record.id === "string" && record.id.length > 0 ? record.id : undefined;
    const fn =
      record.function && typeof record.function === "object"
        ? (record.function as Record<string, unknown>)
        : null;
    const name = fn && typeof fn.name === "string" && fn.name.length > 0 ? fn.name : undefined;
    const argumentsDelta =
      fn && typeof fn.arguments === "string" && fn.arguments.length > 0 ? fn.arguments : undefined;
    if (id !== undefined || name !== undefined || argumentsDelta !== undefined) {
      result.push({ index, id, name, argumentsDelta });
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
  } else if (typeof usage.cached_input_tokens === "number") {
    cachedInputTokens = usage.cached_input_tokens;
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

export function parseOpenAiChunkPayload(rawJson: string): StreamChunkUpdate {
  const trimmed = rawJson.trim();
  if (!trimmed) return {};
  if (trimmed === "[DONE]") return { done: true };

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== "object") return {};
  const obj = parsed as Record<string, unknown>;

  if (obj.error && typeof obj.error === "object") {
    const errObj = obj.error as Record<string, unknown>;
    const msg = typeof errObj.message === "string" ? errObj.message : JSON.stringify(obj.error);
    return { errorMessage: msg };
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
      if (line.startsWith("data:")) {
        const value = line.slice(5);
        this.dataLines.push(value.startsWith(" ") ? value.slice(1) : value);
      }
    }
    this.flushEvent(updates);
    return updates;
  }

  private flushEvent(updates: StreamChunkUpdate[]): void {
    if (this.dataLines.length === 0) return;
    const payload = this.dataLines.join("\n");
    this.dataLines = [];
    const update = parseOpenAiChunkPayload(payload);
    if (Object.keys(update).length > 0) {
      updates.push(update);
    }
  }
}

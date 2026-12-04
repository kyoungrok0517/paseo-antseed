import type { PluginSettings } from "@getpaseo/plugin/server";
import {
  negotiateProviderCapabilities,
  requireProviderCapabilities,
  type ProviderCommand,
  type ProviderConfigChanges,
  type ProviderConfigState,
  type ProviderConnection,
  type ProviderContent,
  type ProviderEvent,
  type ProviderInput,
  type ProviderMetric,
  type ProviderMode,
  type ProviderPersistence,
  type ProviderRegistration,
  type ProviderSessionConfig,
  type ProviderUsage,
} from "@getpaseo/plugin/server/provider";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  DEFAULT_ANTSEED_SETTINGS,
  type AntseedSettings,
  type antseedSettingsSchema,
} from "../shared/settings";
import {
  fetchAntseedModels,
  resolveConnectionConfig,
  streamChatCompletion,
  type AntseedConnectionConfig,
  type ChatContentPart,
  type ChatMessage,
} from "./antseed-client";
import {
  buildCatalog,
  buildSessionControls,
  estimateTurnCostUsd,
  formatUsdPerMillion,
  REASONING_THINKING_OPTIONS,
  TEMPERATURE_CHOICES,
  type BuiltCatalog,
  type ModelSummary,
} from "./catalog";
import {
  SessionStore,
  type PersistedSession,
  type PersistedTurn,
} from "./session-store";

const SUPPORTED_CAPABILITIES = [
  "prompt.message",
  "prompt.image",
  "prompt.command",
  "session.archive",
  "session.configure",
  "session.list",
  "session.metrics",
  "session.persistence",
  "session.revert.conversation",
  "session.unarchive",
  "request.cancel",
] as const;

const MODES: readonly ProviderMode[] = [
  {
    id: "chat",
    label: "Chat",
    description: "Direct conversational chat through Antseed P2P inference models",
    icon: "MessageSquare",
    colorTier: "safe",
  },
];

const SESSION_COMMANDS: readonly ProviderCommand[] = [
  {
    name: "clear",
    description: "Clear the current conversation history while keeping this session",
    kind: "command",
  },
  {
    name: "peers",
    description: "Show active Antseed seller peers and pricing for the current model",
    kind: "command",
  },
];

const MAX_UPLOADED_TEXT_BYTES = 256 * 1024;
const CATALOG_CACHE_TTL_MS = 30_000;

interface ActiveSession {
  sessionId: string;
  config: ProviderSessionConfig;
  persisted: PersistedSession;
  persistence: ProviderPersistence;
  activeTurn: { turnId: string; controller: AbortController } | null;
}

interface ProviderDeps {
  getSettings(): Promise<AntseedSettings>;
  store: SessionStore;
}

export interface CreateAntseedProviderOptions {
  settings: PluginSettings<typeof antseedSettingsSchema>;
  store?: SessionStore;
}

export function createAntseedProvider({
  settings,
  store = new SessionStore(),
}: CreateAntseedProviderOptions): ProviderRegistration {
  const getSettings = async (): Promise<AntseedSettings> => {
    const state = await settings.read();
    return state.status === "ready" ? state.values : DEFAULT_ANTSEED_SETTINGS;
  };

  return {
    id: "antseed",
    label: "Antseed",
    description: "Peer-to-peer AI inference models routed through an Antseed buyer or gateway",
    icon: "icon.svg",
    docsUrl: "https://github.com/kyoungrok0517/paseo-antseed#troubleshooting",
    catalogRefresh: "background",

    async status({ launch }) {
      const currentSettings = await getSettings();
      let conn: AntseedConnectionConfig;
      try {
        conn = resolveConnectionConfig(currentSettings, launch?.env);
      } catch (error) {
        return {
          available: false,
          diagnostic: error instanceof Error ? error.message : String(error),
        };
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3_500);
      try {
        const rawModels = await fetchAntseedModels(conn, controller.signal);
        const built = buildCatalog(rawModels, currentSettings);
        const modeLabel = conn.apiKey ? "Gateway (API key)" : "Local Buyer (no key)";
        return {
          available: true,
          diagnostic: [
            `Endpoint: ${conn.baseUrl}`,
            `Auth: ${modeLabel}`,
            `Chat models: ${built.models.length} (${built.healthyTextModels} healthy)`,
          ].join("\n"),
        };
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        return {
          available: false,
          diagnostic: `Cannot reach Antseed at ${conn.baseUrl} (${detail}). Start a local buyer with \`antseed buyer start\` or update the endpoint in Settings → Plugins → Antseed.`,
        };
      } finally {
        clearTimeout(timer);
      }
    },

    async connect(request) {
      if (!request.versions.includes(1)) {
        throw new Error("Provider protocol version 1 is required");
      }
      const capabilities = negotiateProviderCapabilities(
        request.capabilities,
        SUPPORTED_CAPABILITIES,
      );
      return createConnection(capabilities, request.launch?.env, { getSettings, store });
    },
  };
}

function createConnection(
  capabilities: readonly string[],
  launchEnv: Readonly<Record<string, string>> | undefined,
  deps: ProviderDeps,
): ProviderConnection {
  const listeners = new Set<(event: ProviderEvent) => void>();
  const sessions = new Map<string, ActiveSession>();
  const pendingRequests = new Map<string, AbortController>();
  let cachedCatalog: { built: BuiltCatalog; fetchedAt: number; baseUrl: string } | null = null;
  let closed = false;

  const emit = (event: ProviderEvent) => {
    if (closed) return;
    for (const listener of listeners) {
      listener(event);
    }
  };

  async function loadCatalog(
    env: Readonly<Record<string, string>> | undefined,
    force: boolean,
    signal?: AbortSignal,
  ): Promise<BuiltCatalog> {
    const currentSettings = await deps.getSettings();
    const conn = resolveConnectionConfig(currentSettings, env ?? launchEnv);

    if (
      !force &&
      cachedCatalog &&
      cachedCatalog.baseUrl === conn.baseUrl &&
      Date.now() - cachedCatalog.fetchedAt < CATALOG_CACHE_TTL_MS
    ) {
      return cachedCatalog.built;
    }

    const rawModels = await fetchAntseedModels(conn, signal);
    const built = buildCatalog(rawModels, currentSettings);
    cachedCatalog = { built, fetchedAt: Date.now(), baseUrl: conn.baseUrl };
    return built;
  }

  function buildConfigState(session: ActiveSession, catalog: BuiltCatalog): ProviderConfigState {
    const modelId = session.persisted.model ?? catalog.defaultModel;
    const summary = modelId ? catalog.summaries.get(modelId) : undefined;
    const models =
      modelId && !catalog.models.some((m) => m.id === modelId)
        ? [{ id: modelId, label: modelId }, ...catalog.models]
        : catalog.models;

    const thinkingOptions = summary?.supportsReasoning ? [...REASONING_THINKING_OPTIONS] : [];
    const controls = buildSessionControls(summary);

    const providerOptions: Record<string, string> = {
      peer: session.persisted.peer ?? "auto",
      temperature: session.persisted.temperature ?? "default",
    };

    return {
      ...(modelId ? { model: modelId } : {}),
      mode: "chat",
      ...(thinkingOptions.length > 0
        ? { thinkingOption: session.persisted.thinkingOption ?? "default" }
        : {}),
      models,
      modes: [...MODES],
      thinkingOptions,
      controls,
      providerOptions,
    };
  }

  function emitSessionMetrics(session: ActiveSession): void {
    if (!capabilities.includes("session.metrics")) return;
    const turns = session.persisted.turns;
    let totalIn = 0;
    let totalOut = 0;
    let totalCost = 0;
    let hasTokens = false;
    let hasCost = false;

    for (const turn of turns) {
      if (turn.usage?.inputTokens !== undefined || turn.usage?.outputTokens !== undefined) {
        hasTokens = true;
        totalIn += turn.usage.inputTokens ?? 0;
        totalOut += turn.usage.outputTokens ?? 0;
      }
      if (typeof turn.usage?.totalCostUsd === "number") {
        hasCost = true;
        totalCost += turn.usage.totalCostUsd;
      }
    }

    const metrics: ProviderMetric[] = [{ label: "Turns", value: String(turns.length) }];
    if (hasTokens) {
      metrics.push({
        label: "Tokens",
        value: `${formatTokenCount(totalIn)} ↑ · ${formatTokenCount(totalOut)} ↓`,
      });
    }
    if (hasCost && totalCost > 0) {
      metrics.push({ label: "Est. Cost", value: formatCostUsd(totalCost) });
    }
    emit({ type: "session.metrics", sessionId: session.sessionId, metrics });
  }

  async function handleCatalog(input: Extract<ProviderInput, { type: "catalog" }>): Promise<void> {
    const controller = new AbortController();
    pendingRequests.set(input.requestId, controller);
    try {
      const built = await loadCatalog(launchEnv, true, controller.signal);
      if (controller.signal.aborted) return;
      emit({
        type: "catalog",
        requestId: input.requestId,
        catalog: {
          models: built.models,
          modes: [...MODES],
          thinkingOptions: [],
          ...(built.defaultModel ? { defaultModel: built.defaultModel } : {}),
          defaultMode: "chat",
        },
      });
    } catch (error) {
      if (controller.signal.aborted) return;
      emit({
        type: "request.failed",
        requestId: input.requestId,
        error: { message: error instanceof Error ? error.message : String(error) },
      });
    } finally {
      pendingRequests.delete(input.requestId);
    }
  }

  async function handleSessions(input: Extract<ProviderInput, { type: "sessions" }>): Promise<void> {
    try {
      const list = await deps.store.list({
        cwd: input.cwd,
        query: input.query,
        limit: input.limit,
      });
      emit({
        type: "sessions",
        requestId: input.requestId,
        sessions: list.map((item) => ({
          persistence: makePersistence(item.id),
          cwd: item.cwd,
          ...(item.title ? { title: item.title } : {}),
          updatedAt: item.updatedAt,
        })),
      });
    } catch (error) {
      emit({
        type: "request.failed",
        requestId: input.requestId,
        error: { message: error instanceof Error ? error.message : String(error) },
      });
    }
  }

  async function handleOpen(input: Extract<ProviderInput, { type: "session.open" }>): Promise<void> {
    try {
      const mergedEnv = { ...launchEnv, ...input.config.env };
      let catalog: BuiltCatalog;
      try {
        catalog = await loadCatalog(mergedEnv, false);
      } catch {
        catalog = cachedCatalog?.built ?? {
          models: input.config.model ? [{ id: input.config.model, label: input.config.model }] : [],
          defaultModel: input.config.model,
          summaries: new Map(),
          totalTextModels: 0,
          healthyTextModels: 0,
        };
      }

      const persistedId = extractPersistenceId(input.persistence);
      const existing = persistedId ? await deps.store.load(persistedId) : null;
      const now = new Date().toISOString();

      const rawOptions = input.config.providerOptions ?? {};
      const peerOption = typeof rawOptions.peer === "string" && rawOptions.peer ? rawOptions.peer : undefined;
      const tempOption =
        typeof rawOptions.temperature === "string" && isValidTemperatureOption(rawOptions.temperature)
          ? rawOptions.temperature
          : undefined;

      const persisted: PersistedSession = existing ?? {
        version: 1,
        id: persistedId ?? `antseed_${randomUUID()}`,
        cwd: input.config.cwd,
        title: input.config.title,
        model: input.config.model ?? catalog.defaultModel,
        thinkingOption: input.config.thinkingOption ?? "default",
        peer: peerOption ?? "auto",
        temperature: tempOption ?? "default",
        archived: false,
        createdAt: now,
        updatedAt: now,
        turns: [],
      };

      // Apply explicit overrides supplied on open.
      if (input.config.model) persisted.model = input.config.model;
      if (!persisted.model && catalog.defaultModel) persisted.model = catalog.defaultModel;
      if (input.config.thinkingOption) persisted.thinkingOption = input.config.thinkingOption;
      if (peerOption) persisted.peer = peerOption;
      if (tempOption) persisted.temperature = tempOption;
      if (input.config.title && !persisted.title) persisted.title = input.config.title;
      persisted.cwd = input.config.cwd || persisted.cwd;

      if (input.config.persist) {
        await deps.store.save(persisted);
      }

      const persistence = makePersistence(persisted.id);
      const session: ActiveSession = {
        sessionId: input.sessionId,
        config: input.config,
        persisted,
        persistence,
        activeTurn: null,
      };
      sessions.set(input.sessionId, session);

      emit({
        type: "session.opened",
        requestId: input.requestId,
        sessionId: input.sessionId,
        capabilities,
        restoration: "core",
        persistence,
        ...(persisted.title ? { title: persisted.title } : {}),
        cwd: persisted.cwd,
      });

      emit({
        type: "session.config",
        sessionId: input.sessionId,
        config: buildConfigState(session, catalog),
      });

      emit({
        type: "session.commands",
        sessionId: input.sessionId,
        commands: [...SESSION_COMMANDS],
      });

      if (input.history === "replay" && persisted.turns.length > 0) {
        for (const turn of persisted.turns) {
          emit({
            type: "timeline.item",
            sessionId: input.sessionId,
            timestamp: turn.createdAt,
            item: {
              type: "user_message",
              id: turn.userMessageId,
              text: turn.userText,
              revertToken: turn.turnId,
              ...(turn.clientMessageId ? { clientMessageId: turn.clientMessageId } : {}),
            },
          });
          if (turn.reasoningId && turn.reasoningText) {
            emit({
              type: "timeline.item",
              sessionId: input.sessionId,
              timestamp: turn.createdAt,
              item: {
                type: "reasoning",
                id: turn.reasoningId,
                text: turn.reasoningText,
              },
            });
          }
          emit({
            type: "timeline.item",
            sessionId: input.sessionId,
            timestamp: turn.createdAt,
            item: {
              type: "assistant_message",
              id: turn.assistantMessageId,
              text: turn.assistantText,
            },
          });
          emit({
            type: "session.turn",
            sessionId: input.sessionId,
            turnId: turn.turnId,
            state: "completed",
            ...(turn.metrics ? { metrics: turn.metrics } : {}),
          });
        }
        emitSessionMetrics(session);
      }

      emit({
        type: "session.ready",
        requestId: input.requestId,
        sessionId: input.sessionId,
      });
    } catch (error) {
      emit({
        type: "request.failed",
        requestId: input.requestId,
        error: { message: error instanceof Error ? error.message : String(error) },
      });
    }
  }

  async function handleCommand(
    session: ActiveSession,
    clientMessageId: string,
    name: string,
  ): Promise<void> {
    if (name === "clear") {
      session.persisted.turns = [];
      session.persisted.updatedAt = new Date().toISOString();
      if (session.config.persist) {
        await deps.store.save(session.persisted);
      }
      emitSessionMetrics(session);
      emit({
        type: "session.notice",
        sessionId: session.sessionId,
        notice: {
          id: `clear:${randomUUID()}`,
          severity: "info",
          title: "Conversation context cleared",
          description: "Subsequent messages will start with an empty context window.",
        },
      });
      emit({
        type: "session.prompt_result",
        sessionId: session.sessionId,
        clientMessageId,
        result: { type: "completed" },
      });
      return;
    }

    if (name === "peers") {
      const mergedEnv = { ...launchEnv, ...session.config.env };
      let summary: ModelSummary | undefined;
      try {
        const catalog = await loadCatalog(mergedEnv, true);
        const modelId = session.persisted.model ?? catalog.defaultModel;
        summary = modelId ? catalog.summaries.get(modelId) : undefined;
      } catch {
        // handled below
      }

      const modelLabel = session.persisted.model ?? "unknown";
      if (!summary || summary.allPeers.length === 0) {
        emit({
          type: "session.notice",
          sessionId: session.sessionId,
          notice: {
            id: `peers:${randomUUID()}`,
            severity: "warning",
            title: `No peer details for ${modelLabel}`,
            description: "Antseed did not report individual seller peers for this model.",
          },
        });
      } else {
        const peers = summary.healthyPeers.length > 0 ? summary.healthyPeers : summary.allPeers;
        const lines = peers.slice(0, 8).map((peer) => {
          const namePart = peer.displayName?.trim() || peer.peerId.slice(0, 10);
          const price =
            typeof peer.inputUsdPerMillion === "number" && typeof peer.outputUsdPerMillion === "number"
              ? `${formatUsdPerMillion(peer.inputUsdPerMillion)}/${formatUsdPerMillion(peer.outputUsdPerMillion)} per 1M`
              : "price n/a";
          const rep = peer.effectiveReputationScore ?? peer.reputationScore;
          const repStr = typeof rep === "number" ? ` · rep ${rep.toFixed(0)}` : "";
          const health = peer.health?.status ?? "unknown";
          return `• ${namePart} (${peer.peerId.slice(0, 8)}): ${price}${repStr} [${health}]`;
        });
        emit({
          type: "session.notice",
          sessionId: session.sessionId,
          notice: {
            id: `peers:${randomUUID()}`,
            severity: "info",
            title: `${modelLabel} — ${peers.length} ${peers.length === 1 ? "peer" : "peers"}`,
            description: lines.join("\n"),
          },
        });
      }

      emit({
        type: "session.prompt_result",
        sessionId: session.sessionId,
        clientMessageId,
        result: { type: "completed" },
      });
      return;
    }

    emit({
      type: "session.prompt_result",
      sessionId: session.sessionId,
      clientMessageId,
      result: { type: "failed", error: { message: `Unknown command: /${name}` } },
    });
  }

  async function handlePrompt(input: Extract<ProviderInput, { type: "session.prompt" }>): Promise<void> {
    const session = sessions.get(input.sessionId);
    if (!session) return;

    const { prompt } = input;

    if (prompt.input.type === "command") {
      await handleCommand(session, prompt.clientMessageId, prompt.input.name);
      return;
    }

    if (session.activeTurn) {
      emit({
        type: "session.prompt_result",
        sessionId: session.sessionId,
        clientMessageId: prompt.clientMessageId,
        result: {
          type: "failed",
          error: { message: "Another turn is already in progress. Interrupt it first." },
        },
      });
      return;
    }

    const modelId = session.persisted.model;
    if (!modelId) {
      emit({
        type: "session.prompt_result",
        sessionId: session.sessionId,
        clientMessageId: prompt.clientMessageId,
        result: {
          type: "failed",
          error: {
            message:
              "No Antseed model selected. Verify your Antseed buyer or gateway is running and pick a model.",
          },
        },
      });
      return;
    }

    const turnId = `turn_${randomUUID()}`;
    const userMessageId = `user:${turnId}`;
    const assistantMessageId = `assistant:${turnId}`;
    const reasoningId = `reasoning:${turnId}`;
    const controller = new AbortController();
    session.activeTurn = { turnId, controller };

    const { displayText, messageContent } = await convertPromptContent(prompt.input.content);

    emit({
      type: "timeline.item",
      sessionId: session.sessionId,
      item: {
        type: "user_message",
        id: userMessageId,
        text: displayText,
        clientMessageId: prompt.clientMessageId,
        revertToken: turnId,
      },
    });

    emit({
      type: "session.prompt_result",
      sessionId: session.sessionId,
      clientMessageId: prompt.clientMessageId,
      result: { type: "turn", turnId },
    });

    emit({ type: "session.turn", sessionId: session.sessionId, turnId, state: "started" });

    try {
      const currentSettings = await deps.getSettings();
      const mergedEnv = { ...launchEnv, ...session.config.env };
      const conn = resolveConnectionConfig(currentSettings, mergedEnv);

      const messages = buildOpenAiMessages(
        session.config.systemPrompt,
        currentSettings.systemPrompt,
        session.persisted.turns,
        messageContent,
      );

      const temperature = parseTemperature(session.persisted.temperature);
      const summary = cachedCatalog?.built.summaries.get(modelId);
      const reasoningEffort =
        summary?.supportsReasoning &&
        session.persisted.thinkingOption &&
        session.persisted.thinkingOption !== "default"
          ? session.persisted.thinkingOption
          : undefined;

      let lastReasoning = "";
      let lastContent = "";

      const result = await streamChatCompletion(
        conn,
        {
          model: modelId,
          messages,
          reasoningEffort,
          temperature,
          pinPeerId: session.persisted.peer,
        },
        {
          onDelta({ content, reasoning }) {
            if (reasoning && reasoning !== lastReasoning) {
              lastReasoning = reasoning;
              emit({
                type: "timeline.item",
                sessionId: session.sessionId,
                item: { type: "reasoning", id: reasoningId, text: reasoning },
              });
            }
            if (content && content !== lastContent) {
              lastContent = content;
              emit({
                type: "timeline.item",
                sessionId: session.sessionId,
                item: { type: "assistant_message", id: assistantMessageId, text: content },
              });
            }
          },
        },
        controller.signal,
      );

      // Ensure final assistant item exists even if empty text arrived.
      if (result.reasoning && result.reasoning !== lastReasoning) {
        emit({
          type: "timeline.item",
          sessionId: session.sessionId,
          item: { type: "reasoning", id: reasoningId, text: result.reasoning },
        });
      }
      if (result.content !== lastContent || !lastContent) {
        emit({
          type: "timeline.item",
          sessionId: session.sessionId,
          item: {
            type: "assistant_message",
            id: assistantMessageId,
            text: result.content || "(empty response)",
          },
        });
      }

      const estimatedCost = result.freeTier
        ? 0
        : estimateTurnCostUsd(
            summary,
            result.peerId,
            result.usage?.promptTokens,
            result.usage?.completionTokens,
            result.usage?.cachedInputTokens,
          );

      const usage: ProviderUsage | undefined = result.usage
        ? {
            inputTokens: result.usage.promptTokens,
            cachedInputTokens: result.usage.cachedInputTokens,
            outputTokens: result.usage.completionTokens,
            ...(estimatedCost !== undefined ? { totalCostUsd: estimatedCost } : {}),
            ...(summary?.contextWindow ? { contextWindowMaxTokens: summary.contextWindow } : {}),
            ...(result.usage.totalTokens !== undefined
              ? { contextWindowUsedTokens: result.usage.totalTokens }
              : result.usage.promptTokens !== undefined
                ? {
                    contextWindowUsedTokens:
                      result.usage.promptTokens + (result.usage.completionTokens ?? 0),
                  }
                : {}),
          }
        : undefined;

      if (usage) {
        emit({ type: "session.usage", sessionId: session.sessionId, turnId, usage });
      }

      const metrics = buildTurnMetrics(result.model, result.elapsedMs, result.usage, {
        peerId: result.peerId,
        summary,
        estimatedCost,
        freeTier: result.freeTier,
      });

      const persistedTurn: PersistedTurn = {
        turnId,
        userMessageId,
        clientMessageId: prompt.clientMessageId,
        userText: displayText,
        userContent: messageContent,
        assistantMessageId,
        assistantText: result.content,
        ...(result.reasoning ? { reasoningId, reasoningText: result.reasoning } : {}),
        model: result.model,
        metrics,
        usage,
        createdAt: new Date().toISOString(),
      };

      session.persisted.turns.push(persistedTurn);
      if (!session.persisted.title && displayText.trim()) {
        session.persisted.title = displayText.trim().slice(0, 80);
      }
      session.persisted.updatedAt = new Date().toISOString();

      if (session.config.persist) {
        await deps.store.save(session.persisted);
        emit({
          type: "session.persistence",
          sessionId: session.sessionId,
          persistence: session.persistence,
        });
      }

      emit({
        type: "session.turn",
        sessionId: session.sessionId,
        turnId,
        state: "completed",
        metrics,
      });
      emitSessionMetrics(session);
    } catch (error) {
      if (controller.signal.aborted) {
        emit({
          type: "session.turn",
          sessionId: session.sessionId,
          turnId,
          state: "canceled",
        });
      } else {
        const message = error instanceof Error ? error.message : String(error);
        emit({
          type: "session.turn",
          sessionId: session.sessionId,
          turnId,
          state: "failed",
          error: { message },
        });
      }
    } finally {
      if (session.activeTurn?.turnId === turnId) {
        session.activeTurn = null;
      }
    }
  }

  async function handleConfigure(
    input: Extract<ProviderInput, { type: "session.configure" }>,
  ): Promise<void> {
    const session = sessions.get(input.sessionId);
    if (!session) return;

    try {
      const next = validateConfigChanges(session.persisted, input.changes);
      session.persisted.model = next.model;
      session.persisted.thinkingOption = next.thinkingOption;
      session.persisted.peer = next.peer;
      session.persisted.temperature = next.temperature;
      session.persisted.updatedAt = new Date().toISOString();

      if (session.config.persist) {
        await deps.store.save(session.persisted);
      }

      const mergedEnv = { ...launchEnv, ...session.config.env };
      let catalog: BuiltCatalog;
      try {
        catalog = await loadCatalog(mergedEnv, false);
      } catch {
        catalog = cachedCatalog?.built ?? {
          models: session.persisted.model
            ? [{ id: session.persisted.model, label: session.persisted.model }]
            : [],
          defaultModel: session.persisted.model,
          summaries: new Map(),
          totalTextModels: 0,
          healthyTextModels: 0,
        };
      }

      emit({
        type: "session.config",
        sessionId: session.sessionId,
        config: buildConfigState(session, catalog),
      });
      emit({ type: "request.completed", requestId: input.requestId });
    } catch (error) {
      emit({
        type: "request.failed",
        requestId: input.requestId,
        error: { message: error instanceof Error ? error.message : String(error) },
      });
    }
  }

  async function handleRevert(
    input: Extract<ProviderInput, { type: "session.revert" }>,
  ): Promise<void> {
    const session = sessions.get(input.sessionId);
    if (!session) return;

    if (input.scope !== "conversation") {
      emit({
        type: "request.failed",
        requestId: input.requestId,
        error: { message: `Unsupported revert scope: ${input.scope}` },
      });
      return;
    }

    if (typeof input.token !== "string") {
      emit({
        type: "request.failed",
        requestId: input.requestId,
        error: { message: "Invalid revert token" },
      });
      return;
    }

    const index = session.persisted.turns.findIndex((t) => t.turnId === input.token);
    if (index === -1) {
      emit({
        type: "request.failed",
        requestId: input.requestId,
        error: { message: `Turn not found for revert: ${input.token}` },
      });
      return;
    }

    session.persisted.turns = session.persisted.turns.slice(0, index);
    session.persisted.updatedAt = new Date().toISOString();
    if (session.config.persist) {
      await deps.store.save(session.persisted);
    }
    emit({ type: "request.completed", requestId: input.requestId });
  }

  function dispatch(input: ProviderInput): void {
    switch (input.type) {
      case "catalog":
        void handleCatalog(input);
        return;
      case "request.cancel":
        pendingRequests.get(input.requestId)?.abort();
        return;
      case "sessions":
        void handleSessions(input);
        return;
      case "session.open":
        void handleOpen(input);
        return;
      case "session.prompt":
        void handlePrompt(input);
        return;
      case "session.configure":
        void handleConfigure(input);
        return;
      case "session.interrupt": {
        const session = sessions.get(input.sessionId);
        session?.activeTurn?.controller.abort();
        emit({ type: "request.completed", requestId: input.requestId });
        return;
      }
      case "session.revert":
        void handleRevert(input);
        return;
      case "session.archive": {
        const id = extractPersistenceId(input.persistence);
        void (async () => {
          if (id) await deps.store.setArchived(id, true);
          emit({ type: "request.completed", requestId: input.requestId });
        })();
        return;
      }
      case "session.unarchive": {
        const id = extractPersistenceId(input.persistence);
        void (async () => {
          if (id) await deps.store.setArchived(id, false);
          emit({ type: "request.completed", requestId: input.requestId });
        })();
        return;
      }
      case "session.close": {
        const session = sessions.get(input.sessionId);
        session?.activeTurn?.controller.abort();
        sessions.delete(input.sessionId);
        emit({ type: "session.closed", sessionId: input.sessionId });
        emit({ type: "request.completed", requestId: input.requestId });
        return;
      }
      case "session.permission":
      case "session.can_stop_runtime":
        return;
    }
  }

  return {
    version: 1,
    capabilities,
    async send(input) {
      if (closed) throw new Error("Provider connection is closed");
      validateAdmission(input, sessions, capabilities);
      queueMicrotask(() => {
        if (!closed) dispatch(input);
      });
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async close() {
      if (closed) return;
      closed = true;
      for (const controller of pendingRequests.values()) {
        controller.abort();
      }
      pendingRequests.clear();
      for (const session of sessions.values()) {
        session.activeTurn?.controller.abort();
      }
      sessions.clear();
      listeners.clear();
    },
  };
}

function validateAdmission(
  input: ProviderInput,
  sessions: Map<string, ActiveSession>,
  capabilities: readonly string[],
): void {
  if (input.type === "session.open") {
    if (sessions.has(input.sessionId)) {
      throw new Error(`Session already exists: ${input.sessionId}`);
    }
    requireProviderCapabilities(capabilities, input);
    return;
  }
  if (!("sessionId" in input)) {
    requireProviderCapabilities(capabilities, input);
    return;
  }
  if (!sessions.has(input.sessionId)) {
    throw new Error(`Unknown session: ${input.sessionId}`);
  }
  requireProviderCapabilities(capabilities, input);
}

function makePersistence(id: string): ProviderPersistence {
  return { version: 1, data: { sessionId: id } };
}

function extractPersistenceId(persistence: ProviderPersistence | undefined): string | undefined {
  if (!persistence || !persistence.data || typeof persistence.data !== "object") return undefined;
  const data = persistence.data as Record<string, unknown>;
  return typeof data.sessionId === "string" && data.sessionId.length > 0
    ? data.sessionId
    : undefined;
}

function isValidTemperatureOption(value: string): boolean {
  return TEMPERATURE_CHOICES.some((choice) => choice.value === value);
}

function parseTemperature(value: string | undefined): number | undefined {
  if (!value || value === "default") return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= 2 ? parsed : undefined;
}

function validateConfigChanges(
  current: PersistedSession,
  changes: ProviderConfigChanges,
): Pick<PersistedSession, "model" | "thinkingOption" | "peer" | "temperature"> {
  let model = current.model;
  if (changes.model !== undefined) {
    model = changes.model === null ? undefined : changes.model;
  }
  if (changes.mode !== undefined && changes.mode !== null && changes.mode !== "chat") {
    throw new Error(`Unsupported mode: ${changes.mode}`);
  }

  let thinkingOption = current.thinkingOption ?? "default";
  if (changes.thinkingOption !== undefined) {
    if (changes.thinkingOption === null) {
      thinkingOption = "default";
    } else if (REASONING_THINKING_OPTIONS.some((o) => o.id === changes.thinkingOption)) {
      thinkingOption = changes.thinkingOption;
    } else {
      throw new Error(`Unsupported thinking option: ${changes.thinkingOption}`);
    }
  }

  let peer = current.peer ?? "auto";
  let temperature = current.temperature ?? "default";

  // Reset pinned peer when switching models unless caller explicitly sets a peer.
  if (changes.model && changes.model !== current.model && changes.providerOptions?.peer === undefined) {
    peer = "auto";
  }

  if (changes.providerOptions) {
    for (const [key, value] of Object.entries(changes.providerOptions)) {
      if (key === "peer") {
        if (value === null) {
          peer = "auto";
        } else if (typeof value === "string" && value.length > 0) {
          peer = value;
        } else {
          throw new Error(`Invalid peer option: ${JSON.stringify(value)}`);
        }
      } else if (key === "temperature") {
        if (value === null) {
          temperature = "default";
        } else if (typeof value === "string" && isValidTemperatureOption(value)) {
          temperature = value;
        } else {
          throw new Error(`Invalid temperature option: ${JSON.stringify(value)}`);
        }
      } else {
        throw new Error(`Unsupported provider option: ${key}`);
      }
    }
  }

  return { model, thinkingOption, peer, temperature };
}

async function convertPromptContent(
  content: readonly ProviderContent[],
): Promise<{ displayText: string; messageContent: string | ChatContentPart[] }> {
  const displayParts: string[] = [];
  const chatParts: ChatContentPart[] = [];
  let hasImage = false;

  for (const part of content) {
    switch (part.type) {
      case "text": {
        if ("mimeType" in part && part.mimeType === "text/plain") {
          const header = part.title ? `[Attachment: ${part.title}]` : "[Attachment]";
          const block = `${header}\n${part.text}`;
          displayParts.push(block);
          chatParts.push({ type: "text", text: block });
        } else {
          displayParts.push(part.text);
          chatParts.push({ type: "text", text: part.text });
        }
        break;
      }
      case "image": {
        hasImage = true;
        const dataUrl = part.data.startsWith("data:")
          ? part.data
          : `data:${part.mimeType};base64,${part.data}`;
        chatParts.push({ type: "image_url", image_url: { url: dataUrl } });
        displayParts.push(`[Image: ${part.mimeType}]`);
        break;
      }
      case "github_pr":
      case "forge_change_request": {
        const lines = [
          `[Pull Request #${part.number}: ${part.title}]`,
          `URL: ${part.url}`,
          ...(part.body ? ["", part.body] : []),
        ];
        const block = lines.join("\n");
        displayParts.push(block);
        chatParts.push({ type: "text", text: block });
        break;
      }
      case "github_issue":
      case "forge_issue": {
        const lines = [
          `[Issue #${part.number}: ${part.title}]`,
          `URL: ${part.url}`,
          ...(part.body ? ["", part.body] : []),
        ];
        const block = lines.join("\n");
        displayParts.push(block);
        chatParts.push({ type: "text", text: block });
        break;
      }
      case "review": {
        const comments = part.comments
          .map(
            (c) =>
              `- ${c.filePath}:${c.lineNumber} (${c.side}): ${c.body}\n  ${c.context.hunkHeader}`,
          )
          .join("\n");
        const block = `[Code Review (${part.mode}) in ${part.cwd}]\n${comments}`;
        displayParts.push(block);
        chatParts.push({ type: "text", text: block });
        break;
      }
      case "uploaded_file": {
        if (part.mimeType.startsWith("image/")) {
          try {
            const bytes = await readFile(part.path);
            hasImage = true;
            chatParts.push({
              type: "image_url",
              image_url: { url: `data:${part.mimeType};base64,${bytes.toString("base64")}` },
            });
            displayParts.push(`[Image: ${part.fileName}]`);
          } catch {
            const note = `[File: ${part.fileName} (${part.mimeType})]`;
            displayParts.push(note);
            chatParts.push({ type: "text", text: note });
          }
        } else if (
          part.size <= MAX_UPLOADED_TEXT_BYTES &&
          (part.mimeType.startsWith("text/") ||
            part.mimeType === "application/json" ||
            part.mimeType === "application/xml" ||
            part.mimeType === "application/javascript")
        ) {
          try {
            const fileText = await readFile(part.path, "utf8");
            const block = `[File: ${part.fileName}]\n${fileText}`;
            displayParts.push(`[File: ${part.fileName}]`);
            chatParts.push({ type: "text", text: block });
          } catch {
            const note = `[File: ${part.fileName} (${part.mimeType})]`;
            displayParts.push(note);
            chatParts.push({ type: "text", text: note });
          }
        } else {
          const note = `[Uploaded file: ${part.fileName} (${part.mimeType}, ${part.size} bytes)]`;
          displayParts.push(note);
          chatParts.push({ type: "text", text: note });
        }
        break;
      }
    }
  }

  const displayText = displayParts.join("\n\n").trim();
  if (!hasImage) {
    const joined = chatParts
      .filter((p): p is { type: "text"; text: string } => p.type === "text")
      .map((p) => p.text)
      .join("\n\n");
    return { displayText, messageContent: joined };
  }
  return { displayText, messageContent: chatParts };
}

function buildOpenAiMessages(
  sessionSystemPrompt: string | undefined,
  defaultSystemPrompt: string,
  history: readonly PersistedTurn[],
  currentUserContent: string | ChatContentPart[],
): ChatMessage[] {
  const messages: ChatMessage[] = [];
  const systemParts = [defaultSystemPrompt.trim(), (sessionSystemPrompt ?? "").trim()].filter(
    Boolean,
  );
  if (systemParts.length > 0) {
    messages.push({ role: "system", content: systemParts.join("\n\n") });
  }
  for (const turn of history) {
    messages.push({ role: "user", content: turn.userContent });
    if (turn.assistantText) {
      messages.push({ role: "assistant", content: turn.assistantText });
    }
  }
  messages.push({ role: "user", content: currentUserContent });
  return messages;
}

function buildTurnMetrics(
  model: string,
  elapsedMs: number,
  usage: { promptTokens?: number; completionTokens?: number; cachedInputTokens?: number } | undefined,
  extra: {
    peerId?: string;
    summary?: ModelSummary;
    estimatedCost?: number;
    freeTier?: boolean;
  },
): ProviderMetric[] {
  const metrics: ProviderMetric[] = [
    { label: "Model", value: model },
    { label: "Elapsed", value: formatElapsed(elapsedMs) },
  ];

  if (usage && (usage.promptTokens !== undefined || usage.completionTokens !== undefined)) {
    metrics.push({
      label: "Tokens",
      value: `${formatTokenCount(usage.promptTokens ?? 0)} ↑ · ${formatTokenCount(usage.completionTokens ?? 0)} ↓`,
    });
    if (usage.cachedInputTokens && usage.promptTokens && usage.promptTokens > 0) {
      const pct = Math.round((usage.cachedInputTokens / usage.promptTokens) * 100);
      if (pct > 0) {
        metrics.push({ label: "Cache", value: `${pct}%`, tone: "ok" });
      }
    }
  }

  if (extra.freeTier) {
    metrics.push({ label: "Billing", value: "Free tier", tone: "ok" });
  } else if (typeof extra.estimatedCost === "number" && extra.estimatedCost > 0) {
    metrics.push({ label: "Est. Cost", value: formatCostUsd(extra.estimatedCost) });
  }

  if (extra.peerId) {
    const peer = extra.summary?.allPeers.find((p) => p.peerId === extra.peerId);
    const peerLabel = peer?.displayName?.trim() || extra.peerId.slice(0, 10);
    metrics.push({ label: "Peer", value: peerLabel });
  }

  return metrics;
}

function formatElapsed(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function formatTokenCount(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}K`;
  return String(count);
}

function formatCostUsd(usd: number): string {
  if (usd < 0.0001) return "<$0.0001";
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(3)}`;
}

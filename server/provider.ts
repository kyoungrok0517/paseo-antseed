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
  type ProviderPermissionResponse,
  type ProviderPersistence,
  type ProviderRegistration,
  type ProviderSessionConfig,
  type ProviderUsage,
} from "@getpaseo/plugin/server/provider";
import { createHash, randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import {
  DEFAULT_ANTSEED_SETTINGS,
  type AntseedSettings,
  type antseedSettingsSchema,
} from "../shared/settings";
import {
  AntseedHttpError,
  fetchAntseedModelById,
  fetchAntseedModels,
  inferConnectionMode,
  probeGatewayKeyInfo,
  resolveConnectionConfig,
  streamChatCompletion,
  type AntseedConnectionConfig,
  type ChatCompletionRequest,
  type ChatCompletionResult,
  type ChatContentPart,
  type ChatMessage,
  type ChatStreamCallbacks,
} from "./antseed-client";
import {
  buildCatalog,
  buildSessionControls,
  estimateTurnCostUsd,
  findModelSummary,
  formatUsdPerMillion,
  indexModelSummary,
  isMandatoryReasoningModel,
  REASONING_THINKING_OPTIONS,
  resolveEffectiveTokenLimits,
  summarizeModel,
  TEMPERATURE_CHOICES,
  thinkingOptionsForModel,
  type BuiltCatalog,
  type ModelSummary,
} from "./catalog";
import {
  SessionStore,
  type PersistedSession,
  type PersistedTurn,
} from "./session-store";
import {
  ANTSEED_MODES,
  buildRunningToolDetail,
  executeWorkspaceTool,
  isAntseedModeId,
  isToolAllowedInMode,
  modeSystemInstruction,
  parseToolArgumentsStrict,
  requiresPermission,
  toolsForMode,
  type AntseedModeId,
} from "./tools";

const SUPPORTED_CAPABILITIES = [
  "prompt.message",
  "prompt.image",
  "prompt.command",
  "permission",
  "session.archive",
  "session.configure",
  "session.list",
  "session.metrics",
  "session.persistence",
  "session.revert.conversation",
  "session.unarchive",
  "request.cancel",
] as const;

const DEFAULT_MODE: AntseedModeId = "ask";
const MAX_TOOL_STEPS_PER_TURN = 25;
const MAX_COMPAT_RETRIES = 4;

const SESSION_COMMANDS: readonly ProviderCommand[] = [
  {
    name: "clear",
    description: "Clear the current conversation history while keeping this session",
    kind: "command",
  },
  {
    name: "peers",
    description: "Show active Antseed seller providers/peers and pricing for the current model",
    kind: "command",
  },
];

const MAX_UPLOADED_TEXT_BYTES = 256 * 1024;
const MAX_UPLOADED_IMAGE_BYTES = 10 * 1024 * 1024;
const CATALOG_CACHE_TTL_MS = 30_000;
const OPEN_CATALOG_TIMEOUT_MS = 8_000;

interface ActiveSession {
  sessionId: string;
  config: ProviderSessionConfig;
  persisted: PersistedSession;
  persistence: ProviderPersistence;
  activeTurn: { turnId: string; controller: AbortController } | null;
  pendingPermissions: Map<string, (response: ProviderPermissionResponse) => void>;
}

interface ProviderDeps {
  getSettings(): Promise<AntseedSettings>;
  subscribeSettings?(listener: () => void): () => void | Promise<void>;
  store: SessionStore;
}

export interface CreateAntseedProviderOptions {
  settings: PluginSettings<typeof antseedSettingsSchema>;
  store?: SessionStore;
}

function computeCatalogCacheKey(
  conn: AntseedConnectionConfig,
  currentSettings: AntseedSettings,
): string {
  const keyHash = conn.apiKey
    ? createHash("sha256").update(conn.apiKey).digest("hex").slice(0, 12)
    : "anon";
  return [
    conn.baseUrl,
    keyHash,
    currentSettings.onlyHealthyModels ? "1" : "0",
    currentSettings.sortBy,
    currentSettings.defaultModel,
  ].join("|");
}

export function createAntseedProvider({
  settings,
  store = new SessionStore(),
}: CreateAntseedProviderOptions): ProviderRegistration {
  const getSettings = async (): Promise<AntseedSettings> => {
    const state = await settings.read();
    return state.status === "ready" ? state.values : DEFAULT_ANTSEED_SETTINGS;
  };

  const subscribeSettings = (listener: () => void) =>
    settings.subscribe(() => {
      listener();
    });

  return {
    id: "antseed",
    label: "Antseed",
    description: "Peer-to-peer AI inference models routed through an Antseed buyer or gateway",
    icon: "icon.svg",
    docsUrl: "https://github.com/kyoungrok0517/paseo-antseed#troubleshooting",
    catalogRefresh: "background",

    async getCatalogCacheKey({ launch }) {
      try {
        const currentSettings = await getSettings();
        const conn = resolveConnectionConfig(currentSettings, launch?.env);
        return computeCatalogCacheKey(conn, currentSettings);
      } catch {
        return undefined;
      }
    },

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
        const [rawModels, keyInfo] = await Promise.all([
          fetchAntseedModels(conn, controller.signal),
          probeGatewayKeyInfo(conn, controller.signal),
        ]);
        if (keyInfo.authStatus === "invalid") {
          return {
            available: false,
            diagnostic:
              keyInfo.authError ??
              `Antseed Gateway at ${conn.baseUrl} rejected the configured API key. Update your API key in Settings → Plugins → Antseed.`,
          };
        }
        const built = buildCatalog(rawModels, currentSettings);
        const mode = inferConnectionMode(conn, keyInfo);
        const lines = [
          `Endpoint: ${conn.baseUrl}`,
          mode === "gateway"
            ? "Mode: Antseed Gateway (routing policies & console accounting active)"
            : "Mode: Direct Buyer (bypasses Gateway policies & console accounting)",
        ];
        if (keyInfo.keyLabel) lines.push(`Gateway key: ${keyInfo.keyLabel}`);
        if (keyInfo.workspaceName) lines.push(`Workspace: ${keyInfo.workspaceName}`);
        lines.push(`Chat models: ${built.models.length} (${built.healthyTextModels} healthy)`);
        return {
          available: true,
          diagnostic: lines.join("\n"),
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
      return createConnection(capabilities, request.launch?.env, {
        getSettings,
        subscribeSettings,
        store,
      });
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
  let cachedCatalog: { built: BuiltCatalog; fetchedAt: number; cacheKey: string } | null = null;
  let closed = false;

  const unsubscribeSettings = deps.subscribeSettings?.(() => {
    cachedCatalog = null;
  });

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
    const cacheKey = computeCatalogCacheKey(conn, currentSettings);

    if (
      !force &&
      cachedCatalog &&
      cachedCatalog.cacheKey === cacheKey &&
      Date.now() - cachedCatalog.fetchedAt < CATALOG_CACHE_TTL_MS
    ) {
      return cachedCatalog.built;
    }

    const rawModels = await fetchAntseedModels(conn, signal);
    const built = buildCatalog(rawModels, currentSettings);
    cachedCatalog = { built, fetchedAt: Date.now(), cacheKey };
    return built;
  }

  async function resolveSummaryWithFallback(
    catalog: BuiltCatalog,
    env: Readonly<Record<string, string>> | undefined,
    modelId: string | undefined,
    signal?: AbortSignal,
  ): Promise<ModelSummary | undefined> {
    if (!modelId) return undefined;
    const hit = findModelSummary(catalog, modelId);
    if (hit) return hit;

    // Antseed can resolve model aliases directly via /v1/models/<id>.
    try {
      const currentSettings = await deps.getSettings();
      const conn = resolveConnectionConfig(currentSettings, env ?? launchEnv);
      const entry = await fetchAntseedModelById(conn, modelId, signal);
      if (!entry) return undefined;
      const summary = summarizeModel(entry);
      catalog.summaries.set(entry.id, summary);
      catalog.summaries.set(modelId, summary);
      indexModelSummary(catalog.aliasIndex, summary);
      return summary;
    } catch {
      return undefined;
    }
  }

  function effectiveMode(session: ActiveSession): AntseedModeId {
    return session.persisted.mode && isAntseedModeId(session.persisted.mode)
      ? session.persisted.mode
      : DEFAULT_MODE;
  }

  function buildConfigState(
    session: ActiveSession,
    catalog: BuiltCatalog,
    resolvedSummary?: ModelSummary,
  ): ProviderConfigState {
    const rawModelId = session.persisted.model ?? catalog.defaultModel;
    const summary = resolvedSummary ?? findModelSummary(catalog, rawModelId);

    const hasExactInCatalog = Boolean(rawModelId && catalog.models.some((m) => m.id === rawModelId));
    const hasCanonicalInCatalog = Boolean(
      !hasExactInCatalog && summary && catalog.models.some((m) => m.id === summary.entry.id),
    );
    const modelId = hasCanonicalInCatalog && summary ? summary.entry.id : rawModelId;

    const thinkingOptions = thinkingOptionsForModel(modelId, summary?.supportsReasoning);
    const models =
      modelId && !hasExactInCatalog && !hasCanonicalInCatalog
        ? [
            {
              id: modelId,
              label: summary?.entry.name?.trim() || modelId,
              ...(summary?.contextWindow ? { contextWindowMaxTokens: summary.contextWindow } : {}),
              ...(thinkingOptions.length > 0
                ? {
                    thinkingOptions,
                    defaultThinkingOptionId: "default",
                  }
                : {}),
            },
            ...catalog.models,
          ]
        : catalog.models;

    const selectedThinking =
      thinkingOptions.length > 0
        ? thinkingOptions.some((o) => o.id === session.persisted.thinkingOption)
          ? session.persisted.thinkingOption!
          : "default"
        : undefined;

    const controls = buildSessionControls(summary);

    const providerOptions: Record<string, string> = {
      peer: session.persisted.peer ?? "auto",
      temperature: session.persisted.temperature ?? "default",
    };

    return {
      ...(modelId ? { model: modelId } : {}),
      mode: effectiveMode(session),
      ...(selectedThinking ? { thinkingOption: selectedThinking } : {}),
      models,
      modes: [...ANTSEED_MODES],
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

  function resolveAllPendingPermissions(session: ActiveSession, reason: string): void {
    for (const [permissionId, resolve] of session.pendingPermissions.entries()) {
      session.pendingPermissions.delete(permissionId);
      emit({ type: "session.permission_resolved", sessionId: session.sessionId, permissionId });
      resolve({ behavior: "deny", message: reason, interrupt: true });
    }
  }

  async function requestToolPermission(
    session: ActiveSession,
    toolName: string,
    args: Record<string, unknown>,
    detail: ReturnType<typeof buildRunningToolDetail>,
    signal: AbortSignal,
  ): Promise<ProviderPermissionResponse> {
    if (!capabilities.includes("permission")) {
      return {
        behavior: "deny",
        message: "This Paseo host does not support interactive permission prompts for this provider.",
      };
    }

    const permissionId = `perm_${randomUUID()}`;
    const title =
      toolName === "run_command"
        ? "Run shell command"
        : toolName === "write_file"
          ? "Write file"
          : toolName === "edit_file"
            ? "Edit file"
            : `Run ${toolName}`;
    const description =
      toolName === "run_command" && typeof args.command === "string"
        ? args.command
        : typeof args.path === "string"
          ? args.path
          : undefined;

    return await new Promise<ProviderPermissionResponse>((resolve) => {
      const onAbort = () => {
        if (session.pendingPermissions.delete(permissionId)) {
          emit({ type: "session.permission_resolved", sessionId: session.sessionId, permissionId });
          resolve({ behavior: "deny", message: "Canceled", interrupt: true });
        }
      };

      session.pendingPermissions.set(permissionId, (response) => {
        signal.removeEventListener("abort", onAbort);
        resolve(response);
      });

      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });

      emit({
        type: "session.permission",
        sessionId: session.sessionId,
        request: {
          id: permissionId,
          name: toolName,
          kind: "tool",
          title,
          ...(description ? { description } : {}),
          input: args as Record<string, never>,
          detail,
          actions: [
            { id: "allow", label: "Allow", behavior: "allow", variant: "primary" },
            { id: "deny", label: "Deny", behavior: "deny", variant: "secondary" },
          ],
        },
      });
    });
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
          modes: [...ANTSEED_MODES],
          thinkingOptions: [],
          ...(built.defaultModel ? { defaultModel: built.defaultModel } : {}),
          defaultMode: DEFAULT_MODE,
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
      const catalogController = new AbortController();
      const catalogTimer = setTimeout(() => catalogController.abort(), OPEN_CATALOG_TIMEOUT_MS);
      try {
        catalog = await loadCatalog(mergedEnv, false, catalogController.signal);
      } catch {
        catalog = cachedCatalog?.built ?? {
          models: input.config.model ? [{ id: input.config.model, label: input.config.model }] : [],
          defaultModel: input.config.model,
          summaries: new Map(),
          aliasIndex: new Map(),
          totalTextModels: 0,
          healthyTextModels: 0,
        };
      } finally {
        clearTimeout(catalogTimer);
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
      const requestedMode =
        input.config.mode && isAntseedModeId(input.config.mode) ? input.config.mode : undefined;

      const persisted: PersistedSession = existing ?? {
        version: 1,
        id: persistedId ?? `antseed_${randomUUID()}`,
        cwd: input.config.cwd,
        title: input.config.title,
        model: input.config.model ?? catalog.defaultModel,
        mode: requestedMode ?? DEFAULT_MODE,
        thinkingOption: input.config.thinkingOption ?? "default",
        peer: peerOption ?? "auto",
        temperature: tempOption ?? "default",
        archived: false,
        createdAt: now,
        updatedAt: now,
        turns: [],
      };

      if (input.config.model) persisted.model = input.config.model;
      if (!persisted.model && catalog.defaultModel) persisted.model = catalog.defaultModel;
      if (requestedMode) persisted.mode = requestedMode;
      if (!persisted.mode || !isAntseedModeId(persisted.mode)) persisted.mode = DEFAULT_MODE;
      if (input.config.thinkingOption) persisted.thinkingOption = input.config.thinkingOption;
      if (peerOption) persisted.peer = peerOption;
      if (tempOption) persisted.temperature = tempOption;
      if (input.config.title && !persisted.title) persisted.title = input.config.title;
      persisted.cwd = input.config.cwd || persisted.cwd;

      const summary = await resolveSummaryWithFallback(catalog, mergedEnv, persisted.model);
      if (summary?.supportsReasoning === false) {
        persisted.thinkingOption = "default";
      } else if (persisted.thinkingOption === "none" && isMandatoryReasoningModel(persisted.model)) {
        persisted.thinkingOption = "default";
      }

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
        pendingPermissions: new Map(),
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
        config: buildConfigState(session, catalog, summary),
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
        summary = await resolveSummaryWithFallback(catalog, mergedEnv, modelId);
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
        const lines = peers.slice(0, 10).map((peer) => {
          const namePart = peer.displayName?.trim() || peer.peerId.slice(0, 10);
          const providerPart = peer.provider?.trim() ? ` [${peer.provider.trim()}]` : "";
          const price =
            typeof peer.inputUsdPerMillion === "number" && typeof peer.outputUsdPerMillion === "number"
              ? `${formatUsdPerMillion(peer.inputUsdPerMillion)}/${formatUsdPerMillion(peer.outputUsdPerMillion)} per 1M`
              : "price n/a";
          const rep = peer.effectiveReputationScore ?? peer.reputationScore;
          const repStr = typeof rep === "number" ? ` · rep ${rep.toFixed(0)}` : "";
          const health = peer.health?.status ?? "unknown";
          return `• ${namePart}${providerPart} (${peer.peerId.slice(0, 8)}): ${price}${repStr} [${health}]`;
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
    const controller = new AbortController();
    session.activeTurn = { turnId, controller };

    let turnStarted = false;

    try {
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
      turnStarted = true;

      const turnStartedAt = Date.now();
      const currentSettings = await deps.getSettings();
      const mergedEnv = { ...launchEnv, ...session.config.env };
      const conn = resolveConnectionConfig(currentSettings, mergedEnv);

      const mode = effectiveMode(session);
      const catalog = await loadCatalog(mergedEnv, false, controller.signal).catch(
        () => cachedCatalog?.built,
      );
      const summary = catalog
        ? await resolveSummaryWithFallback(catalog, mergedEnv, modelId, controller.signal)
        : undefined;

      const tools = summary?.supportsTools === false ? [] : toolsForMode(mode);
      const modeHint = modeSystemInstruction(mode, session.persisted.cwd);
      const messages = buildOpenAiMessages(
        session.config.systemPrompt,
        currentSettings.systemPrompt,
        modeHint,
        session.persisted.turns,
        messageContent,
        summary?.supportsImage,
      );

      const baseTemperature = parseTemperature(session.persisted.temperature);
      let baseReasoningEffort: string | undefined =
        session.persisted.thinkingOption && session.persisted.thinkingOption !== "default"
          ? session.persisted.thinkingOption
          : undefined;
      if (summary?.supportsReasoning === false) {
        baseReasoningEffort = undefined;
      } else if (baseReasoningEffort === "none" && isMandatoryReasoningModel(modelId)) {
        baseReasoningEffort = undefined;
      }

      const tokenLimits = resolveEffectiveTokenLimits(
        summary,
        session.persisted.peer,
        currentSettings.maxOutputTokens,
      );

      // Compatibility flags learned across steps within this turn.
      const compat: TurnCompatState = {
        maxTokensParam: "max_tokens",
        includeStreamOptions: true,
        disableTemperature: false,
        disableTools: false,
        reasoningEffort: baseReasoningEffort,
      };

      let totalPromptTokens = 0;
      let totalCompletionTokens = 0;
      let totalCachedTokens = 0;
      let lastStepPromptTokens = 0;
      let lastStepCompletionTokens = 0;
      let hasUsage = false;
      let finalModel = modelId;
      let lastPeerId: string | undefined;
      let anyFreeTier = false;
      const assistantSegments: string[] = [];
      const reasoningSegments: string[] = [];
      let lastAssistantId = `assistant:${turnId}`;
      let lastReasoningId: string | undefined;
      let stoppedAtMaxSteps = false;

      const userPinnedPeer = session.persisted.peer;
      const hasExplicitUserPin = Boolean(userPinnedPeer && userPinnedPeer !== "auto");

      for (let step = 0; step < MAX_TOOL_STEPS_PER_TURN; step += 1) {
        if (controller.signal.aborted) break;

        const stepAssistantId = step === 0 ? `assistant:${turnId}` : `assistant:${turnId}:${step}`;
        const stepReasoningId = step === 0 ? `reasoning:${turnId}` : `reasoning:${turnId}:${step}`;
        let lastReasoning = "";
        let lastContent = "";

        const stickyPeer = !hasExplicitUserPin && step > 0 ? lastPeerId : undefined;
        const stepPinPeer = hasExplicitUserPin ? userPinnedPeer : (stickyPeer ?? "auto");

        const result = await streamWithCompatRetries(
          conn,
          {
            model: modelId,
            messages,
            tools,
            temperature: baseTemperature,
            maxTokens: tokenLimits.maxTokens,
            pinPeerId: stepPinPeer,
            isStickyAutoPin: Boolean(stickyPeer),
          },
          compat,
          {
            onDelta({ content, reasoning }) {
              if (reasoning && reasoning !== lastReasoning) {
                lastReasoning = reasoning;
                lastReasoningId = stepReasoningId;
                emit({
                  type: "timeline.item",
                  sessionId: session.sessionId,
                  item: { type: "reasoning", id: stepReasoningId, text: reasoning },
                });
              }
              if (content && content !== lastContent) {
                lastContent = content;
                lastAssistantId = stepAssistantId;
                emit({
                  type: "timeline.item",
                  sessionId: session.sessionId,
                  item: { type: "assistant_message", id: stepAssistantId, text: content },
                });
              }
            },
          },
          controller.signal,
        );

        finalModel = result.model || finalModel;
        if (result.peerId) lastPeerId = result.peerId;
        if (result.freeTier) anyFreeTier = true;

        if (result.usage) {
          hasUsage = true;
          const stepPrompt = result.usage.promptTokens ?? 0;
          const stepCompletion = result.usage.completionTokens ?? 0;
          totalPromptTokens += stepPrompt;
          totalCompletionTokens += stepCompletion;
          totalCachedTokens += result.usage.cachedInputTokens ?? 0;
          lastStepPromptTokens = stepPrompt;
          lastStepCompletionTokens = stepCompletion;
        }

        if (result.reasoning) {
          reasoningSegments.push(result.reasoning);
          if (result.reasoning !== lastReasoning) {
            lastReasoningId = stepReasoningId;
            emit({
              type: "timeline.item",
              sessionId: session.sessionId,
              item: { type: "reasoning", id: stepReasoningId, text: result.reasoning },
            });
          }
        }

        if (result.content) {
          assistantSegments.push(result.content);
          if (result.content !== lastContent) {
            lastAssistantId = stepAssistantId;
            emit({
              type: "timeline.item",
              sessionId: session.sessionId,
              item: { type: "assistant_message", id: stepAssistantId, text: result.content },
            });
          }
        } else if (result.toolCalls.length === 0 && assistantSegments.length === 0) {
          emit({
            type: "timeline.item",
            sessionId: session.sessionId,
            item: { type: "assistant_message", id: stepAssistantId, text: "(empty response)" },
          });
        }

        if (result.toolCalls.length === 0) {
          break;
        }

        // Preserve encrypted reasoning_details for OpenAI/Anthropic/Gemini sellers without echoing
        // sentinel text, and preserve plaintext reasoning_content for DeepSeek/Kimi/Qwen sellers.
        const hasEncryptedDetail = result.reasoningDetails.some(
          (detail) => typeof detail.type === "string" && detail.type.includes("encrypted"),
        );
        messages.push({
          role: "assistant",
          content: result.content || null,
          tool_calls: result.toolCalls,
          ...(result.reasoningDetails.length > 0
            ? { reasoning_details: result.reasoningDetails }
            : {}),
          ...(!hasEncryptedDetail && result.reasoning
            ? { reasoning_content: result.reasoning }
            : {}),
        });

        let interruptedByDeny = false;

        for (const call of result.toolCalls) {
          if (controller.signal.aborted) break;
          const toolName = call.function.name;
          const parsedArgs = parseToolArgumentsStrict(call.function.arguments);
          const itemId = `tool:${turnId}:${step}:${call.id}`;

          if (!parsedArgs.ok) {
            const invalidDetail = buildRunningToolDetail(toolName, {}, session.persisted.cwd);
            emit({
              type: "timeline.item",
              sessionId: session.sessionId,
              item: {
                type: "tool_call",
                id: itemId,
                callId: call.id,
                name: toolName,
                detail: invalidDetail,
                status: "failed",
                error: { message: parsedArgs.error },
              },
            });
            messages.push({
              role: "tool",
              tool_call_id: call.id,
              content: `Error: ${parsedArgs.error}`,
            });
            continue;
          }

          let args = parsedArgs.args;
          let runningDetail = buildRunningToolDetail(toolName, args, session.persisted.cwd);

          emit({
            type: "timeline.item",
            sessionId: session.sessionId,
            item: {
              type: "tool_call",
              id: itemId,
              callId: call.id,
              name: toolName,
              detail: runningDetail,
              status: "running",
              error: null,
            },
          });

          if (!isToolAllowedInMode(mode, toolName)) {
            const deniedMsg = `Tool '${toolName}' is not permitted in ${mode} mode.`;
            emit({
              type: "timeline.item",
              sessionId: session.sessionId,
              item: {
                type: "tool_call",
                id: itemId,
                callId: call.id,
                name: toolName,
                detail: runningDetail,
                status: "failed",
                error: { message: deniedMsg },
              },
            });
            messages.push({ role: "tool", tool_call_id: call.id, content: `Error: ${deniedMsg}` });
            continue;
          }

          if (requiresPermission(mode, toolName)) {
            const response = await requestToolPermission(
              session,
              toolName,
              args,
              runningDetail,
              controller.signal,
            );
            if (response.behavior === "deny") {
              const deniedMsg = response.message || "User denied tool execution.";
              emit({
                type: "timeline.item",
                sessionId: session.sessionId,
                item: response.interrupt
                  ? {
                      type: "tool_call",
                      id: itemId,
                      callId: call.id,
                      name: toolName,
                      detail: runningDetail,
                      status: "canceled",
                      error: null,
                    }
                  : {
                      type: "tool_call",
                      id: itemId,
                      callId: call.id,
                      name: toolName,
                      detail: runningDetail,
                      status: "failed",
                      error: { message: deniedMsg },
                    },
              });
              messages.push({
                role: "tool",
                tool_call_id: call.id,
                content: `Permission denied: ${deniedMsg}`,
              });
              if (response.interrupt) {
                interruptedByDeny = true;
                break;
              }
              continue;
            }
            if (
              response.updatedInput &&
              typeof response.updatedInput === "object" &&
              !Array.isArray(response.updatedInput)
            ) {
              args = response.updatedInput as Record<string, unknown>;
              runningDetail = buildRunningToolDetail(toolName, args, session.persisted.cwd);
            }
          }

          const execResult = await executeWorkspaceTool(
            toolName,
            args,
            session.persisted.cwd,
            mergedEnv,
            controller.signal,
          );

          if (controller.signal.aborted) {
            emit({
              type: "timeline.item",
              sessionId: session.sessionId,
              item: {
                type: "tool_call",
                id: itemId,
                callId: call.id,
                name: toolName,
                detail: execResult.detail,
                status: "canceled",
                error: null,
              },
            });
            break;
          }

          emit({
            type: "timeline.item",
            sessionId: session.sessionId,
            item: execResult.ok
              ? {
                  type: "tool_call",
                  id: itemId,
                  callId: call.id,
                  name: toolName,
                  detail: execResult.detail,
                  status: "completed",
                  error: null,
                }
              : {
                  type: "tool_call",
                  id: itemId,
                  callId: call.id,
                  name: toolName,
                  detail: execResult.detail,
                  status: "failed",
                  error: { message: execResult.errorMessage ?? "Tool execution failed" },
                },
          });

          messages.push({
            role: "tool",
            tool_call_id: call.id,
            content: execResult.outputText,
          });
        }

        if (interruptedByDeny) {
          controller.abort();
          break;
        }

        if (step === MAX_TOOL_STEPS_PER_TURN - 1 && !controller.signal.aborted) {
          stoppedAtMaxSteps = true;
        }
      }

      if (controller.signal.aborted) {
        emit({
          type: "session.turn",
          sessionId: session.sessionId,
          turnId,
          state: "canceled",
        });
        return;
      }

      if (stoppedAtMaxSteps) {
        const noticeText = `Stopped after reaching the maximum of ${MAX_TOOL_STEPS_PER_TURN} tool steps in a single turn. Send another message to continue.`;
        const noticeId = `assistant:${turnId}:max_steps`;
        lastAssistantId = noticeId;
        assistantSegments.push(noticeText);
        emit({
          type: "timeline.item",
          sessionId: session.sessionId,
          item: { type: "assistant_message", id: noticeId, text: noticeText },
        });
      }

      const combinedUsage = hasUsage
        ? {
            promptTokens: totalPromptTokens,
            completionTokens: totalCompletionTokens,
            cachedInputTokens: totalCachedTokens || undefined,
            totalTokens: totalPromptTokens + totalCompletionTokens,
          }
        : undefined;

      const estimatedCost = anyFreeTier
        ? 0
        : estimateTurnCostUsd(
            summary,
            lastPeerId,
            combinedUsage?.promptTokens,
            combinedUsage?.completionTokens,
            combinedUsage?.cachedInputTokens,
          );

      const contextUsed = lastStepPromptTokens + lastStepCompletionTokens;
      const usage: ProviderUsage | undefined = combinedUsage
        ? {
            inputTokens: combinedUsage.promptTokens,
            cachedInputTokens: combinedUsage.cachedInputTokens,
            outputTokens: combinedUsage.completionTokens,
            ...(estimatedCost !== undefined ? { totalCostUsd: estimatedCost } : {}),
            ...(tokenLimits.contextWindow ? { contextWindowMaxTokens: tokenLimits.contextWindow } : {}),
            contextWindowUsedTokens: contextUsed > 0 ? contextUsed : combinedUsage.totalTokens,
          }
        : undefined;

      if (usage) {
        emit({ type: "session.usage", sessionId: session.sessionId, turnId, usage });
      }

      const elapsedMs = Date.now() - turnStartedAt;
      const metrics = buildTurnMetrics(finalModel, elapsedMs, combinedUsage, {
        peerId: lastPeerId,
        summary,
        estimatedCost,
        freeTier: anyFreeTier || undefined,
      });

      const finalAssistantText = assistantSegments.join("\n\n");
      const finalReasoningText = reasoningSegments.join("\n\n");

      const persistedTurn: PersistedTurn = {
        turnId,
        userMessageId,
        clientMessageId: prompt.clientMessageId,
        userText: displayText,
        userContent: messageContent,
        assistantMessageId: lastAssistantId,
        assistantText: finalAssistantText,
        ...(finalReasoningText && lastReasoningId
          ? { reasoningId: lastReasoningId, reasoningText: finalReasoningText }
          : {}),
        model: finalModel,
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
      if (!turnStarted) {
        const message = error instanceof Error ? error.message : String(error);
        emit({
          type: "session.prompt_result",
          sessionId: session.sessionId,
          clientMessageId: prompt.clientMessageId,
          result: { type: "failed", error: { message } },
        });
      } else if (controller.signal.aborted) {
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

      const mergedEnv = { ...launchEnv, ...session.config.env };
      let catalog: BuiltCatalog;
      try {
        catalog = await loadCatalog(mergedEnv, false);
      } catch {
        catalog = cachedCatalog?.built ?? {
          models: next.model ? [{ id: next.model, label: next.model }] : [],
          defaultModel: next.model,
          summaries: new Map(),
          aliasIndex: new Map(),
          totalTextModels: 0,
          healthyTextModels: 0,
        };
      }

      const summary = await resolveSummaryWithFallback(catalog, mergedEnv, next.model);

      if (summary?.supportsReasoning === false) {
        next.thinkingOption = "default";
      } else if (next.thinkingOption === "none" && isMandatoryReasoningModel(next.model)) {
        if (input.changes.thinkingOption === "none") {
          throw new Error(
            `Model ${next.model} requires reasoning and does not support thinkingOption "none".`,
          );
        }
        next.thinkingOption = "default";
      }

      session.persisted.model = next.model;
      session.persisted.mode = next.mode;
      session.persisted.thinkingOption = next.thinkingOption;
      session.persisted.peer = next.peer;
      session.persisted.temperature = next.temperature;
      session.persisted.updatedAt = new Date().toISOString();

      if (session.config.persist) {
        await deps.store.save(session.persisted);
      }

      emit({
        type: "session.config",
        sessionId: session.sessionId,
        config: buildConfigState(session, catalog, summary),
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

    if (session.activeTurn) {
      emit({
        type: "request.failed",
        requestId: input.requestId,
        error: { message: "Cannot revert while a turn is in progress. Interrupt it first." },
      });
      return;
    }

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

    try {
      session.persisted.turns = session.persisted.turns.slice(0, index);
      session.persisted.updatedAt = new Date().toISOString();
      if (session.config.persist) {
        await deps.store.save(session.persisted);
      }
      emitSessionMetrics(session);
      emit({ type: "request.completed", requestId: input.requestId });
    } catch (error) {
      emit({
        type: "request.failed",
        requestId: input.requestId,
        error: { message: error instanceof Error ? error.message : String(error) },
      });
    }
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
      case "session.permission": {
        const session = sessions.get(input.sessionId);
        if (!session) return;
        const resolver = session.pendingPermissions.get(input.permissionId);
        if (resolver) {
          session.pendingPermissions.delete(input.permissionId);
          emit({
            type: "session.permission_resolved",
            sessionId: input.sessionId,
            permissionId: input.permissionId,
          });
          resolver(input.response);
        }
        return;
      }
      case "session.interrupt": {
        const session = sessions.get(input.sessionId);
        if (session) {
          resolveAllPendingPermissions(session, "Interrupted");
          session.activeTurn?.controller.abort();
        }
        emit({ type: "request.completed", requestId: input.requestId });
        return;
      }
      case "session.revert":
        void handleRevert(input);
        return;
      case "session.archive": {
        const id = extractPersistenceId(input.persistence);
        void (async () => {
          try {
            if (id) await deps.store.setArchived(id, true);
            emit({ type: "request.completed", requestId: input.requestId });
          } catch (error) {
            emit({
              type: "request.failed",
              requestId: input.requestId,
              error: { message: error instanceof Error ? error.message : String(error) },
            });
          }
        })();
        return;
      }
      case "session.unarchive": {
        const id = extractPersistenceId(input.persistence);
        void (async () => {
          try {
            if (id) await deps.store.setArchived(id, false);
            emit({ type: "request.completed", requestId: input.requestId });
          } catch (error) {
            emit({
              type: "request.failed",
              requestId: input.requestId,
              error: { message: error instanceof Error ? error.message : String(error) },
            });
          }
        })();
        return;
      }
      case "session.close": {
        const session = sessions.get(input.sessionId);
        if (session) {
          resolveAllPendingPermissions(session, "Session closed");
          session.activeTurn?.controller.abort();
        }
        sessions.delete(input.sessionId);
        emit({ type: "session.closed", sessionId: input.sessionId });
        emit({ type: "request.completed", requestId: input.requestId });
        return;
      }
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
      if (unsubscribeSettings) {
        await unsubscribeSettings();
      }
      for (const controller of pendingRequests.values()) {
        controller.abort();
      }
      pendingRequests.clear();
      for (const session of sessions.values()) {
        resolveAllPendingPermissions(session, "Connection closed");
        session.activeTurn?.controller.abort();
      }
      sessions.clear();
      listeners.clear();
    },
  };
}

interface TurnCompatState {
  maxTokensParam: "max_tokens" | "max_completion_tokens";
  includeStreamOptions: boolean;
  disableTemperature: boolean;
  disableTools: boolean;
  reasoningEffort: string | undefined;
}

function stripReasoningReplayFromMessages(messages: ChatMessage[]): boolean {
  let stripped = false;
  for (const msg of messages) {
    if (msg.role === "assistant") {
      if (msg.reasoning_details) {
        delete msg.reasoning_details;
        stripped = true;
      }
      if (msg.tool_calls) {
        for (const call of msg.tool_calls) {
          if (call.extra_content) {
            delete call.extra_content;
            stripped = true;
          }
        }
      }
    }
  }
  return stripped;
}

function downgradeReasoningEffort(current: string | undefined, lowerMessage: string): string | undefined {
  if (!current) return undefined;
  if (lowerMessage.includes("mandatory") || current === "none") return undefined;
  if (current === "max" || current === "xhigh") return "high";
  if (current === "minimal") return "low";
  return undefined;
}

async function streamWithCompatRetries(
  conn: AntseedConnectionConfig,
  params: {
    model: string;
    messages: ChatMessage[];
    tools: ChatCompletionRequest["tools"];
    temperature?: number;
    maxTokens?: number;
    pinPeerId?: string;
    isStickyAutoPin: boolean;
  },
  compat: TurnCompatState,
  callbacks: ChatStreamCallbacks,
  signal: AbortSignal,
): Promise<ChatCompletionResult> {
  let pinPeerId = params.pinPeerId;
  let isStickyAutoPin = params.isStickyAutoPin;
  let strippedReasoningOnce = false;

  for (let attempt = 0; attempt <= MAX_COMPAT_RETRIES; attempt += 1) {
    const request: ChatCompletionRequest = {
      model: params.model,
      messages: params.messages,
      ...(!compat.disableTools && params.tools && params.tools.length > 0 ? { tools: params.tools } : {}),
      ...(compat.reasoningEffort ? { reasoningEffort: compat.reasoningEffort } : {}),
      ...(!compat.disableTemperature && params.temperature !== undefined
        ? { temperature: params.temperature }
        : {}),
      ...(params.maxTokens ? { maxTokens: params.maxTokens } : {}),
      maxTokensParam: compat.maxTokensParam,
      includeStreamOptions: compat.includeStreamOptions,
      pinPeerId,
    };

    try {
      return await streamChatCompletion(conn, request, callbacks, signal);
    } catch (error) {
      if (signal.aborted || attempt >= MAX_COMPAT_RETRIES) {
        throw error;
      }
      if (!(error instanceof AntseedHttpError)) {
        if (isStickyAutoPin) {
          pinPeerId = "auto";
          isStickyAutoPin = false;
          continue;
        }
        throw error;
      }

      const lower = `${error.errorCode ?? ""} ${error.errorType ?? ""} ${error.message} ${error.bodyText ?? ""}`.toLowerCase();

      if (error.status === 400) {
        const isEncryptedError =
          lower.includes("invalid_encrypted_content") ||
          (lower.includes("encrypted content") && lower.includes("could not be verified")) ||
          lower.includes("thought_signature") ||
          lower.includes("invalid signature in thinking block");

        if (isEncryptedError && !strippedReasoningOnce) {
          strippedReasoningOnce = true;
          if (stripReasoningReplayFromMessages(params.messages)) {
            continue;
          }
        }

        if (
          compat.maxTokensParam === "max_tokens" &&
          lower.includes("max_completion_tokens") &&
          params.maxTokens
        ) {
          compat.maxTokensParam = "max_completion_tokens";
          continue;
        }

        if (
          !compat.disableTemperature &&
          params.temperature !== undefined &&
          lower.includes("temperature") &&
          (lower.includes("unsupported") || lower.includes("not supported") || lower.includes("only the default"))
        ) {
          compat.disableTemperature = true;
          continue;
        }

        if (
          compat.reasoningEffort &&
          (lower.includes("reasoning_effort") ||
            lower.includes("reasoning effort") ||
            (lower.includes("reasoning") && lower.includes("mandatory")))
        ) {
          const nextEffort = downgradeReasoningEffort(compat.reasoningEffort, lower);
          if (nextEffort !== compat.reasoningEffort) {
            compat.reasoningEffort = nextEffort;
            continue;
          }
        }

        if (compat.includeStreamOptions && lower.includes("stream_options")) {
          compat.includeStreamOptions = false;
          continue;
        }

        if (
          !compat.disableTools &&
          params.tools &&
          params.tools.length > 0 &&
          (lower.includes("tools are not supported") ||
            lower.includes("does not support tools") ||
            lower.includes("tool_choice") ||
            lower.includes("function calling is not supported"))
        ) {
          compat.disableTools = true;
          continue;
        }
      }

      // If an auto-pinned sticky peer failed mid-turn (e.g. peer offline or rejected), fall back to auto routing.
      if (isStickyAutoPin && (error.status >= 500 || error.status === 404 || lower.includes("pinned peer"))) {
        pinPeerId = "auto";
        isStickyAutoPin = false;
        stripReasoningReplayFromMessages(params.messages);
        continue;
      }

      throw error;
    }
  }

  throw new Error("Antseed request exceeded compatibility retry budget");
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
): Pick<PersistedSession, "model" | "mode" | "thinkingOption" | "peer" | "temperature"> {
  let model = current.model;
  if (changes.model !== undefined) {
    if (changes.model === null) {
      model = undefined;
    } else {
      const trimmed = changes.model.trim();
      model = trimmed.length > 0 ? trimmed : undefined;
    }
  }

  let mode = current.mode && isAntseedModeId(current.mode) ? current.mode : DEFAULT_MODE;
  if (changes.mode !== undefined) {
    if (changes.mode === null) {
      mode = DEFAULT_MODE;
    } else if (isAntseedModeId(changes.mode)) {
      mode = changes.mode;
    } else {
      throw new Error(`Unsupported mode: ${changes.mode}`);
    }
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

  if (model && model !== current.model && changes.providerOptions?.peer === undefined) {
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

  return { model, mode, thinkingOption, peer, temperature };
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
            const info = await stat(part.path);
            if (info.size > MAX_UPLOADED_IMAGE_BYTES) {
              const note = `[Image omitted: ${part.fileName} exceeds 10MB limit (${info.size} bytes)]`;
              displayParts.push(note);
              chatParts.push({ type: "text", text: note });
              break;
            }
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

function adaptUserContentForModel(
  content: string | ChatContentPart[],
  supportsImage: boolean | undefined,
): string | ChatContentPart[] {
  if (supportsImage !== false || typeof content === "string") {
    return content;
  }
  const textParts = content.map((part) =>
    part.type === "image_url"
      ? "[Image omitted: selected model does not support image input]"
      : part.text,
  );
  return textParts.join("\n\n");
}

function buildOpenAiMessages(
  sessionSystemPrompt: string | undefined,
  defaultSystemPrompt: string,
  modeInstruction: string | undefined,
  history: readonly PersistedTurn[],
  currentUserContent: string | ChatContentPart[],
  supportsImage?: boolean,
): ChatMessage[] {
  const messages: ChatMessage[] = [];
  const systemParts = [
    defaultSystemPrompt.trim(),
    (modeInstruction ?? "").trim(),
    (sessionSystemPrompt ?? "").trim(),
  ].filter(Boolean);
  if (systemParts.length > 0) {
    messages.push({ role: "system", content: systemParts.join("\n\n") });
  }
  for (const turn of history) {
    messages.push({
      role: "user",
      content: adaptUserContentForModel(turn.userContent, supportsImage),
    });
    if (turn.assistantText) {
      messages.push({ role: "assistant", content: turn.assistantText });
    }
  }
  messages.push({
    role: "user",
    content: adaptUserContentForModel(currentUserContent, supportsImage),
  });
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

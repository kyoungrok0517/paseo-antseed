import type { PluginServerContext } from "@getpaseo/plugin/server";
import { testConnectionRpc } from "./shared/rpc";
import { antseedSettings, DEFAULT_ANTSEED_SETTINGS } from "./shared/settings";
import {
  fetchAntseedModels,
  inferConnectionMode,
  probeGatewayKeyInfo,
  resolveConnectionConfig,
  validateBaseUrl,
} from "./server/antseed-client";
import { buildCatalog } from "./server/catalog";
import { createAntseedProvider } from "./server/provider";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(antseedSettings);

  server.registerProvider(createAntseedProvider({ settings }));

  server.handle(testConnectionRpc, async (input) => {
    const startedAt = Date.now();
    const state = await settings.read();
    const current = state.status === "ready" ? state.values : DEFAULT_ANTSEED_SETTINGS;
    const effective = {
      ...current,
      ...(input.baseUrl !== undefined ? { baseUrl: input.baseUrl } : {}),
      ...(input.apiKey !== undefined ? { apiKey: input.apiKey } : {}),
    };

    const env = process.env as Record<string, string>;
    let baseUrl = effective.baseUrl;
    try {
      // Honor explicit form values when testing from Settings UI (so daemon env vars don't silently
      // mask the URL/key the user is trying to test).
      const conn =
        input.baseUrl !== undefined || input.apiKey !== undefined
          ? {
              baseUrl: validateBaseUrl(
                (input.baseUrl ?? current.baseUrl).trim() || DEFAULT_ANTSEED_SETTINGS.baseUrl,
              ),
              apiKey: (input.apiKey ?? current.apiKey).trim() || undefined,
            }
          : resolveConnectionConfig(effective, env);

      baseUrl = conn.baseUrl;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5_000);
      try {
        const [rawModels, keyInfo] = await Promise.all([
          fetchAntseedModels(conn, controller.signal),
          probeGatewayKeyInfo(conn, controller.signal),
        ]);

        if (keyInfo.authStatus === "invalid") {
          return {
            ok: false,
            baseUrl: conn.baseUrl,
            connectionMode: "gateway" as const,
            modelCount: 0,
            healthyModelCount: 0,
            latencyMs: Date.now() - startedAt,
            sampleModels: [],
            error: keyInfo.authError ?? "Gateway API key rejected (HTTP 401/403)",
          };
        }

        const built = buildCatalog(rawModels, effective);
        const connectionMode = inferConnectionMode(conn, keyInfo);

        const warnings: string[] = [];
        if (connectionMode === "buyer_direct") {
          warnings.push(
            "Connected directly to local Buyer. Gateway routing policies (max $/1M, budgets) and Console request logs are bypassed. Use http://127.0.0.1:8379 with a Gateway API key to route via Gateway.",
          );
        }
        if (
          (input.baseUrl !== undefined && env.ANTSEED_BASE_URL?.trim()) ||
          (input.apiKey !== undefined && (env.ANTSEED_API_KEY?.trim() || env.ANTSEED_GATEWAY_KEY?.trim()))
        ) {
          warnings.push(
            "Note: daemon environment variables (ANTSEED_BASE_URL / ANTSEED_API_KEY) override saved plugin settings at runtime.",
          );
        }

        return {
          ok: true,
          baseUrl: conn.baseUrl,
          connectionMode,
          ...(keyInfo.keyLabel ? { keyLabel: keyInfo.keyLabel } : {}),
          ...(keyInfo.workspaceName ? { workspaceName: keyInfo.workspaceName } : {}),
          modelCount: built.totalTextModels,
          healthyModelCount: built.healthyTextModels,
          latencyMs: Date.now() - startedAt,
          sampleModels: built.models.slice(0, 6).map((m) => m.id),
          ...(warnings.length > 0 ? { warning: warnings.join(" ") } : {}),
        };
      } finally {
        clearTimeout(timer);
      }
    } catch (error) {
      return {
        ok: false,
        baseUrl,
        connectionMode: "unknown" as const,
        modelCount: 0,
        healthyModelCount: 0,
        latencyMs: Date.now() - startedAt,
        sampleModels: [],
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });

  return () => {};
}

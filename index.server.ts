import type { PluginServerContext } from "@getpaseo/plugin/server";
import { testConnectionRpc } from "./shared/rpc";
import { antseedSettings, DEFAULT_ANTSEED_SETTINGS } from "./shared/settings";
import {
  fetchAntseedModels,
  inferConnectionMode,
  probeGatewayKeyInfo,
  resolveConnectionConfig,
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

    let baseUrl = effective.baseUrl;
    try {
      const conn = resolveConnectionConfig(effective, process.env as Record<string, string>);
      baseUrl = conn.baseUrl;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5_000);
      try {
        const [rawModels, keyInfo] = await Promise.all([
          fetchAntseedModels(conn, controller.signal),
          probeGatewayKeyInfo(conn, controller.signal),
        ]);
        const built = buildCatalog(rawModels, effective);
        const connectionMode = inferConnectionMode(conn, keyInfo);
        const warning =
          connectionMode === "buyer_direct"
            ? "Connected directly to local Buyer. Gateway routing policies (max $/1M, budgets) and Console request logs are bypassed. Use http://127.0.0.1:8379 with a Gateway API key to route via Gateway."
            : undefined;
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
          ...(warning ? { warning } : {}),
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

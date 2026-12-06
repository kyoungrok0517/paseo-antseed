import {
  type PluginSurfaceProps,
  useRpc,
  useSettings,
} from "@getpaseo/plugin/client";
import {
  ScrollView,
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useMutation } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { Text, View } from "react-native";
import { testConnectionRpc } from "../shared/rpc";
import {
  antseedSettings,
  DEFAULT_ANTSEED_BASE_URL,
  type AntseedSettings,
  type AntseedSortBy,
} from "../shared/settings";

const SORT_OPTIONS: readonly { label: string; value: AntseedSortBy }[] = [
  { label: "Peer availability & reputation", value: "peers" },
  { label: "Lowest price per 1M tokens", value: "price" },
  { label: "Model name (A-Z)", value: "name" },
];

const MAX_OUTPUT_TOKEN_OPTIONS: readonly { label: string; value: string }[] = [
  { label: "Auto (seller default)", value: "0" },
  { label: "4,096 tokens", value: "4096" },
  { label: "8,192 tokens", value: "8192" },
  { label: "16,384 tokens", value: "16384" },
  { label: "32,768 tokens", value: "32768" },
  { label: "65,536 tokens", value: "65536" },
];

type DraftRoutingMode = "gateway_ok" | "gateway_missing_key" | "direct_buyer";

function classifyDraftRouting(values: AntseedSettings): DraftRoutingMode {
  const hasKey = values.apiKey.trim().length > 0;
  const trimmed = values.baseUrl.trim();
  const isBuyerPort = trimmed === "" || /:8377(\/|$)/.test(trimmed);
  if (isBuyerPort && !hasKey) return "direct_buyer";
  if (!hasKey) return "gateway_missing_key";
  return "gateway_ok";
}

function isValidHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export function AntseedSettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const settings = useSettings(antseedSettings);
  const testConnection = useRpc(testConnectionRpc);
  const toast = useToast();

  const [draft, setDraft] = useState<AntseedSettings | null>(null);
  const [draftRevision, setDraftRevision] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [formEpoch, setFormEpoch] = useState(0);
  const [baseUrlError, setBaseUrlError] = useState<string | null>(null);
  const initializedRef = useRef(false);

  useEffect(() => {
    if (settings.status !== "ready") return;
    if (!initializedRef.current || (!dirty && draftRevision !== settings.revision)) {
      initializedRef.current = true;
      setDraft(settings.values);
      setDraftRevision(settings.revision);
      setDirty(false);
      setBaseUrlError(null);
      setFormEpoch((e) => e + 1);
    }
  }, [settings, dirty, draftRevision]);

  const probe = useMutation({
    mutationFn: testConnection,
    onSuccess(result) {
      if (result.ok) {
        const modeText = result.connectionMode === "gateway" ? "Gateway" : "Direct Buyer";
        toast.show(
          `Connected via ${modeText} (${result.healthyModelCount} healthy / ${result.modelCount} chat models, ${result.latencyMs}ms)`,
          { variant: result.connectionMode === "gateway" ? "success" : "warning" },
        );
      } else {
        toast.error(result.error ?? `Failed to connect to ${result.baseUrl}`);
      }
    },
    onError(error) {
      toast.error(error instanceof Error ? error.message : String(error));
    },
  });

  const styles = useMemo(
    () => ({
      root: {
        flex: 1,
        backgroundColor: theme.colors.surface0,
      },
      content: {
        padding: layout.compact ? 16 : 24,
        gap: 20,
      },
      statusText: {
        color: theme.colors.foreground,
        fontSize: 13,
      },
      mutedText: {
        color: theme.colors.foregroundMuted,
        fontSize: 13,
      },
      okText: {
        color: theme.colors.statusSuccess,
        fontSize: 13,
      },
      warnText: {
        color: theme.colors.statusWarning,
        fontSize: 13,
      },
      dangerText: {
        color: theme.colors.statusDanger,
        fontSize: 13,
      },
      sampleModels: {
        color: theme.colors.foregroundMuted,
        fontSize: 12,
        marginTop: 4,
      },
    }),
    [theme, layout.compact],
  );

  if (settings.status === "loading") {
    return (
      <View style={[styles.root, styles.content]}>
        <Text style={styles.mutedText}>Loading Antseed settings...</Text>
      </View>
    );
  }

  if (settings.status === "error") {
    return (
      <View style={[styles.root, styles.content]}>
        <SettingsSection title="Antseed">
          <SettingsCard>
            <SettingsRow label="Could not load settings" error={settings.error} />
            <SettingsAction
              label="Retry"
              actionLabel="Reload"
              onPress={() => {
                void settings.reload();
              }}
            />
          </SettingsCard>
        </SettingsSection>
      </View>
    );
  }

  if (settings.status === "invalid") {
    return (
      <View style={[styles.root, styles.content]}>
        <SettingsSection title="Antseed">
          <SettingsCard>
            <SettingsRow label="Stored settings are invalid" error={settings.error} />
            <SettingsAction
              label="Reset to defaults"
              hint="Restores default endpoint and model preferences"
              actionLabel="Reset"
              disabled={settings.saving}
              onPress={() => {
                void settings.reset().then((ok) => {
                  if (ok) toast.show("Antseed settings reset to defaults", { variant: "success" });
                });
              }}
            />
          </SettingsCard>
        </SettingsSection>
      </View>
    );
  }

  const current = draft ?? settings.values;
  const activeRevision = draftRevision ?? settings.revision;
  const routingMode = classifyDraftRouting(current);

  const updateDraft = <K extends keyof AntseedSettings>(key: K, value: AntseedSettings[K]) => {
    setDraft((prev) => ({ ...(prev ?? settings.values), [key]: value }));
    setDirty(true);
    if (key === "baseUrl") {
      setBaseUrlError(null);
    }
  };

  const handleSave = async () => {
    const trimmedUrl = current.baseUrl.trim() || DEFAULT_ANTSEED_BASE_URL;
    if (!isValidHttpUrl(trimmedUrl)) {
      setBaseUrlError("Enter a valid http:// or https:// URL");
      return;
    }

    const next: AntseedSettings = {
      ...current,
      baseUrl: trimmedUrl,
      apiKey: current.apiKey.trim(),
      defaultModel: current.defaultModel.trim(),
    };
    const ok = await settings.save(next, activeRevision);
    if (ok) {
      setDraft(next);
      setDirty(false);
      setFormEpoch((e) => e + 1);
      toast.show("Antseed settings saved", { variant: "success" });
    } else {
      toast.error("Failed to save Antseed settings — check connection or reload settings");
    }
  };

  const handleImmediateUpdate = async (patch: Partial<AntseedSettings>, message: string) => {
    const prev = current;
    const next: AntseedSettings = { ...current, ...patch };
    setDraft(next);
    if (!dirty) {
      const ok = await settings.save(next, settings.revision);
      if (ok) {
        toast.show(message, { variant: "success" });
      } else {
        setDraft(prev);
        toast.error("Failed to save Antseed settings");
      }
    } else {
      setDirty(true);
    }
  };

  const maxTokensSelectValue = MAX_OUTPUT_TOKEN_OPTIONS.some(
    (opt) => opt.value === String(current.maxOutputTokens),
  )
    ? String(current.maxOutputTokens)
    : "0";

  return (
    <ScrollView style={styles.root} contentContainerStyle={styles.content}>
      <SettingsSection title="Connection">
        <SettingsCard>
          <SettingsInput
            key={`baseUrl-${formEpoch}`}
            label="Antseed endpoint URL"
            hint="Recommended: Gateway http://127.0.0.1:8379 (enforces Gateway policies & Console logs). Local Buyer default is http://127.0.0.1:8377."
            placeholder="http://127.0.0.1:8379"
            initialValue={current.baseUrl}
            error={baseUrlError}
            onChangeText={(text) => updateDraft("baseUrl", text)}
          />
          <SettingsInput
            key={`apiKey-${formEpoch}`}
            label="Gateway API key (recommended)"
            hint="Required for Antseed Gateway (:8379). Leave empty only for local Buyer (:8377). You can also set ANTSEED_API_KEY in daemon env."
            placeholder="antseed_..."
            initialValue={current.apiKey}
            secureTextEntry
            onChangeText={(text) => updateDraft("apiKey", text)}
          />
          <SettingsRow label="Routing mode">
            <View>
              <Text style={routingMode === "gateway_ok" ? styles.okText : styles.warnText}>
                {routingMode === "gateway_ok"
                  ? "Antseed Gateway — Gateway policies, budgets & Console logs active"
                  : routingMode === "gateway_missing_key"
                    ? "Gateway API key empty — enter a key or configure ANTSEED_API_KEY in daemon env"
                    : "Direct Buyer (:8377) — Gateway policies & Console stats bypassed"}
              </Text>
              {routingMode !== "gateway_ok" ? (
                <Text style={styles.sampleModels}>
                  To enforce Gateway max $/1M limits and track usage in Console, create a Gateway API key and point to http://127.0.0.1:8379.
                </Text>
              ) : null}
            </View>
          </SettingsRow>
          <SettingsAction
            label="Save connection"
            hint={
              settings.saveError
                ? settings.saveError
                : dirty
                  ? "Unsaved changes — click Save to apply to Paseo"
                  : "Saved on this host"
            }
            error={settings.saveError}
            actionLabel={settings.saving ? "Saving..." : "Save"}
            disabled={settings.saving || !dirty}
            onPress={() => {
              void handleSave();
            }}
          />
          <SettingsAction
            label="Test connection"
            hint={
              dirty
                ? "Tests the current form values (click Save to persist)"
                : "Queries /v1/models and detects Gateway vs Direct Buyer"
            }
            actionLabel={probe.isPending ? "Testing..." : "Test"}
            disabled={probe.isPending}
            onPress={() => {
              probe.mutate({
                baseUrl: current.baseUrl,
                apiKey: current.apiKey,
              });
            }}
          />
          {probe.data ? (
            <SettingsRow label="Last connection check">
              <View>
                <Text
                  style={
                    !probe.data.ok
                      ? styles.dangerText
                      : probe.data.connectionMode === "gateway"
                        ? styles.okText
                        : styles.warnText
                  }
                >
                  {probe.data.ok
                    ? `${probe.data.connectionMode === "gateway" ? "Gateway" : "Direct Buyer"} reachable (${probe.data.healthyModelCount} healthy / ${probe.data.modelCount} chat models · ${probe.data.latencyMs}ms)`
                    : (probe.data.error ?? "Connection failed")}
                </Text>
                {probe.data.keyLabel || probe.data.workspaceName ? (
                  <Text style={styles.sampleModels}>
                    {[
                      probe.data.keyLabel ? `Key: ${probe.data.keyLabel}` : null,
                      probe.data.workspaceName ? `Workspace: ${probe.data.workspaceName}` : null,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </Text>
                ) : null}
                {probe.data.warning ? (
                  <Text style={styles.sampleModels}>{probe.data.warning}</Text>
                ) : null}
                {probe.data.ok && probe.data.sampleModels.length > 0 ? (
                  <Text style={styles.sampleModels}>
                    Sample: {probe.data.sampleModels.join(", ")}
                  </Text>
                ) : null}
              </View>
            </SettingsRow>
          ) : null}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Model catalog">
        <SettingsCard>
          <SettingsInput
            key={`defaultModel-${formEpoch}`}
            label="Default model (optional)"
            hint="Exact Antseed model ID (e.g. claude-opus-5.5, gpt-6.2-sol). Leave empty to auto-select."
            placeholder="Auto-select top model"
            initialValue={current.defaultModel}
            onChangeText={(text) => updateDraft("defaultModel", text)}
          />
          <SettingsSwitch
            label="Only show healthy models"
            hint="Hide models with no healthy Antseed seller peers"
            value={current.onlyHealthyModels}
            disabled={settings.saving}
            onValueChange={(value) => {
              void handleImmediateUpdate({ onlyHealthyModels: value }, "Saved");
            }}
          />
          <SettingsSelect
            label="Sort models by"
            hint="Order models appear in the Chat model picker"
            value={current.sortBy}
            options={SORT_OPTIONS}
            disabled={settings.saving}
            onValueChange={(value) => {
              void handleImmediateUpdate({ sortBy: value }, "Model sort updated");
            }}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Defaults">
        <SettingsCard>
          <SettingsSelect
            label="Max output tokens"
            hint="Auto leaves max_tokens unset to avoid rejecting lower-cap peers. Any fixed cap is automatically clamped to the peer/model lower-median limit."
            value={maxTokensSelectValue}
            options={MAX_OUTPUT_TOKEN_OPTIONS}
            disabled={settings.saving}
            onValueChange={(value) => {
              const parsed = Number.parseInt(value, 10);
              void handleImmediateUpdate(
                { maxOutputTokens: Number.isFinite(parsed) && parsed >= 0 ? parsed : 0 },
                "Max output tokens updated",
              );
            }}
          />
          <SettingsInput
            key={`systemPrompt-${formEpoch}`}
            label="Default system prompt (optional)"
            hint="Prepended to Antseed chat sessions when set"
            placeholder="Optional instructions for every Antseed chat"
            initialValue={current.systemPrompt}
            onChangeText={(text) => updateDraft("systemPrompt", text)}
          />
          <SettingsAction
            label="Save changes"
            hint={
              settings.saveError
                ? settings.saveError
                : dirty
                  ? "You have unsaved changes"
                  : "All changes saved"
            }
            error={settings.saveError}
            actionLabel={settings.saving ? "Saving..." : "Save"}
            disabled={settings.saving || !dirty}
            onPress={() => {
              void handleSave();
            }}
          />
          <SettingsAction
            label="Reset settings"
            hint="Restore default Antseed plugin configuration"
            actionLabel="Reset"
            disabled={settings.saving}
            onPress={() => {
              void settings.reset().then((ok) => {
                if (ok) {
                  initializedRef.current = false;
                  setDirty(false);
                  setFormEpoch((e) => e + 1);
                  toast.show("Antseed settings reset", { variant: "success" });
                }
              });
            }}
          />
        </SettingsCard>
      </SettingsSection>
    </ScrollView>
  );
}

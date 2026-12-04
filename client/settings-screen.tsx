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

export function AntseedSettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const settings = useSettings(antseedSettings);
  const testConnection = useRpc(testConnectionRpc);
  const toast = useToast();

  const [draft, setDraft] = useState<AntseedSettings | null>(null);
  const [draftRevision, setDraftRevision] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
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
    }
  }, [settings, dirty, draftRevision]);

  const probe = useMutation({
    mutationFn: testConnection,
    onSuccess(result) {
      if (result.ok) {
        toast.show(
          `Connected to ${result.baseUrl} (${result.healthyModelCount} healthy / ${result.modelCount} chat models, ${result.latencyMs}ms)`,
          { variant: "success" },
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

  const updateDraft = <K extends keyof AntseedSettings>(key: K, value: AntseedSettings[K]) => {
    setDraft((prev) => ({ ...(prev ?? settings.values), [key]: value }));
    setDirty(true);
    if (key === "baseUrl") {
      setBaseUrlError(null);
    }
  };

  const handleSave = async () => {
    const trimmedUrl = current.baseUrl.trim() || DEFAULT_ANTSEED_BASE_URL;
    if (!/^https?:\/\/.+/i.test(trimmedUrl)) {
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
      toast.show("Antseed settings saved", { variant: "success" });
    } else if (settings.saveError) {
      toast.error(settings.saveError);
    }
  };

  const handleToggleImmediate = async (key: "onlyHealthyModels", value: boolean) => {
    const next: AntseedSettings = { ...current, [key]: value };
    setDraft(next);
    if (!dirty) {
      const ok = await settings.save(next, settings.revision);
      if (ok) {
        toast.show("Saved", { variant: "success" });
      }
    } else {
      setDirty(true);
    }
  };

  const handleSortImmediate = async (value: AntseedSortBy) => {
    const next: AntseedSettings = { ...current, sortBy: value };
    setDraft(next);
    if (!dirty) {
      const ok = await settings.save(next, settings.revision);
      if (ok) {
        toast.show("Model sort updated", { variant: "success" });
      }
    } else {
      setDirty(true);
    }
  };

  return (
    <ScrollView style={styles.root} contentContainerStyle={styles.content}>
      <SettingsSection title="Connection">
        <SettingsCard>
          <SettingsInput
            label="Antseed endpoint URL"
            hint="Local buyer default is http://127.0.0.1:8377. Also supports an Antseed gateway URL."
            placeholder={DEFAULT_ANTSEED_BASE_URL}
            initialValue={current.baseUrl}
            error={baseUrlError}
            onChangeText={(text) => updateDraft("baseUrl", text)}
          />
          <SettingsInput
            label="Gateway API key (optional)"
            hint="Leave empty for local Antseed buyer. For a gateway, you can also set ANTSEED_API_KEY in daemon env."
            placeholder="Optional Bearer token"
            initialValue={current.apiKey}
            secureTextEntry
            onChangeText={(text) => updateDraft("apiKey", text)}
          />
          <SettingsAction
            label="Test connection"
            hint="Queries /v1/models on the configured endpoint"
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
                <Text style={probe.data.ok ? styles.okText : styles.dangerText}>
                  {probe.data.ok
                    ? `Reachable (${probe.data.healthyModelCount} healthy / ${probe.data.modelCount} chat models · ${probe.data.latencyMs}ms)`
                    : (probe.data.error ?? "Connection failed")}
                </Text>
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
            label="Default model (optional)"
            hint="Exact Antseed model ID (e.g. claude-opus-5.5, gpt-6.1-sol). Leave empty to auto-select."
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
              void handleToggleImmediate("onlyHealthyModels", value);
            }}
          />
          <SettingsSelect
            label="Sort models by"
            hint="Order models appear in the Chat model picker"
            value={current.sortBy}
            options={SORT_OPTIONS}
            disabled={settings.saving}
            onValueChange={(value) => {
              void handleSortImmediate(value);
            }}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Defaults">
        <SettingsCard>
          <SettingsInput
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

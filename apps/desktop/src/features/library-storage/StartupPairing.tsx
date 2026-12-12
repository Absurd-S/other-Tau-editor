import { useEffect, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { ArrowLeft, Cloud } from "lucide-react";
import { Button } from "@tau/ui";
import { isProviderFormComplete } from "@tau/plugins";
import { resolvePluginMetadata } from "@tau/plugins/center";
import { openPairingProvider, type PairingProvider } from "@/app/plugins/pairing-provider";
import {
  scanLocalPlugins,
  setLocalPluginEnabled,
  stagePluginRelease,
} from "@/commands/plugin-local";
import { InstallButton } from "@/features/plugins/components/PluginParts";
import { ProviderFormView, useStoredConfig } from "@/features/plugins/components/ProviderFormView";
import { installState } from "@/features/plugins/model";
import { usePluginCatalog } from "@/features/plugins/queries";
import { PairLibrarySection } from "@/features/settings/sections/PairLibrarySection";
import { saveProviderConfig } from "@/services/storage-providers";
import { useLibraryStorageI18n } from "./i18n";
import { Banner, GateHeading, OptionRow, Options } from "./parts";

export default function StartupPairing({
  parent,
  name,
  onBack,
}: {
  parent: string;
  name: string;
  onBack(): void;
}) {
  const { t, locale } = useLibraryStorageI18n();
  const [busy, setBusy] = useState(false);
  const [provider, setProvider] = useState<PairingProvider>();
  const [failure, setFailure] = useState("");
  const [editing, setEditing] = useState(false);
  const catalog = usePluginCatalog();
  const local = useQuery({
    queryKey: ["plugins", "startup-sync"],
    queryFn: scanLocalPlugins,
    retry: false,
    gcTime: 0,
  });
  const selection = useMutation({
    mutationFn: async ({ id, releaseId }: { id: string; releaseId?: string }) => {
      if (releaseId) {
        const installed = await stagePluginRelease(releaseId, crypto.randomUUID());
        if (installed.id !== id) throw new Error(t("pair.unavailable"));
      }
      const snapshot = await local.refetch({ throwOnError: true });
      const entry = snapshot.data?.entries.find(item => item.id === id);
      if (!entry?.manifest?.categories?.includes("sync"))
        throw new Error(entry?.error || t("pair.unavailable"));
      if (!entry.enabled) await setLocalPluginEnabled(id, true);
      return entry.manifest;
    },
  });
  const manifest = selection.data;
  useEffect(() => {
    if (!manifest) return;
    const controller = new AbortController();
    void openPairingProvider(manifest, controller.signal).then(
      result => {
        if (controller.signal.aborted) return;
        if (result) setProvider(result);
        else setFailure(t("pair.unavailable"));
      },
      error => {
        if (!controller.signal.aborted)
          setFailure(error instanceof Error ? error.message : String(error));
      }
    );
    return () => controller.abort();
  }, [manifest, t]);

  const installed =
    local.data?.entries.flatMap(entry =>
      entry.manifest?.categories?.includes("sync")
        ? [{ ...entry, ...resolvePluginMetadata(entry.manifest, locale) }]
        : []
    ) ?? [];
  const available =
    catalog.data?.items.filter(
      entry =>
        entry.categories?.includes("sync") &&
        entry.compatible &&
        !local.data?.entries.some(item => item.id === entry.pluginId)
    ) ?? [];
  const error = failure || selection.error?.message || local.error?.message;
  const stored = useStoredConfig("sync", provider?.context.pluginId ?? "");
  const configured = provider && isProviderFormComplete(provider.form, stored);

  return (
    <>
      <GateHeading title={t("action.pair")} lead={t("pair.description")} />
      {!manifest && local.data && (
        <div inert={selection.isPending}>
          <Options>
            {installed.map(entry => (
              <OptionRow
                key={entry.id}
                icon={Cloud}
                title={entry.name}
                description={entry.description}
                action={
                  <Button size="sm" onClick={() => selection.mutate({ id: entry.id })}>
                    {t(entry.enabled ? "pair.choose" : "pair.enable")}
                  </Button>
                }
              />
            ))}
            {available.map(entry => {
              const display = resolvePluginMetadata(entry, locale);
              return (
                <OptionRow
                  key={entry.pluginId}
                  icon={Cloud}
                  title={display.name}
                  description={display.description}
                  action={
                    <InstallButton
                      name={display.name}
                      state={installState(entry, undefined, undefined)}
                      onInstall={target =>
                        selection.mutate({ id: target.pluginId, releaseId: target.releaseId })
                      }
                    />
                  }
                />
              );
            })}
          </Options>
          {!catalog.loading && !catalog.error && !installed.length && !available.length && (
            <p>{t("pair.empty")}</p>
          )}
          {catalog.error && <Banner tone="danger">{catalog.error}</Banner>}
        </div>
      )}
      {!error &&
        (local.isPending || selection.isPending || (manifest ? !provider : catalog.loading)) && (
          <p role="status">{t("pair.loading")}</p>
        )}
      {error && <Banner tone="danger">{error}</Banner>}
      {provider && (
        <div className="space-y-4">
          <div className="flex items-center gap-2">
            <h2 className="flex-1 font-medium">{provider.title}</h2>
            {configured && (
              <Button size="sm" disabled={busy} onClick={() => setEditing(!editing)}>
                {t(editing ? "action.cancel" : "pair.edit")}
              </Button>
            )}
          </div>
          {(!configured || editing) && (
            <ProviderFormView
              context={provider.context}
              form={provider.form}
              binding={{
                stored,
                layout: "inline",
                persist: async config => {
                  await saveProviderConfig("sync", provider.context.pluginId, config);
                  setEditing(false);
                },
              }}
            />
          )}
          <div hidden={!configured || editing}>
            <PairLibrarySection
              providerId={provider.context.pluginId}
              ready={Boolean(configured && !editing)}
              startup={{ parent, name, onBusyChange: setBusy }}
            />
          </div>
        </div>
      )}
      <div className="mt-4 flex gap-2">
        <Button
          variant="ghost"
          icon={ArrowLeft}
          disabled={busy || selection.isPending}
          onClick={() => {
            if (!manifest) return onBack();
            setProvider(undefined);
            setEditing(false);
            setFailure("");
            selection.reset();
          }}
        >
          {t(manifest ? "pair.change" : "pair.back")}
        </Button>
        {!manifest && (local.isError || catalog.error) && (
          <Button
            onClick={() => {
              void local.refetch();
              catalog.refresh();
            }}
          >
            {t("action.retry")}
          </Button>
        )}
      </div>
    </>
  );
}

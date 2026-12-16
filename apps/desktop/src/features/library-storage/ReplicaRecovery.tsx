import { lazy, Suspense, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { CloudDownload, Copy, Database, History } from "lucide-react";
import { Button, Input, ToastHost } from "@tau/ui";
import { readLibraryCatalog, recoverReplica } from "@/commands/library-storage";
import type {
  LibraryCatalogSnapshot,
  LibraryLocation,
  ReplicaRecoveryAction,
  ReplicaRecoveryResult,
} from "@/commands/contracts/library-storage";
import useSettingStore from "@/stores/useSettingStore";
import { LIBRARY_CATALOG_QUERY, activateLibrary } from "./catalog";
import { libraryFailure } from "./errors";
import { useLibraryStorageI18n } from "./i18n";
import { libraryDisplayName, parentDirectory } from "./move-state";
import { Banner, GateFrame, GateHeading, Options, OptionRow, RawError } from "./parts";

const StartupPairing = lazy(() => import("./StartupPairing"));

export function ReplicaRecovery({
  location,
  catalog,
  onRetry,
  table,
}: {
  location: LibraryLocation;
  catalog: LibraryCatalogSnapshot;
  onRetry(): void;
  table: string;
}) {
  const { t } = useLibraryStorageI18n();
  const queries = useQueryClient();
  const name = libraryDisplayName(location.name);
  const [copyName, setCopyName] = useState(t("recover.newName", { name }));
  const [step, setStep] = useState<"choose" | "copy" | "pair">("choose");
  const [preview, setPreview] = useState<Extract<ReplicaRecoveryResult, { kind: "preview" }>>();
  const [busy, setBusy] = useState<ReplicaRecoveryAction["kind"]>();
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const current = () => useSettingStore.getState().setting.database.active === location.name;
  const run = async (action: ReplicaRecoveryAction) => {
    if (busy) return;
    setError("");
    setPreview(undefined);
    setBusy(action.kind);
    try {
      const result = await recoverReplica(location, action);
      if (!current()) return;
      if (result.kind === "preview") setPreview(result);
      if (result.kind === "repair") onRetry();
      if (result.kind === "pair") setStep("pair");
      if (result.kind === "copy") {
        const refreshed = await readLibraryCatalog();
        if (!current()) return;
        queries.setQueryData(LIBRARY_CATALOG_QUERY, refreshed);
        activateLibrary(result.location, refreshed);
      }
    } catch (failure) {
      const issue = libraryFailure(failure);
      setError(
        issue.message.includes("REPLICA_BACKUP_FAILED")
          ? t("recover.backupFailed")
          : issue.message.includes("REPLICA_PLAN_STALE")
            ? t("recover.stale")
            : action.kind === "preview"
              ? t("recover.unavailable")
              : issue.code
                ? issue.message
                : t("recover.failed")
      );
    } finally {
      setBusy(undefined);
    }
  };
  if (step === "pair")
    return (
      <GateFrame footer={<ToastHost />}>
        <Suspense fallback={<p role="status">{t("pair.loading")}</p>}>
          <StartupPairing
            parent={
              location.layout === "legacy" ? catalog.defaultParent : parentDirectory(location.root)
            }
            name={copyName}
            onBack={() => setStep("choose")}
          />
        </Suspense>
      </GateFrame>
    );
  const others = catalog.libraries.filter(item => item.name !== location.name);
  const summary = "REPLICA_UNTRACKED_WRITE" + (table ? " · " + table : "");
  return (
    <GateFrame>
      <GateHeading title={t("recover.title", { name })} lead={t("recover.lead")} />
      <div className="grid gap-4" aria-busy={Boolean(busy)}>
        {preview ? (
          <>
            <Banner tone="warn">
              {t("recover.impact", { count: preview.affected.length })}
              <RawError>{[...new Set(preview.affected)].join(" · ")}</RawError>
            </Banner>
            <div className="flex gap-2">
              <Button onClick={() => setPreview(undefined)}>{t("action.cancel")}</Button>
              <Button
                variant="primary"
                onClick={() => void run({ kind: "repair", token: preview.token })}
              >
                {t("recover.confirm")}
              </Button>
            </div>
          </>
        ) : step === "copy" ? (
          <>
            <Banner tone="info">{t("recover.localImpact")}</Banner>
            <label className="grid gap-2">
              {t("name.label")}
              <Input
                value={copyName}
                readOnly={!!busy}
                onChange={event => setCopyName(event.target.value)}
              />
            </label>
            <div className="flex gap-2">
              <Button
                disabled={!!busy}
                onClick={() => {
                  setStep("choose");
                  setError("");
                }}
              >
                {t("action.cancel")}
              </Button>
              <Button
                variant="primary"
                disabled={!!busy || !copyName.trim()}
                onClick={() => void run({ kind: "copy", name: copyName })}
              >
                {t("recover.create")}
              </Button>
            </div>
          </>
        ) : (
          <Options>
            <OptionRow
              icon={History}
              title={t("recover.repair")}
              description={t("recover.repairBody")}
              action={
                <Button
                  size="sm"
                  variant="primary"
                  disabled={!!busy}
                  onClick={() => void run({ kind: "preview" })}
                >
                  {t("recover.check")}
                </Button>
              }
            />
            <OptionRow
              icon={CloudDownload}
              title={t("recover.remote")}
              description={t("recover.remoteBody")}
              action={
                <Button size="sm" disabled={!!busy} onClick={() => void run({ kind: "pair" })}>
                  {t("recover.pair")}
                </Button>
              }
            />
            <OptionRow
              icon={Copy}
              title={t("recover.local")}
              description={t("recover.localBody")}
              action={
                <Button size="sm" disabled={!!busy} onClick={() => setStep("copy")}>
                  {t("recover.copy")}
                </Button>
              }
            />
          </Options>
        )}
        {busy && (
          <p role="status">
            {t(
              busy === "preview"
                ? "recover.checking"
                : busy === "repair"
                  ? "recover.repairing"
                  : "recover.preparing"
            )}
          </p>
        )}
        {error && <Banner tone="danger">{error}</Banner>}
        {!preview && step === "choose" && (
          <>
            {others.length > 0 && (
              <div className="text-tau-meta text-ink-2 flex flex-wrap items-center gap-2">
                {t("offline.others")}
                {others.map(item => (
                  <Button
                    size="sm"
                    icon={Database}
                    key={item.id}
                    disabled={!!busy}
                    onClick={() => activateLibrary(item, catalog)}
                  >
                    {libraryDisplayName(item.name)}
                  </Button>
                ))}
              </div>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <Button size="sm" variant="ghost" disabled={!!busy} onClick={onRetry}>
                {t("action.retry")}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(summary);
                    setCopied(true);
                  } catch {
                    setError(summary);
                  }
                }}
              >
                {t(copied ? "recover.copied" : "recover.diagnostics")}
              </Button>
            </div>
          </>
        )}
      </div>
    </GateFrame>
  );
}

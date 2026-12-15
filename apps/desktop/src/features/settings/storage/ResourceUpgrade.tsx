import { useCallback, useEffect, useRef, useState } from "react";
import { Button, ConfirmDialog, SettingRow } from "@tau/ui";
import type {
  LibraryFileContext,
  ResourceUpgradeStatus,
} from "@/commands/contracts/library-storage";
import { readLibraryFileContext, upgradeLibraryResources } from "@/commands/library-storage";
import { SettingsGroup } from "../components/SettingsGroup";
import { storageTranslator, useStorageI18n } from "./i18n";

export function ResourceUpgrade() {
  useStorageI18n();
  const { t } = storageTranslator;
  const [context, setContext] = useState<LibraryFileContext>();
  const [progress, setProgress] = useState<ResourceUpgradeStatus>();
  const [error, setError] = useState("");
  const [confirm, setConfirm] = useState(false);
  const [pending, setPending] = useState(false);
  const view = useRef({ generation: 0 });
  const report = useCallback(
    (failure: unknown) =>
      setError(
        t("upgrade.error") + " " + (failure instanceof Error ? failure.message : String(failure))
      ),
    [t]
  );

  useEffect(() => {
    const current = view.current;
    const token = ++current.generation;
    void readLibraryFileContext()
      .then(async scope => {
        const status = await upgradeLibraryResources(scope, "status");
        if (token === current.generation) {
          setContext(scope);
          setProgress(status);
        }
      })
      .catch(failure => {
        if (token === current.generation) report(failure);
      });
    return () => {
      current.generation++;
    };
  }, [report]);
  async function run(action: "start" | "pause" | "undo") {
    if (!context || !progress) return;
    const current = view.current;
    const token = ++current.generation;
    setPending(true);
    setError("");
    try {
      let status = await upgradeLibraryResources(context, action, progress.run);
      while (token === current.generation) {
        setProgress(status);
        if (status.phase !== "running") break;
        status = await upgradeLibraryResources(context, "next", status.run);
      }
    } catch (failure) {
      if (token === current.generation) {
        report(failure);
        const latest = await upgradeLibraryResources(context, "status").catch(() => undefined);
        if (latest && token === current.generation) setProgress(latest);
      }
    } finally {
      if (token === current.generation) setPending(false);
    }
  }
  const phase = progress?.phase;
  const active = phase === "running";
  const undo = progress?.mode === "undo";
  const label = active
    ? t(undo ? "upgrade.undoing" : "upgrade.running")
    : phase === "paused"
      ? t("upgrade.paused")
      : phase === "done"
        ? t(undo ? "upgrade.undone" : "upgrade.done")
        : (context?.databaseName ?? t("upgrade.title"));
  const issues = progress?.issues;
  return (
    <SettingsGroup title={t("upgrade.title")} description={t("upgrade.hint")}>
      <SettingRow
        title={label}
        description={
          progress && phase !== "idle"
            ? t("upgrade.progress", { checked: progress.checked, changed: progress.changed })
            : undefined
        }
      >
        {progress?.canUndo && phase === "done" && (
          <Button size="sm" variant="ghost" disabled={pending} onClick={() => setConfirm(true)}>
            {t("upgrade.undo")}
          </Button>
        )}
        <Button
          size="sm"
          disabled={!progress || (pending && !active)}
          onClick={() => void run(active ? "pause" : "start")}
        >
          {active
            ? t("upgrade.pause")
            : phase === "paused"
              ? t("upgrade.resume")
              : phase === "done"
                ? t("upgrade.retry")
                : t("upgrade.start")}
        </Button>
      </SettingRow>
      {error && (
        <p role="alert" className="text-tau-meta text-ink-2 px-3 py-2">
          {error}
        </p>
      )}
      {issues && progress.examples.length > 0 && (
        <div className="text-tau-meta text-ink-2 px-3 py-2">
          <p>{t("upgrade.kept")}</p>
          {(["missing", "changed", "busy", "invalid", "excluded"] as const).map(
            reason =>
              issues[reason] > 0 && (
                <p key={reason}>
                  {t(`upgrade.${reason}`)} ({issues[reason]}){" "}
                  {progress.examples
                    .filter(item => item.reason === reason)
                    .map(item => item.table + " #" + item.key)
                    .join(", ")}
                </p>
              )
          )}
        </div>
      )}
      <ConfirmDialog
        open={confirm}
        onOpenChange={setConfirm}
        title={t("upgrade.undo")}
        context={context?.databaseName}
        description={t("upgrade.undoHint")}
        confirmText={t("upgrade.undo")}
        onConfirm={() => {
          void run("undo");
        }}
      />
    </SettingsGroup>
  );
}

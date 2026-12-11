import { Layers, Zap } from "lucide-react";
import { useId } from "react";
import { cn } from "@tau/ui";
import { StatusChip } from "./StatusChip";
import { useSyncI18n } from "../sync/i18n";

export type DesktopSyncMode = "incremental" | "overwrite";

export function SyncModeSelector({
  mode,
  lockedToIncremental,
  providerLabel,
  realtimeCapable,
  onChange,
}: {
  mode: DesktopSyncMode;
  lockedToIncremental: boolean;
  providerLabel?: string;
  realtimeCapable?: boolean;
  onChange(mode: DesktopSyncMode): void;
}) {
  const { t } = useSyncI18n();
  const name = useId();
  const incSelected = mode === "incremental";
  const owSelected = mode === "overwrite";

  return (
    <section className="mb-6">
      <div className="mb-2.5 flex items-center justify-between gap-2">
        <h3 className="text-tau-body text-ink-1 font-semibold">{t("mode.title")}</h3>
        {providerLabel && (
          <StatusChip tone="ok">
            {realtimeCapable
              ? `${providerLabel} · ${t("automatic.triggerRealtime")}`
              : providerLabel}
          </StatusChip>
        )}
      </div>
      <div
        role="radiogroup"
        aria-label={t("mode.title")}
        className="grid grid-cols-1 gap-2.5 sm:grid-cols-2"
      >
        <label
          className={cn(
            "bg-surface flex cursor-pointer items-center justify-between gap-3 rounded-[14px] border px-3.5 py-3 text-left transition-colors has-[:focus-visible]:shadow-[var(--tau-focus-ring)]",
            incSelected
              ? "border-accent shadow-[0_0_0_1px_var(--tau-accent)]"
              : "border-line-1 hover:border-ink-3"
          )}
        >
          <input
            type="radio"
            name={name}
            value="incremental"
            checked={incSelected}
            onChange={() => onChange("incremental")}
            className="sr-only"
          />
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="bg-accent-soft text-accent-text grid size-8 shrink-0 place-items-center rounded-[10px]">
              <Zap size={16} strokeWidth={1.85} />
            </span>
            <div className="min-w-0">
              <div className="text-tau-body text-ink-1 flex items-center gap-1.5 font-semibold">
                <span>{t("mode.incremental.title")}</span>
                <StatusChip tone="accent">{t("mode.incremental.badge")}</StatusChip>
              </div>
              <div className="text-tau-sm text-ink-2 mt-0.5 truncate">
                {t("mode.incremental.desc")}
              </div>
            </div>
          </div>
          <span
            aria-hidden
            className={cn(
              "grid size-4 shrink-0 place-items-center rounded-full border-2",
              incSelected ? "border-accent" : "border-line-1"
            )}
          >
            {incSelected && <span className="bg-accent size-2 rounded-full" />}
          </span>
        </label>

        <label
          title={lockedToIncremental ? t("mode.lockedHint") : undefined}
          className={cn(
            "bg-surface flex items-center justify-between gap-3 rounded-[14px] border px-3.5 py-3 text-left transition-colors has-[:focus-visible]:shadow-[var(--tau-focus-ring)]",
            lockedToIncremental
              ? "border-line-2 cursor-not-allowed opacity-55"
              : owSelected
                ? "border-accent cursor-pointer shadow-[0_0_0_1px_var(--tau-accent)]"
                : "border-line-1 hover:border-ink-3 cursor-pointer"
          )}
        >
          <input
            type="radio"
            name={name}
            value="overwrite"
            checked={owSelected}
            disabled={lockedToIncremental}
            onChange={() => onChange("overwrite")}
            className="sr-only"
          />
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="bg-info-soft text-info grid size-8 shrink-0 place-items-center rounded-[10px]">
              <Layers size={16} strokeWidth={1.85} />
            </span>
            <div className="min-w-0">
              <div className="text-tau-body text-ink-1 font-semibold">
                {t("mode.overwrite.title")}
              </div>
              <div className="text-tau-sm text-ink-2 mt-0.5 truncate">
                {lockedToIncremental ? t("mode.lockedHint") : t("mode.overwrite.desc")}
              </div>
            </div>
          </div>
          <span
            aria-hidden
            className={cn(
              "grid size-4 shrink-0 place-items-center rounded-full border-2",
              owSelected ? "border-accent" : "border-line-1"
            )}
          >
            {owSelected && <span className="bg-accent size-2 rounded-full" />}
          </span>
        </label>
      </div>
    </section>
  );
}

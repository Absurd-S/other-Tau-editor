import { ProgressBar } from "@tau/ui";
import {
  describeReplicaProgress,
  type ReplicaSyncProgress,
} from "@tau/database-replication/progress";
import { syncTranslator, useSyncI18n } from "../sync/i18n";

export function ReplicaProgress({ progress }: { progress?: ReplicaSyncProgress }) {
  useSyncI18n();
  if (!progress) return null;
  const { label, value } = describeReplicaProgress(
    progress,
    syncTranslator.t(`progress.${progress.stage}`),
    time => syncTranslator.t("progress.remaining", { time }),
    amount => syncTranslator.t("progress.parts", { amount })
  );
  if (value === undefined) {
    return (
      <p role="status" className="text-tau-sm text-ink-2">
        {label}
      </p>
    );
  }

  const hasCount = Boolean(
    (progress.rowsTotal && !progress.total) ||
    (progress.completed !== undefined && (progress.completed || progress.total))
  );
  const parts = label.split(" · ");
  const stageText = parts[0] ?? label;
  const countText = hasCount ? parts[1] : undefined;
  const metaParts = parts.slice(hasCount ? 2 : 1);
  const percent = Math.min(100, Math.max(0, value));
  const scale = progress.stage === "syncing-resources" ? 10 : 1;
  const percentText = `${Math.floor(percent * scale) / scale}%`;

  return (
    <div className="space-y-2.5 text-left">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <div className="flex min-w-0 items-baseline gap-2">
          <span role="status" className="text-tau-meta text-ink-1 font-medium">
            {stageText}
          </span>
          {countText && <span className="text-tau-sm text-ink-2 tabular-nums">{countText}</span>}
        </div>
        <div className="text-tau-sm text-ink-3 flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5 tabular-nums">
          {metaParts.map(item => (
            <span key={item}>{item}</span>
          ))}
          <span className="text-ink-1 font-semibold">{percentText}</span>
        </div>
      </div>
      <ProgressBar value={percent} label={label} />
    </div>
  );
}

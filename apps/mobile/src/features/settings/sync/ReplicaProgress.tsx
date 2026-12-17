import {
  describeReplicaProgress,
  type ReplicaSyncProgress,
} from "@tau/database-replication/progress";
import { describeLocalVerification } from "./format";
import { useSyncI18n } from "./i18n";

export function ReplicaProgress({
  progress,
  fallbackStage,
  lastSyncedLine,
}: {
  progress?: ReplicaSyncProgress;
  fallbackStage?: ReplicaSyncProgress["stage"];
  lastSyncedLine?: string;
}) {
  const { t, locale } = useSyncI18n();
  const effective = progress ?? (fallbackStage ? { stage: fallbackStage } : undefined);
  if (!effective) return null;

  const { label, value } = describeReplicaProgress(
    effective,
    t(`progress.${effective.stage}`),
    time => t("progress.remaining", { time }),
    amount => t("progress.parts", { amount })
  );

  const clamped = value === undefined ? undefined : Math.max(0, Math.min(100, value));
  const scale = effective.stage === "syncing-resources" ? 10 : 1;
  const percent = clamped === undefined ? undefined : Math.floor(clamped * scale) / scale;
  const verification = describeLocalVerification(effective, { t, locale });
  const [stage, ...details] = verification
    ? [verification.title, verification.count].filter(Boolean)
    : label.split(" · ");
  if (effective.saved !== undefined)
    details.push(t("progress.saved", { amount: String(effective.saved) }));

  return (
    <div className="mt-2.5 space-y-1.5 text-left tabular-nums">
      <div className="text-tau-sm flex items-start justify-between gap-2">
        <span role="status" className="text-ink-2 min-w-0 text-pretty">
          {stage}
        </span>
        {percent !== undefined && (
          <span className="text-accent-text shrink-0 font-semibold">{percent}%</span>
        )}
      </div>
      {details.length > 0 && (
        <div className="text-tau-micro text-ink-2 text-pretty [overflow-wrap:anywhere]">
          {details.join(" · ")}
        </div>
      )}
      <div
        role="progressbar"
        aria-valuenow={percent}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label={[stage, ...details].join(" · ")}
        className="bg-hover h-[5px] w-full overflow-hidden rounded-full"
      >
        {clamped === undefined ? (
          <div className="bg-accent sync-progress-indeterminate h-full rounded-full" />
        ) : (
          <div
            className="bg-accent h-full rounded-full transition-[width] duration-200"
            style={{ width: `${clamped}%` }}
          />
        )}
      </div>
      {lastSyncedLine && (
        <div className="text-ink-3 text-tau-micro flex justify-end">
          <span>{lastSyncedLine}</span>
        </div>
      )}
    </div>
  );
}

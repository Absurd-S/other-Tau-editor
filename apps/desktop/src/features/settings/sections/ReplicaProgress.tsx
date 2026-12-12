import { ProgressStatus } from "@tau/ui";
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
  return value === undefined ? (
    <p role="status" className="text-tau-sm text-ink-2">
      {label}
    </p>
  ) : (
    <ProgressStatus
      label={label}
      value={value}
      fractionDigits={progress.stage === "syncing-resources" ? 1 : 0}
    />
  );
}

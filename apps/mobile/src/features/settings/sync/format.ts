import type { ReplicaSyncProgress } from "@tau/database-replication/progress";
import type { SyncLocale } from "./i18n";

export function describeLocalVerification(
  progress: ReplicaSyncProgress | undefined,
  { locale, t }: SyncLocale
) {
  if (progress?.stage !== "verifying-facts") return;
  const { completed, total } = progress;
  const amount = completed?.toLocaleString(locale);
  return {
    title: t("progress.verifying-facts"),
    count:
      amount === undefined
        ? ""
        : t("progress.scannedRecords", {
            amount: total ? `${amount} / ${total.toLocaleString(locale)}` : amount,
          }),
  };
}

export function formatSyncFileSize(size: number | null, locale: string): string {
  if (!size || size <= 0) return "";
  const format = (value: number, digits: number) =>
    value.toLocaleString(locale, {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
      useGrouping: false,
    });
  if (size < 1024) return `${format(size, 0)} B`;
  if (size < 1024 * 1024) return `${format(size / 1024, 0)} KB`;
  return `${format(size / 1024 / 1024, 1)} MB`;
}

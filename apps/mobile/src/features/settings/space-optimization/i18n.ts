import {
  formatElapsedClock,
  formatSpaceBytes,
  useSpaceOptimizationI18n,
  type SpaceOptimizationRunningView,
  type SpaceOptimizationStageKey,
  type SpaceOptimizationTranslator,
} from "@tau/shared/space-optimization";
import { mobileI18n } from "../../../services/i18n";

export function useMobileSpaceOptimizationI18n() {
  return useSpaceOptimizationI18n(mobileI18n);
}

export function formatLastOptimizedLabel(
  t: SpaceOptimizationTranslator,
  lastOptimizedAt: number | null
): string {
  if (!lastOptimizedAt) return t("entry.lastNever");
  const diffMs = Math.max(0, Date.now() - lastOptimizedAt);
  if (diffMs < 24 * 60 * 60 * 1000) return t("entry.lastJustNow");
  const days = Math.max(1, Math.floor(diffMs / (24 * 60 * 60 * 1000)));
  return t("entry.lastDaysAgo", { days });
}

export function formatStageName(
  t: SpaceOptimizationTranslator,
  stage: SpaceOptimizationStageKey
): string {
  return t(`stage.${stage}`);
}

export function formatProcessedCount(
  t: SpaceOptimizationTranslator,
  running: SpaceOptimizationRunningView,
  isStopping: boolean,
  locale: string
): string {
  if (isStopping) return t("metric.cleaningTmp");
  if (typeof running.completed === "number" && typeof running.total === "number") {
    const done = running.completed.toLocaleString(locale);
    const total = running.total.toLocaleString(locale);
    if (running.unit === "pages") return t("metric.pages", { done, total });
    if (running.unit === "records") return t("metric.records", { done, total });
    return `${done} / ${total}`;
  }
  if (running.completed !== undefined)
    return t(running.unit === "batches" ? "metric.batches" : "metric.recordCount", {
      count: running.completed.toLocaleString(locale),
    });
  return t("metric.scanning");
}

export function formatRemainingEta(
  t: SpaceOptimizationTranslator,
  running: SpaceOptimizationRunningView,
  isStopping: boolean
): string {
  if (isStopping) return t("metric.etaWait");
  const sec = running.estimatedRemainingSec;
  if (typeof sec !== "number") return t("metric.etaCalculating");
  if (sec < 60) return t("metric.etaSeconds", { sec });
  return t("metric.etaMinutes", { min: Math.floor(sec / 60), sec: sec % 60 });
}

export function formatRunningHint(
  t: SpaceOptimizationTranslator,
  running: SpaceOptimizationRunningView,
  isStopping: boolean
): string {
  if (isStopping) return t("hint.stopping");
  if (running.isStalled) return t("hint.stalled", { sec: running.stalledSec });
  if (!running.stoppable) return t("hint.locked");
  return t("hint.normal");
}

export { describeExceptionCopy } from "@tau/shared/space-optimization";
export { formatElapsedClock, formatSpaceBytes };

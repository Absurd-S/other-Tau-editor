import clsx from "clsx";
import { Check, Info } from "lucide-react";
import { Spinner } from "@tau/ui";
import {
  SPACE_OPTIMIZATION_STAGES,
  type SpaceOptimizationCompletedView,
  type SpaceOptimizationExceptionView,
  type SpaceOptimizationPrecheckOutcome,
  type SpaceOptimizationRunningView,
} from "@tau/shared/space-optimization";
import { FlowTrack, RawError } from "../parts";
import {
  describeExceptionCopy,
  formatElapsedClock,
  formatProcessedCount,
  formatRemainingEta,
  formatRunningHint,
  formatSpaceBytes,
  formatStageName,
  useDesktopSpaceOptimizationI18n,
} from "./i18n";

type ReadyPrecheck = Extract<SpaceOptimizationPrecheckOutcome, { kind: "ready" }>;

export function PrecheckBody({
  checking,
  precheck,
}: {
  checking: boolean;
  precheck: ReadyPrecheck | null;
}) {
  const { t, locale } = useDesktopSpaceOptimizationI18n();
  return (
    <div className="grid gap-3.5">
      {checking || !precheck ? (
        <div className="border-line-1 rounded-tau-md grid gap-2.5 border px-3.5 py-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-tau-body text-ink-1 font-medium">{t("dialog.checkingTask")}</span>
            <span className="text-tau-meta text-accent-text flex-none font-medium">
              {t("dialog.checkingBadge")}
            </span>
          </div>
          <FlowTrack label={t("dialog.checkingTask")} />
        </div>
      ) : (
        <div className="border-line-1 rounded-tau-md grid grid-cols-2 overflow-hidden border tabular-nums">
          <MetricCell
            label={t("precheck.currentSize")}
            value={formatSpaceBytes(precheck.currentBytes, locale)}
            hint={t("precheck.currentSizeHint")}
          />
          <MetricCell
            label={t("precheck.reclaimable")}
            value={formatSpaceBytes(precheck.estimatedReclaimMaxBytes, locale)}
            hint={t("precheck.reclaimableHint")}
            tone="accent"
            borderLeft
          />
          <MetricCell
            label={t("precheck.tempSpace")}
            value={t("precheck.tempSpaceValue", {
              required: formatSpaceBytes(precheck.requiredTempBytes, locale),
              available: formatSpaceBytes(precheck.availableDiskBytes, locale),
            })}
            hint={t("precheck.tempSpaceHint")}
            tone="ok"
            borderTop
          />
          <MetricCell
            label={t("precheck.duration")}
            value={t("metric.etaCalculating")}
            hint={t("precheck.durationHint")}
            borderLeft
            borderTop
          />
        </div>
      )}

      <div className="border-line-1 rounded-tau-sm bg-hover text-tau-sm text-ink-2 grid gap-1.5 border px-3 py-2.5">
        <p>
          <b className="text-ink-1 font-semibold">{t("precheck.impactTitle")}</b>
          {t("precheck.impactBody")}
        </p>
        <p>
          <b className="text-ink-1 font-semibold">{t("precheck.safetyTitle")}</b>
          {t("precheck.safetyBody")}
        </p>
      </div>
    </div>
  );
}

export function RunningProgressBody({
  running,
  isStopping,
}: {
  running: SpaceOptimizationRunningView;
  isStopping: boolean;
}) {
  const { t, locale } = useDesktopSpaceOptimizationI18n();
  const taskText = isStopping ? t("task.stopping") : t(`task.${running.taskCode}`);
  const rightBadge = isStopping
    ? t("stop.stoppingButton")
    : running.percent !== null
      ? `${running.percent}%`
      : t("metric.stepBadge", { step: running.stageIndex });
  const hint = formatRunningHint(t, running, isStopping);

  return (
    <div className="grid gap-3">
      <div className="border-line-1 rounded-tau-md grid gap-2.5 border px-3.5 py-3">
        <div className="flex min-h-[22px] items-center justify-between gap-2">
          <span className="text-tau-body text-ink-1 truncate font-semibold" title={taskText}>
            {taskText}
          </span>
          <span className="text-tau-meta text-accent-text flex-none font-semibold tabular-nums">
            {rightBadge}
          </span>
        </div>

        {running.percent !== null && !isStopping ? (
          <div
            role="progressbar"
            aria-valuenow={running.percent}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-label={taskText}
            className="bg-track relative h-2 w-full overflow-hidden rounded-full"
          >
            <div
              className="bg-accent h-full rounded-full transition-[width] duration-200"
              style={{ width: `${running.percent}%` }}
            />
          </div>
        ) : (
          <FlowTrack label={taskText} />
        )}

        <div className="border-line-2 grid grid-cols-[1.25fr_0.85fr_1fr] gap-2 border-t pt-2 tabular-nums">
          <div className="min-w-0">
            <div className="text-tau-micro text-ink-3">{t("metric.processed")}</div>
            <div className="text-tau-sm text-ink-1 min-h-[19px] truncate font-semibold">
              {formatProcessedCount(t, running, isStopping, locale)}
            </div>
          </div>
          <div>
            <div className="text-tau-micro text-ink-3">{t("metric.elapsed")}</div>
            <div className="text-tau-sm text-ink-1 min-h-[19px] font-semibold">
              {formatElapsedClock(running.elapsedSec)}
            </div>
          </div>
          <div className="min-w-0">
            <div className="text-tau-micro text-ink-3">{t("metric.remaining")}</div>
            <div className="text-tau-sm text-ink-1 min-h-[19px] truncate font-semibold">
              {formatRemainingEta(t, running, isStopping)}
            </div>
          </div>
        </div>
      </div>

      {/* 定高说明槽：长耗时无计数变化时高亮原因，切换阶段绝不顶跳下方阶段列表 */}
      <div
        className={clsx(
          "rounded-tau-sm text-tau-meta flex min-h-[40px] items-center gap-2 border px-3 py-1.5",
          running.isStalled && !isStopping
            ? "bg-info-soft border-info/30 text-ink-1"
            : "border-line-2 bg-hover text-ink-2"
        )}
      >
        <Info
          size={14}
          strokeWidth={1.75}
          className={clsx(
            "flex-none",
            running.isStalled && !isStopping ? "text-info" : "text-ink-3"
          )}
        />
        <span>{hint}</span>
      </div>

      <ol className="border-line-1 rounded-tau-md border px-3 py-1">
        {SPACE_OPTIMIZATION_STAGES.map((stage, idx) => {
          const stepNum = idx + 1;
          const status =
            stepNum < running.stageIndex
              ? "done"
              : stepNum === running.stageIndex
                ? "active"
                : "pending";
          const tag =
            status === "done"
              ? t("stageTag.done")
              : status === "active"
                ? isStopping
                  ? t("stageTag.stopping")
                  : stepNum >= 5
                    ? t("stageTag.locked")
                    : t("stageTag.active")
                : t("stageTag.pending");

          return (
            <li
              key={stage}
              className={clsx(
                "border-line-2 flex h-[30px] items-center justify-between gap-2 text-[12.5px] [&+&]:border-t",
                status === "done" && "text-ink-2",
                status === "active" && "text-ink-1 font-semibold",
                status === "pending" && "text-ink-3"
              )}
            >
              <span className="flex min-w-0 items-center gap-2">
                <span
                  className={clsx(
                    "grid size-4 flex-none place-items-center rounded-full text-[10.5px] font-semibold tabular-nums",
                    status === "done" && "bg-ok-soft text-ok",
                    status === "active" && "bg-accent-soft text-accent-text",
                    status === "pending" && "border-line-1 text-ink-3 border"
                  )}
                >
                  {status === "done" ? (
                    <Check size={10} strokeWidth={2.5} />
                  ) : status === "active" ? (
                    <Spinner className="size-3" />
                  ) : (
                    stepNum
                  )}
                </span>
                <span className="truncate">{formatStageName(t, stage)}</span>
              </span>
              <span className="text-tau-micro text-ink-3 flex-none font-normal tabular-nums">
                {tag}
              </span>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

export function CompletedSummaryBody({
  completed,
  databaseName,
}: {
  completed: SpaceOptimizationCompletedView;
  databaseName: string;
}) {
  const { t, locale } = useDesktopSpaceOptimizationI18n();
  const ratio =
    completed.beforeBytes > 0
      ? Math.round((completed.reclaimedBytes / completed.beforeBytes) * 1000) / 10
      : 0;
  return (
    <div className="border-line-1 rounded-tau-md grid grid-cols-2 overflow-hidden border tabular-nums">
      <MetricCell
        label={t("done.beforeAfter")}
        value={`${formatSpaceBytes(completed.beforeBytes, locale)} → ${formatSpaceBytes(completed.afterBytes, locale)}`}
        hint={databaseName}
      />
      <MetricCell
        label={t("done.reclaimed")}
        value={`${formatSpaceBytes(completed.reclaimedBytes, locale)} (${ratio}%)`}
        hint={t("done.reclaimedHint")}
        tone="ok"
        borderLeft
      />
      <MetricCell
        label={t("done.durationAndVerify")}
        value={t("done.durationValue", { time: formatElapsedClock(completed.durationSec) })}
        hint={t("done.verifiedTables", { count: completed.verifiedTables })}
        borderTop
      />
      <MetricCell
        label={t("done.syncStatus")}
        value={t("done.syncRecovered")}
        hint={t("done.syncRecoveredHint")}
        tone="ok"
        borderLeft
        borderTop
      />
    </div>
  );
}

export function ExceptionSafetyBody({ exception }: { exception: SpaceOptimizationExceptionView }) {
  const { t, locale } = useDesktopSpaceOptimizationI18n();
  const copy = describeExceptionCopy(t, exception, locale);
  return (
    <div className="grid gap-3">
      <div>
        <p className="text-tau-sm text-ink-2">{copy.desc}</p>
        {exception.diagnosticCode && <RawError>{exception.diagnosticCode}</RawError>}
      </div>
      <div className="border-line-1 rounded-tau-md overflow-hidden border">
        <TriadRow
          label={t("triad.safety")}
          value={copy.safety}
          unconfirmed={!exception.receipt.databaseSafetyConfirmed}
        />
        <TriadRow label={t("triad.usable")} value={copy.usable} borderTop />
        <TriadRow label={t("triad.next")} value={copy.next} borderTop />
      </div>
    </div>
  );
}

function MetricCell({
  label,
  value,
  hint,
  tone,
  borderLeft,
  borderTop,
}: {
  label: string;
  value: string;
  hint?: string;
  tone?: "accent" | "ok";
  borderLeft?: boolean;
  borderTop?: boolean;
}) {
  return (
    <div
      className={clsx(
        "border-line-2 grid gap-0.5 px-3 py-2.5",
        borderLeft && "border-l",
        borderTop && "border-t"
      )}
    >
      <span className="text-tau-micro text-ink-3">{label}</span>
      <span
        className={clsx(
          "text-tau-body font-semibold",
          tone === "accent" ? "text-accent-text" : tone === "ok" ? "text-ok" : "text-ink-1"
        )}
      >
        {value}
      </span>
      {hint && <span className="text-tau-micro text-ink-3 truncate">{hint}</span>}
    </div>
  );
}

function TriadRow({
  label,
  value,
  borderTop,
  unconfirmed,
}: {
  label: string;
  value: string;
  borderTop?: boolean;
  unconfirmed?: boolean;
}) {
  return (
    <div
      className={clsx(
        "border-line-2 grid grid-cols-[80px_minmax(0,1fr)] gap-2.5 px-3 py-2 text-[12.5px]",
        borderTop && "border-t",
        unconfirmed && "bg-warn-soft"
      )}
    >
      <span className="text-ink-3 font-medium">{label}</span>
      <span className={clsx("min-w-0", unconfirmed ? "text-warn font-medium" : "text-ink-1")}>
        {value}
      </span>
    </div>
  );
}

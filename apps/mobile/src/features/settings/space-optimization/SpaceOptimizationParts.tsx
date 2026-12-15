import { Check, Info, LoaderCircle } from "lucide-react";
import {
  SPACE_OPTIMIZATION_STAGES,
  type SpaceOptimizationCompletedView,
  type SpaceOptimizationExceptionView,
  type SpaceOptimizationPrecheckOutcome,
  type SpaceOptimizationRunningView,
} from "@tau/shared/space-optimization";
import {
  describeExceptionCopy,
  formatElapsedClock,
  formatProcessedCount,
  formatRemainingEta,
  formatRunningHint,
  formatSpaceBytes,
  formatStageName,
  useMobileSpaceOptimizationI18n,
} from "./i18n";

type ReadyPrecheck = Extract<SpaceOptimizationPrecheckOutcome, { kind: "ready" }>;

export function MobileProgressTrack({ percent, label }: { percent: number | null; label: string }) {
  return (
    <div
      role="progressbar"
      aria-valuenow={percent ?? undefined}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-label={label}
      className="bg-track relative h-2 w-full overflow-hidden rounded-full"
    >
      {percent !== null ? (
        <div
          className="bg-accent h-full rounded-full transition-[width] duration-200"
          style={{ width: `${percent}%` }}
        />
      ) : (
        <div className="bg-accent sync-progress-indeterminate h-full rounded-full" />
      )}
    </div>
  );
}

export function MobilePrecheckBody({
  checking,
  precheck,
}: {
  checking: boolean;
  precheck: ReadyPrecheck | null;
}) {
  const { t, locale } = useMobileSpaceOptimizationI18n();
  return (
    <div className="space-y-3">
      {checking || !precheck ? (
        <div className="border-line-1 space-y-2.5 rounded-[12px] border px-3.5 py-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-ink-1 text-[13px] font-medium">{t("dialog.checkingTask")}</span>
            <span className="text-accent-text shrink-0 text-[12px] font-semibold">
              {t("dialog.checkingBadge")}
            </span>
          </div>
          <MobileProgressTrack percent={null} label={t("dialog.checkingTask")} />
        </div>
      ) : (
        <div className="border-line-1 grid grid-cols-2 overflow-hidden rounded-[12px] border tabular-nums">
          <Cell
            label={t("precheck.currentSize")}
            value={formatSpaceBytes(precheck.currentBytes, locale)}
            hint={t("precheck.currentSizeHint")}
          />
          <Cell
            label={t("precheck.reclaimable")}
            value={formatSpaceBytes(precheck.estimatedReclaimMaxBytes, locale)}
            hint={t("precheck.reclaimableHint")}
            tone="accent"
            borderLeft
          />
          <Cell
            label={t("precheck.tempSpace")}
            value={t("precheck.tempSpaceValue", {
              required: formatSpaceBytes(precheck.requiredTempBytes, locale),
              available: formatSpaceBytes(precheck.availableDiskBytes, locale),
            })}
            hint={t("precheck.tempSpaceHint")}
            tone="ok"
            borderTop
          />
          <Cell
            label={t("precheck.duration")}
            value={t("metric.etaCalculating")}
            hint={t("precheck.durationHint")}
            borderLeft
            borderTop
          />
        </div>
      )}

      <div className="border-line-1 bg-hover text-ink-2 space-y-1.5 rounded-[11px] border px-3 py-2.5 text-[12px] leading-relaxed">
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

export function MobileRunningBody({
  running,
  isStopping,
}: {
  running: SpaceOptimizationRunningView;
  isStopping: boolean;
}) {
  const { t, locale } = useMobileSpaceOptimizationI18n();
  const taskText = isStopping ? t("task.stopping") : t(`task.${running.taskCode}`);
  const rightBadge = isStopping
    ? t("stop.stoppingButton")
    : running.percent !== null
      ? `${running.percent}%`
      : t("metric.stepBadge", { step: running.stageIndex });
  const hint = formatRunningHint(t, running, isStopping);

  return (
    <div className="space-y-2.5">
      <div className="border-line-1 space-y-2.5 rounded-[12px] border px-3.5 py-3">
        <div className="flex min-h-[20px] items-center justify-between gap-2">
          <span className="text-ink-1 truncate text-[13px] font-semibold">{taskText}</span>
          <span className="text-accent-text shrink-0 text-[12px] font-semibold tabular-nums">
            {rightBadge}
          </span>
        </div>

        <MobileProgressTrack percent={isStopping ? null : running.percent} label={taskText} />

        <div className="border-line-2 grid grid-cols-[1.25fr_0.75fr_1fr] gap-2 border-t pt-2 tabular-nums">
          <div className="min-w-0">
            <div className="text-ink-3 text-[11px]">{t("metric.processed")}</div>
            <div className="text-ink-1 min-h-[18px] truncate text-[12px] font-semibold">
              {formatProcessedCount(t, running, isStopping, locale)}
            </div>
          </div>
          <div>
            <div className="text-ink-3 text-[11px]">{t("metric.elapsed")}</div>
            <div className="text-ink-1 min-h-[18px] text-[12px] font-semibold">
              {formatElapsedClock(running.elapsedSec)}
            </div>
          </div>
          <div className="min-w-0">
            <div className="text-ink-3 text-[11px]">{t("metric.remaining")}</div>
            <div className="text-ink-1 min-h-[18px] truncate text-[12px] font-semibold">
              {formatRemainingEta(t, running, isStopping)}
            </div>
          </div>
        </div>
      </div>

      <div
        className={`flex min-h-[42px] items-center gap-2 rounded-[10px] border px-3 py-1.5 text-[11.5px] leading-snug ${
          running.isStalled && !isStopping
            ? "bg-info-soft border-info/30 text-ink-1"
            : "border-line-2 bg-hover text-ink-2"
        }`}
      >
        <Info
          size={14}
          strokeWidth={1.8}
          className={`shrink-0 ${running.isStalled && !isStopping ? "text-info" : "text-ink-3"}`}
        />
        <span>{hint}</span>
      </div>

      <ol className="border-line-1 rounded-[12px] border px-3 py-0.5">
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
              className={`border-line-2 flex h-[30px] items-center justify-between gap-2 text-[12px] [&+&]:border-t ${
                status === "done"
                  ? "text-ink-2"
                  : status === "active"
                    ? "text-ink-1 font-semibold"
                    : "text-ink-3"
              }`}
            >
              <span className="flex min-w-0 items-center gap-2">
                <span
                  className={`grid h-4 w-4 shrink-0 place-items-center rounded-full text-[10px] font-semibold tabular-nums ${
                    status === "done"
                      ? "bg-ok-soft text-ok"
                      : status === "active"
                        ? "bg-accent-soft text-accent-text"
                        : "border-line-1 text-ink-3 border"
                  }`}
                >
                  {status === "done" ? (
                    <Check size={10} strokeWidth={2.5} />
                  ) : status === "active" ? (
                    <LoaderCircle size={11} className="animate-spin" />
                  ) : (
                    stepNum
                  )}
                </span>
                <span className="truncate">{formatStageName(t, stage)}</span>
              </span>
              <span className="text-ink-3 shrink-0 text-[11px] font-normal tabular-nums">
                {tag}
              </span>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

export function MobileCompletedBody({
  completed,
  databaseName,
}: {
  completed: SpaceOptimizationCompletedView;
  databaseName: string;
}) {
  const { t, locale } = useMobileSpaceOptimizationI18n();
  const ratio =
    completed.beforeBytes > 0
      ? Math.round((completed.reclaimedBytes / completed.beforeBytes) * 1000) / 10
      : 0;
  return (
    <div className="border-line-1 grid grid-cols-2 overflow-hidden rounded-[12px] border tabular-nums">
      <Cell
        label={t("done.beforeAfter")}
        value={`${formatSpaceBytes(completed.beforeBytes, locale)} → ${formatSpaceBytes(completed.afterBytes, locale)}`}
        hint={databaseName}
      />
      <Cell
        label={t("done.reclaimed")}
        value={`${formatSpaceBytes(completed.reclaimedBytes, locale)} (${ratio}%)`}
        hint={t("done.reclaimedHint")}
        tone="ok"
        borderLeft
      />
      <Cell
        label={t("done.durationAndVerify")}
        value={t("done.durationValue", { time: formatElapsedClock(completed.durationSec) })}
        hint={t("done.verifiedTables", { count: completed.verifiedTables })}
        borderTop
      />
      <Cell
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

export function MobileExceptionBody({ exception }: { exception: SpaceOptimizationExceptionView }) {
  const { t, locale } = useMobileSpaceOptimizationI18n();
  const copy = describeExceptionCopy(t, exception, locale);
  return (
    <div className="space-y-3">
      <div>
        <p className="text-ink-2 text-[12.5px] leading-relaxed">{copy.desc}</p>
        {exception.diagnosticCode && (
          <p className="text-ink-3 mt-1 font-mono text-[11px] break-all">
            {exception.diagnosticCode}
          </p>
        )}
      </div>
      <div className="border-line-1 overflow-hidden rounded-[12px] border">
        <MobileTriadRow
          label={t("triad.safety")}
          value={copy.safety}
          unconfirmed={!exception.receipt.databaseSafetyConfirmed}
        />
        <MobileTriadRow label={t("triad.usable")} value={copy.usable} borderTop />
        <MobileTriadRow label={t("triad.next")} value={copy.next} borderTop />
      </div>
    </div>
  );
}

function Cell({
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
      className={`border-line-2 space-y-0.5 px-3 py-2.5 ${borderLeft ? "border-l" : ""} ${
        borderTop ? "border-t" : ""
      }`}
    >
      <div className="text-ink-3 text-[11px]">{label}</div>
      <div
        className={`text-[13px] font-semibold ${
          tone === "accent" ? "text-accent-text" : tone === "ok" ? "text-ok" : "text-ink-1"
        }`}
      >
        {value}
      </div>
      {hint && <div className="text-ink-3 truncate text-[10.5px]">{hint}</div>}
    </div>
  );
}

function MobileTriadRow({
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
      className={`border-line-2 grid grid-cols-[74px_minmax(0,1fr)] gap-2 px-3 py-2 text-[12px] leading-snug ${
        borderTop ? "border-t" : ""
      } ${unconfirmed ? "bg-warn-soft" : ""}`}
    >
      <span className="text-ink-3 font-medium">{label}</span>
      <span className={unconfirmed ? "text-warn font-medium" : "text-ink-1"}>{value}</span>
    </div>
  );
}

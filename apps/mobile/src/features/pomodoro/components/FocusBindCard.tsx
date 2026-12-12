// 待办 / 日程详情页共享的番茄专注绑定卡片（三态：开始专注 / 关联当前专注 / 专注中 MM:SS ›）。

import { useEffect, useMemo, useState } from "react";
import { ChevronRight, Link2, Play, Timer } from "lucide-react";
import { ActionSheet } from "../../../components/ActionSheet";
import { toast } from "../../../components/toast";
import * as tauri from "../../../services/tauri";
import type { PomodoroBindTarget, PomodoroPreset } from "../../../types";
import { pomoText, pomoValue, presetSummary, usePomodoroI18n } from "../i18n";
import {
  invalidatePomodoroQueries,
  splitPresets,
  usePomodoroActiveSession,
  usePomodoroPresets,
  usePomodoroTargetSummary,
} from "../queries";
import { computeElapsedMs, computeRemainMs, formatClock, formatFocusDuration } from "../timer";

type FocusBindCardProps = {
  target: PomodoroBindTarget;
  title: string;
  /** 日程由待办投影而来时传入 todoId，用于识别「当前专注已绑定该待办」 */
  linkedTodoId?: number | null;
  onOpenFocus: () => void;
  onError: (error: unknown, fallback: string) => void;
};

export function FocusBindCard({
  target,
  title,
  linkedTodoId,
  onOpenFocus,
  onError,
}: FocusBindCardProps) {
  usePomodoroI18n();
  const activeQuery = usePomodoroActiveSession();
  const presetsQuery = usePomodoroPresets();
  const summaryQuery = usePomodoroTargetSummary(target);
  const [presetSheetOpen, setPresetSheetOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  const active = activeQuery.data ?? null;
  const activePresets = useMemo(
    () => splitPresets(presetsQuery.data ?? []).active,
    [presetsQuery.data]
  );

  const isBoundToCurrent = useMemo(() => {
    if (!active) return false;
    if (target.kind === "todo") {
      return active.boundTodoId === target.todoId;
    }
    return (
      active.boundEventId === target.eventId ||
      (linkedTodoId != null && active.boundTodoId === linkedTodoId)
    );
  }, [active, target, linkedTodoId]);

  useEffect(() => {
    if (!isBoundToCurrent || !active) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [isBoundToCurrent, active]);

  const liveClock = useMemo(() => {
    if (!active || !isBoundToCurrent) return null;
    const remain = computeRemainMs(active, now);
    const elapsed = computeElapsedMs(active, now);
    return formatClock(remain ?? elapsed);
  }, [active, isBoundToCurrent, now]);

  const summary = summaryQuery.data;
  const summaryLabel =
    summary && summary.count > 0
      ? pomoText("bind.summary", {
          count: pomoValue(summary.count),
          duration: formatFocusDuration(summary.focusMs),
        })
      : pomoText("bind.summaryEmpty");

  const startWithPreset = async (preset: PomodoroPreset) => {
    if (busy) return;
    setBusy(true);
    try {
      const expectedMs = preset.mode === "countdown" ? preset.durationMin * 60_000 : undefined;
      await tauri.pomodoroStartSession(preset.id, expectedMs, target);
      invalidatePomodoroQueries();
      onOpenFocus();
    } catch (error) {
      onError(error, pomoText("feedback.startFailed"));
    } finally {
      setBusy(false);
    }
  };

  const attachCurrent = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await tauri.pomodoroUpdateBinding(target);
      invalidatePomodoroQueries();
      toast.success(pomoText("bind.updated", { title }));
      onOpenFocus();
    } catch (error) {
      onError(error, pomoText("bind.updateFailed"));
    } finally {
      setBusy(false);
    }
  };

  const handlePrimaryTap = () => {
    if (isBoundToCurrent) {
      onOpenFocus();
      return;
    }
    if (active) {
      void attachCurrent();
      return;
    }
    if (activePresets.length === 0) {
      toast.info(pomoText("bind.noPresets"));
      return;
    }
    setPresetSheetOpen(true);
  };

  const isPausedBound = isBoundToCurrent && active?.status === "paused";
  const otherSessionLabel =
    active && !isBoundToCurrent
      ? active.boundTitle?.trim() ||
        activePresets.find(preset => preset.id === active.presetId)?.name ||
        pomoText("state.focusing")
      : null;

  return (
    <>
      <div className="bg-surface shadow-card rounded-[18px] px-4 py-3">
        <div className="flex items-center gap-3">
          <span
            className={`grid h-9 w-9 shrink-0 place-items-center rounded-[12px] ${
              isBoundToCurrent ? "bg-accent-soft text-accent-text" : "bg-page text-ink-2"
            }`}
          >
            <Timer size={18} strokeWidth={2} />
          </span>

          <div className="min-w-0 flex-1">
            <div className="text-ink-1 text-[13.5px] font-extrabold">
              {pomoText("bind.cardTitle")}
            </div>
            <div className="text-ink-3 mt-0.5 truncate text-[11.5px] font-semibold tabular-nums">
              {summaryLabel}
            </div>
          </div>

          <button
            type="button"
            disabled={busy}
            onClick={handlePrimaryTap}
            className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-3.5 py-2 text-[12px] font-extrabold transition-transform active:scale-95 disabled:opacity-50 ${
              isPausedBound
                ? "bg-warn-soft text-warn"
                : isBoundToCurrent
                  ? "bg-accent-soft text-accent-text"
                  : active
                    ? "border-line-1 bg-page text-ink-1 border"
                    : "bg-accent-soft text-accent-text"
            }`}
          >
            {isBoundToCurrent ? (
              <>
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    isPausedBound ? "bg-warn" : "bg-accent animate-pulse"
                  }`}
                  aria-hidden
                />
                <span className="tabular-nums">
                  {pomoText(isPausedBound ? "bind.pausedNow" : "bind.focusingNow")} {liveClock}
                </span>
                <ChevronRight size={14} strokeWidth={2.5} aria-hidden />
              </>
            ) : active ? (
              <>
                <Link2 size={13} strokeWidth={2.2} aria-hidden />
                <span>{pomoText("bind.attachAction")}</span>
              </>
            ) : (
              <>
                <Play size={12} fill="currentColor" aria-hidden />
                <span>{pomoText("bind.startAction")}</span>
              </>
            )}
          </button>
        </div>

        {otherSessionLabel ? (
          <p className="text-ink-3 border-line-2 mt-2.5 border-t pt-2 text-[11.5px] leading-snug">
            {pomoText("bind.switchHint", { target: otherSessionLabel })}
          </p>
        ) : null}
      </div>

      <ActionSheet
        open={presetSheetOpen}
        kind={pomoText("bind.cardTitle")}
        title={pomoText("bind.choosePreset")}
        subtitle={title}
        onClose={() => setPresetSheetOpen(false)}
        items={activePresets.map(preset => ({
          key: String(preset.id),
          label: preset.name,
          desc: presetSummary(preset),
          icon: <Play size={15} fill="currentColor" className="ml-0.5" />,
          tone: "apricot",
          onClick: () => void startWithPreset(preset),
        }))}
      />
    </>
  );
}

import { ChevronRight } from "lucide-react";
import {
  expandSpaceOptimizationDialog,
  isOptimizationBusy,
  useSpaceOptimization,
} from "@tau/shared/space-optimization";
import { useKeyboardViewport } from "../../../components/KeyboardViewportProvider";
import { isTabRoot, useRouterContext } from "../../../router";
import { useWindowClass } from "../../../router/windowClass";
import { formatElapsedClock, useMobileSpaceOptimizationI18n } from "./i18n";

/**
 * 移动端跨页空间优化进度回返条（对齐 ChatActivityBar 悬浮层级与安全区让位）。
 * 仅在空间优化后台运行且弹层已收起、不在「数据库」页本身时展示，兼顾只读提示与一键唤回。
 */
export function SpaceOptimizationActivityBar({ database }: { database: string }) {
  const { t } = useMobileSpaceOptimizationI18n();
  const state = useSpaceOptimization(database);
  const { state: routerState } = useRouterContext();
  const windowClass = useWindowClass();
  const { isKeyboardVisible } = useKeyboardViewport();

  if (!database || !isOptimizationBusy(state) || state.dialogOpen || !state.running) {
    return null;
  }
  if (isKeyboardVisible || routerState.overlays.entries.length > 0) {
    return null;
  }

  const entries = routerState.screens.entries;
  const top = entries[entries.length - 1];
  const topKey = top?.key ?? "home";
  // 已在「数据库」列表页时，页面内维护卡片已直接展示实时进度轨，不重复叠加悬浮条
  if (topKey === "settingsModule" && top?.params?.module === "databases") {
    return null;
  }

  const onTabRoot = isTabRoot(topKey);
  const compact = windowClass === "compact";
  const label =
    state.phase === "stopping"
      ? t("titlebar.stopping")
      : t("mobileBar.running", { step: state.running.stageIndex });

  return (
    <div
      data-no-tab-swipe
      className="pointer-events-none fixed"
      style={{
        zIndex: 43,
        left: compact ? "14px" : "calc(var(--screen-inset-left) + 16px)",
        right: compact ? "14px" : "16px",
        bottom:
          compact && onTabRoot
            ? "calc(var(--dock-visual-height) + 8px)"
            : compact
              ? "calc(var(--mobile-safe-bottom) + 12px)"
              : "calc(var(--mobile-safe-bottom) + 16px)",
      }}
    >
      <button
        type="button"
        onClick={() => expandSpaceOptimizationDialog(database)}
        className={`bg-surface border-line-1 shadow-lift pointer-events-auto mx-auto flex h-10 w-full items-center gap-2.5 rounded-[14px] border px-3 text-left transition-opacity active:opacity-85 ${
          compact ? "" : "max-w-[460px]"
        }`}
      >
        <span aria-hidden="true" className="bg-accent pulse-soft h-2 w-2 shrink-0 rounded-full" />
        <span className="text-ink-1 min-w-0 flex-1 truncate text-[12.5px] font-semibold tabular-nums">
          {label}
        </span>
        <span className="text-ink-3 shrink-0 text-[11.5px] font-medium tabular-nums">
          {formatElapsedClock(state.running.elapsedSec)}
        </span>
        <span className="text-accent-text flex shrink-0 items-center gap-0.5 text-[12px] font-bold">
          {t("entry.viewProgress")}
          <ChevronRight size={14} strokeWidth={2.3} aria-hidden="true" />
        </span>
      </button>
    </div>
  );
}

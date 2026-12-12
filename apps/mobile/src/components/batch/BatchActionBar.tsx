// 底部悬浮暖纸批量操作条：通过 Portal 挂载到 body（叠在 AppDock 之上、BottomSheet 之下），
// 手机通栏圆角条（Tab 根页自动遮蔽底栏防误触），平板居中收敛为 max-w-[440px] 精致浮岛。

import { createPortal } from "react-dom";
import { FileDown, Loader2, Pin, PinOff, Tag, Trash2 } from "lucide-react";
import { useRouterContext } from "../../router/RouterProvider";
import { useOptionalPageInstanceContext } from "../../router/pageLifecycle";
import { useWindowClass } from "../../router/windowClass";
import { useMobileBatchI18n } from "./i18n";

type BatchActionBarProps = {
  selectedCount: number;
  allPinned: boolean;
  busy?: boolean;
  /** Tab 根页（如卡片库）在手机端启用底栏遮罩，完全覆盖 AppDock 避免双重底栏与透点 */
  coverDock?: boolean;
  onTags: () => void;
  onTogglePin: () => void;
  onExportMd: () => void;
  onDelete: () => void;
};

export function BatchActionBar({
  selectedCount,
  allPinned,
  busy = false,
  coverDock = false,
  onTags,
  onTogglePin,
  onExportMd,
  onDelete,
}: BatchActionBarProps) {
  const { t } = useMobileBatchI18n();
  const pageCtx = useOptionalPageInstanceContext();
  const { state } = useRouterContext();
  const windowClass = useWindowClass();
  const disabled = selectedCount === 0 || busy;

  if (typeof document === "undefined") return null;
  // 页面保活退到后台（如平板切换左侧 Rail Tab 或推入详情页）时自动隐藏，不残留浮条
  if (pageCtx && pageCtx.phase !== "active") return null;

  const overlay = state.overlays.entries.at(-1);
  if (overlay && overlay.createdAt > (state.screens.entries.at(-1)?.createdAt ?? 0)) return null;

  const maskDock = coverDock && windowClass === "compact";

  return createPortal(
    <div
      data-page-footer
      data-no-tab-swipe
      className={`fixed inset-x-0 bottom-0 flex items-end justify-center px-3 pt-4 pb-[calc(12px+var(--mobile-safe-bottom))] ${
        maskDock ? "pointer-events-auto" : "pointer-events-none"
      }`}
      style={{
        zIndex: 46,
        left: "var(--screen-inset-left, 0px)",
        background: maskDock
          ? "linear-gradient(to top, var(--tau-bg-page) 74%, color-mix(in srgb, var(--tau-bg-page) 82%, transparent) 88%, transparent)"
          : undefined,
      }}
    >
      <div className="bg-surface border-line-1 shadow-float pointer-events-auto grid h-[58px] w-full max-w-[440px] grid-cols-4 items-center rounded-[20px] border px-1.5">
        <button
          type="button"
          disabled={disabled}
          onClick={onTags}
          className="text-ink-1 active:bg-hover flex h-[46px] flex-col items-center justify-center gap-0.5 rounded-[13px] text-[10.5px] font-bold transition-colors disabled:opacity-40"
        >
          <Tag size={18} strokeWidth={2} aria-hidden />
          <span>{t("bar.tag")}</span>
        </button>

        <button
          type="button"
          disabled={disabled}
          onClick={onTogglePin}
          className="text-ink-1 active:bg-hover flex h-[46px] flex-col items-center justify-center gap-0.5 rounded-[13px] text-[10.5px] font-bold transition-colors disabled:opacity-40"
        >
          {busy ? (
            <Loader2 size={18} className="animate-spin" aria-hidden />
          ) : allPinned ? (
            <PinOff size={18} strokeWidth={2} aria-hidden />
          ) : (
            <Pin size={18} strokeWidth={2} aria-hidden />
          )}
          <span>{t(allPinned ? "bar.unpin" : "bar.pin")}</span>
        </button>

        <button
          type="button"
          disabled={disabled}
          onClick={onExportMd}
          className="text-ink-1 active:bg-hover flex h-[46px] flex-col items-center justify-center gap-0.5 rounded-[13px] text-[10.5px] font-bold transition-colors disabled:opacity-40"
        >
          <FileDown size={18} strokeWidth={2} aria-hidden />
          <span>{t("bar.exportMd")}</span>
        </button>

        <button
          type="button"
          disabled={disabled}
          onClick={onDelete}
          className="text-danger active:bg-danger-soft flex h-[46px] flex-col items-center justify-center gap-0.5 rounded-[13px] text-[10.5px] font-bold transition-colors disabled:opacity-40"
        >
          <Trash2 size={18} strokeWidth={2} aria-hidden />
          <span>{t("bar.delete")}</span>
        </button>
      </div>
    </div>,
    document.body
  );
}

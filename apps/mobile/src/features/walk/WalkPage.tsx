// 移动端「漫步」整屏沉浸暖纸页：
// 零底栏、零外框、状态栏与纸面一体；轻点正文隐藏/唤回极淡顶栏；
// 左右拖拽整页翻动（8px 轴锁保证长文上下滚读零冲突），平板居中单纸书页（620px）不设第二侧栏。

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";

import { Editor, createValueDocument } from "@tau/editor";
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  Ellipsis,
  ExternalLink,
  EyeOff,
  Footprints,
  GitBranch,
  Loader2,
  Pin,
  PinOff,
  SlidersHorizontal,
} from "lucide-react";
import { ActionSheet } from "../../components/ActionSheet";
import { BottomSheet } from "../../components/BottomSheet";
import { CheckBubble } from "../../components/CheckBubble";
import { toast } from "../../components/toast";
import { useAppContext } from "../../app/AppContext";
import { serializeContentPlainText } from "../contentExport/exportContent";
import { captureContentWriteContext } from "../../services/content-write-context";
import { useWalkSession, type WalkStep } from "./useWalkSession";
import { useRouterContext, usePageInstanceContext } from "../../router";
import { isInEdgeStartZone } from "../../router/gesture";
import { useMobileContentKit } from "../../services/editorKit";
import * as tauri from "../../services/tauri";
import type { WalkItem, WalkNeighbor } from "../../services/tauri";
import { readingMinutes } from "../../utils/formatTime";
import { isEditorContentEmpty } from "../cards/editorContentUtils";
import TagChips from "../cards/TagChips";
import { useMobileWalkI18n } from "./i18n";
import { openWalkOriginal } from "./openWalkTarget";
import { ALL_WALK_KINDS, walkRefKey } from "./prefs";
import { useWalkNeighbors, useWalkLibrary } from "./queries";
import { formatWalkDate, formatWalkReason, formatWalkTitle, WALK_KIND_VISUAL } from "./walkMeta";
import { WalkPrefsSheet } from "./WalkPrefsSheet";

const LONG_WORDS_THRESHOLD = 600;

const SWIPE_COMMIT_PX = 64;
const INTERACTIVE_TARGET_SELECTOR =
  "button, a, input, textarea, select, pre, code, [class~='group/code'], .ed-code-overlay, [data-no-edge-back], summary, video, audio, img, [role='button'], [data-content-link]";

function hasHorizontalScrollableAncestor(
  target: EventTarget | null,
  boundary: HTMLElement
): boolean {
  let node = target instanceof HTMLElement ? target : null;
  while (node && node !== boundary) {
    if (node.scrollWidth > node.clientWidth + 1) {
      const overflowX = window.getComputedStyle(node).overflowX;
      if (overflowX === "auto" || overflowX === "scroll") {
        return true;
      }
    }
    node = node.parentElement;
  }
  return false;
}

export function WalkPage({ from }: { from?: string }) {
  const database = useAppContext().bootstrap.databases?.activeDatabase ?? "";
  const { active, version } = useWalkLibrary();
  if (active || !database) return null;
  return (
    <WalkReader key={JSON.stringify([database, version, from])} database={database} from={from} />
  );
}

function WalkReader({ database, from }: { database: string; from?: string }) {
  const i18n = useMobileWalkI18n();
  const { t, locale } = i18n;
  const { navigator, state } = useRouterContext();
  const queryClient = useQueryClient();
  const { phase, entry } = usePageInstanceContext();
  const active =
    phase === "active" && (state.overlays.entries.at(-1)?.createdAt ?? 0) <= entry.createdAt;
  const {
    trail,
    trailIndex,
    preview,
    prefs,
    loading,
    failed,
    currentStep,
    jump,
    boot,
    goPrev,
    goNext,
    followNeighbor,
    handleApplyPrefs,
    handleMuteCurrent,
    updateItems,
  } = useWalkSession(database, from, active, i18n);
  const emptyReason = prefs.kinds.length < ALL_WALK_KINDS.length ? "filtered" : "empty";
  const [chromeHidden, setChromeHidden] = useState(false);
  const [prefsOpen, setPrefsOpen] = useState(false);
  const [trailOpen, setTrailOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);

  const [dragX, setDragX] = useState(0);
  const [dragging, setDragging] = useState(false);

  const pointerRef = useRef<{
    id: number;
    startX: number;
    startY: number;
    locked: "swipe" | "scroll" | null;
    moved: boolean;
    delta: number;
  } | null>(null);

  const prevStep = trail[trailIndex - 1];
  const effectiveNextStep = trail[trailIndex + 1] ?? preview;
  const neighborsQuery = useWalkNeighbors(
    database,
    active ? (currentStep?.item.ref ?? null) : null
  );

  const handleTogglePin = useCallback(async () => {
    if (!currentStep) return;
    const { item } = currentStep;
    const nextTop = !item.isTop;
    try {
      const scope = await captureContentWriteContext(database);
      if (item.ref.kind === "card") {
        await tauri.updateCardTop({ id: item.ref.id, isTop: nextTop }, scope);
        void queryClient.invalidateQueries({ queryKey: ["cards", database] });
      } else if (item.ref.kind === "article") {
        await tauri.articleUpdate({ id: item.ref.id, isTop: nextTop }, scope);
        void queryClient.invalidateQueries({ queryKey: ["articles"] });
      } else {
        return;
      }
      updateItems(candidate =>
        walkRefKey(candidate.ref) === walkRefKey(item.ref)
          ? { ...candidate, isTop: nextTop }
          : candidate
      );
      toast({ type: "success", text: t(nextTop ? "toast.pinned" : "toast.unpinned") });
    } catch {
      toast({ type: "error", text: t("toast.pinFailed") });
    }
  }, [currentStep, database, queryClient, t, updateItems]);

  const handleCopyText = async () => {
    if (!currentStep) return;
    try {
      const item = await tauri.randomWalkGet(database, currentStep.item.ref, true);
      if (!item || item.truncated) throw new Error("WALK_CONTENT_UNAVAILABLE");
      const title =
        item.ref.kind === "pdf-annotation"
          ? formatWalkTitle({ ...item, title: "" }, i18n)
          : item.ref.kind === "card" && item.firstLine.startsWith(item.title.replace(/…$/, ""))
            ? ""
            : formatWalkTitle(item, i18n);
      const text =
        item.ref.kind === "pdf-annotation"
          ? [title, item.excerpt, item.note].filter(Boolean).join("\n\n")
          : serializeContentPlainText(item.content ?? [], title);
      await navigatorClipboardWrite(text);
      toast({ type: "success", text: t("toast.copied") });
    } catch {
      toast({ type: "error", text: t("toast.copyFailed") });
    }
  };

  // 键盘左右方向键翻页（平板外接键盘）
  useEffect(() => {
    if (!active || !currentStep || prefsOpen || trailOpen || moreOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        event.shiftKey
      )
        return;
      if (
        event.target instanceof Element &&
        event.target.closest(
          "input, textarea, select, [class~='group/code'], [contenteditable]:not([contenteditable='false']), [role='textbox'], [role='slider'], [role='dialog'], [role='menu'], .ed-code-overlay"
        )
      )
        return;
      if (event.key === "ArrowRight") {
        event.preventDefault();
        void goNext();
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        goPrev();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [active, currentStep, goNext, goPrev, moreOpen, prefsOpen, trailOpen]);

  useEffect(() => {
    pointerRef.current = null;
    setDragging(false);
    setDragX(0);
  }, [active, currentStep?.key]);

  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!active || !event.isPrimary || event.button !== 0 || pointerRef.current) return;
    // 左边缘 28px 起手区让位给路由器的边缘右滑返回手势，避免页面退栈与翻页同时触发
    if (isInEdgeStartZone(event.clientX)) return;
    if ((event.target as HTMLElement).closest(INTERACTIVE_TARGET_SELECTOR)) return;
    if (hasHorizontalScrollableAncestor(event.target, event.currentTarget)) return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    pointerRef.current = {
      id: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      locked: null,
      moved: false,
      delta: 0,
    };
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const state = pointerRef.current;
    if (!state || state.id !== event.pointerId) return;
    const dx = event.clientX - state.startX;
    const dy = event.clientY - state.startY;
    if (Math.hypot(dx, dy) > 6) state.moved = true;

    if (!state.locked) {
      if (Math.hypot(dx, dy) < 8) return;
      state.locked = Math.abs(dx) > Math.abs(dy) * 1.1 ? "swipe" : "scroll";
      if (state.locked === "swipe") setDragging(true);
    }
    if (state.locked !== "swipe") return;

    const damped = dx > 0 && trailIndex <= 0 ? dx * 0.24 : dx;
    state.delta = damped;
    setDragX(damped);
  };

  const finishPointer = (event: React.PointerEvent<HTMLDivElement>) => {
    const state = pointerRef.current;
    if (!state || state.id !== event.pointerId) return;
    pointerRef.current = null;
    setDragging(false);
    setDragX(0);
    if (event.type !== "pointerup" || !active) return;
    if (!state.moved) {
      setChromeHidden(prev => !prev);
      return;
    }

    const finalDelta = state.delta;
    const wasSwipe = state.locked === "swipe";

    if (!wasSwipe) return;
    if (finalDelta < -SWIPE_COMMIT_PX) {
      void goNext();
    } else if (finalDelta > SWIPE_COMMIT_PX) {
      goPrev();
    }
  };

  const isFiltered = prefs.kinds.length < ALL_WALK_KINDS.length || prefs.bias !== "stale";
  const canPin = currentStep?.item.ref.kind === "card" || currentStep?.item.ref.kind === "article";

  const openOriginal = (item: WalkItem) => {
    openWalkOriginal(item, navigator, () =>
      t("open.pdfHint", {
        source: [item.source, formatWalkTitle({ ...item, title: "" }, i18n)]
          .filter(Boolean)
          .join(" · "),
      })
    );
  };

  return (
    <div className="mobile-kb-screen bg-surface fixed inset-0 z-50 flex flex-col pt-[var(--mobile-safe-top)]">
      {/* 极淡透明顶栏：直接落在纸面，轻点正文淡隐不引起版面跳动 */}
      <header
        className={`bg-surface medium:px-6 z-10 flex h-11 shrink-0 items-center justify-between gap-2 px-3 transition-[opacity,transform] duration-200 ${
          chromeHidden && currentStep
            ? "pointer-events-none -translate-y-1.5 opacity-0"
            : "opacity-100"
        }`}
      >
        <button
          type="button"
          onClick={() => navigator.goBack("ui")}
          aria-label={t("action.back")}
          className="text-ink-3 hover:bg-hover hover:text-ink-1 grid h-[34px] w-[34px] shrink-0 place-items-center rounded-[10px] transition-colors"
        >
          <ChevronLeft size={21} strokeWidth={2} aria-hidden />
        </button>

        {currentStep ? (
          <button
            type="button"
            onClick={() => setTrailOpen(true)}
            className="text-ink-3 hover:bg-hover hover:text-ink-1 inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[12px] font-semibold tabular-nums transition-colors"
          >
            <span>{t("step.label", { step: (trailIndex + 1).toLocaleString(locale) })}</span>
            <ChevronDown size={12.5} strokeWidth={2.2} aria-hidden />
          </button>
        ) : (
          <span className="text-ink-2 text-[14px] font-bold">{t("title")}</span>
        )}

        <div className="flex items-center gap-0.5">
          <button
            type="button"
            disabled={loading}
            onClick={() => setPrefsOpen(true)}
            aria-label={t("action.prefs")}
            className={`hover:bg-hover grid h-[34px] w-[34px] place-items-center rounded-[10px] transition-colors ${
              isFiltered ? "text-accent-text" : "text-ink-3 hover:text-ink-1"
            }`}
          >
            <SlidersHorizontal size={16} strokeWidth={2} aria-hidden />
          </button>
          <button
            type="button"
            disabled={!currentStep}
            onClick={() => setMoreOpen(true)}
            aria-label={t("action.more")}
            className="text-ink-3 hover:bg-hover hover:text-ink-1 grid h-[34px] w-[34px] place-items-center rounded-[10px] transition-colors disabled:opacity-35"
          >
            <Ellipsis size={18} strokeWidth={2} aria-hidden />
          </button>
        </div>
      </header>

      {/* 主纸面舞台 */}
      {loading ? (
        <div className="flex flex-1 items-center justify-center">
          <Loader2 size={22} className="text-ink-3 animate-spin" />
        </div>
      ) : !currentStep ? (
        <div className="flex flex-1 flex-col items-center justify-center px-8 text-center">
          <Footprints size={32} className="text-ink-3 mb-3 opacity-70" strokeWidth={1.6} />
          <p className="text-ink-1 text-[16px] font-bold">
            {failed
              ? t("toast.loadFailed")
              : emptyReason === "filtered"
                ? t("empty.filtered")
                : t("empty.title")}
          </p>
          <p className="text-ink-3 mt-1.5 max-w-[280px] text-[13px] leading-relaxed">
            {!failed && t("empty.desc")}
          </p>
          {failed ? (
            <button type="button" className="text-accent-text mt-4" onClick={() => void boot()}>
              {t("action.retry")}
            </button>
          ) : emptyReason === "filtered" ? (
            <button
              type="button"
              onClick={() =>
                void handleApplyPrefs({ kinds: [...ALL_WALK_KINDS], bias: prefs.bias })
              }
              className="bg-accent-soft text-accent-text mt-4 rounded-full px-4 py-2 text-[13px] font-bold"
            >
              {t("empty.resetPrefs")}
            </button>
          ) : null}
        </div>
      ) : (
        <div
          className={`bg-surface relative flex-1 [touch-action:pan-y] overflow-hidden select-none ${
            dragging ? "cursor-grabbing" : "cursor-grab"
          }`}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={finishPointer}
          onPointerCancel={finishPointer}
          onLostPointerCapture={finishPointer}
        >
          {[prevStep, currentStep, effectiveNextStep].map((step, position) =>
            step ? (
              <WalkPaperSheet
                key={step.key}
                step={step}
                current={position === 1}
                neighbors={position === 1 ? (neighborsQuery.data ?? []) : []}
                transform={
                  position === 0
                    ? `translateX(calc(-100% - 10px + ${Math.max(0, dragX)}px))`
                    : position === 2
                      ? `translateX(calc(100% + 10px + ${Math.min(0, dragX)}px))`
                      : `translateX(${dragX}px)`
                }
                dragging={dragging}
                i18n={i18n}
                onOpenOriginal={openOriginal}
                onFollowNeighbor={nb => void followNeighbor(nb)}
              />
            ) : null
          )}

          {/* 平板宽留白纸缘极淡翻页箭头 */}
          {trailIndex > 0 ? (
            <button
              type="button"
              onClick={goPrev}
              aria-label={t("action.prev")}
              className={`medium:grid text-ink-3 hover:bg-hover hover:text-ink-1 absolute top-1/2 left-3 z-10 hidden h-14 w-9 -translate-y-1/2 place-items-center rounded-[14px] transition-opacity ${
                chromeHidden ? "pointer-events-none opacity-0" : "opacity-45 hover:opacity-100"
              }`}
            >
              <ChevronLeft size={22} strokeWidth={1.9} aria-hidden />
            </button>
          ) : null}

          <button
            type="button"
            onClick={() => void goNext()}
            aria-label={t("action.next")}
            className={`medium:grid text-ink-3 hover:bg-hover hover:text-ink-1 absolute top-1/2 right-3 z-10 hidden h-14 w-9 -translate-y-1/2 place-items-center rounded-[14px] transition-opacity ${
              chromeHidden ? "pointer-events-none opacity-0" : "opacity-45 hover:opacity-100"
            }`}
          >
            <ChevronRight size={22} strokeWidth={1.9} aria-hidden />
          </button>
        </div>
      )}

      {/* 漫步偏好浮层 */}
      <WalkPrefsSheet
        open={prefsOpen}
        value={prefs}
        onApply={next => void handleApplyPrefs(next)}
        onClose={() => setPrefsOpen(false)}
      />

      {/* 本次足迹浮层 */}
      <BottomSheet
        open={trailOpen}
        title={t("trail.title", { count: trail.length })}
        onClose={() => setTrailOpen(false)}
      >
        <div className="bg-surface border-line-1 divide-line-2 max-h-[55vh] divide-y overflow-y-auto rounded-[15px] border">
          {trail.map((step, idx) => {
            const visual = WALK_KIND_VISUAL[step.item.ref.kind];
            const isCurrent = idx === trailIndex;
            return (
              <button
                key={step.key}
                type="button"
                onClick={() => {
                  void jump(idx);
                  setTrailOpen(false);
                }}
                className="active:bg-press hover:bg-hover flex w-full items-center gap-3 px-3.5 py-2.5 text-left transition-colors"
              >
                <span
                  className={`shrink-0 rounded-full px-2 py-0.5 text-[10.5px] font-bold tabular-nums ${visual.chipClass}`}
                >
                  #{idx + 1}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="text-ink-1 block truncate text-[14px] font-semibold">
                    {formatWalkTitle(step.item, i18n)}
                  </span>
                  <span className="text-ink-3 mt-0.5 block truncate text-[11.5px]">
                    {formatWalkReason(step.item, step.via, i18n)}
                  </span>
                </span>
                {isCurrent ? <CheckBubble /> : null}
              </button>
            );
          })}
        </div>
      </BottomSheet>

      {/* 漫步更多操作 ActionSheet */}
      <ActionSheet
        open={moreOpen && Boolean(currentStep)}
        kind={t("menu.kind")}
        title={currentStep ? formatWalkTitle(currentStep.item, i18n) : undefined}
        subtitle={t("menu.subtitle")}
        onClose={() => setMoreOpen(false)}
        items={
          currentStep
            ? [
                {
                  key: "open",
                  label: t("menu.openOriginal"),
                  desc: t("menu.openOriginalDesc"),
                  icon: <ExternalLink size={17} />,
                  tone: "sky",
                  onClick: () => openOriginal(currentStep.item),
                },
                ...(canPin
                  ? [
                      {
                        key: "pin",
                        label: t(currentStep.item.isTop ? "menu.unpin" : "menu.pin"),
                        icon: currentStep.item.isTop ? <PinOff size={17} /> : <Pin size={17} />,
                        tone: "apricot" as const,
                        onClick: () => void handleTogglePin(),
                      },
                    ]
                  : []),
                {
                  key: "copy",
                  label: t("menu.copy"),
                  icon: <Copy size={17} />,
                  tone: "sage",
                  onClick: () => void handleCopyText(),
                },
                {
                  key: "mute",
                  label: t("menu.mute"),
                  desc: t("menu.muteDesc"),
                  icon: <EyeOff size={17} />,
                  danger: true,
                  onClick: () => void handleMuteCurrent(),
                },
              ]
            : []
        }
      />
    </div>
  );
}

function WalkPaperSheet({
  step,
  current,
  neighbors,
  transform,
  dragging,
  i18n,
  onOpenOriginal,
  onFollowNeighbor,
}: {
  step: WalkStep;
  current: boolean;
  neighbors: readonly WalkNeighbor[];
  transform: string;
  dragging: boolean;
  i18n: ReturnType<typeof useMobileWalkI18n>;
  onOpenOriginal: (item: WalkItem) => void;
  onFollowNeighbor: (neighbor: WalkNeighbor) => void;
}) {
  const { t, locale } = i18n;
  const { item, via } = step;
  const contentKit = useMobileContentKit("read");
  const document = useMemo(() => createValueDocument(item.content ?? []), [item.content]);
  const hasRichContent =
    Boolean(item.content?.length) && !isEditorContentEmpty(document.initialValue);
  // 卡片无独立标题字段（默认由首段截断生成），走真实 Editor 渲染时隐藏重复首段标题；仅当卡片有独立 AI 标题时保留标题
  const titlePrefix = item.title.replace(/…$/, "");
  const cardTitleDuplicatesBody =
    item.ref.kind === "card" &&
    hasRichContent &&
    (!item.firstLine || item.firstLine.startsWith(titlePrefix));
  const showHeading = !cardTitleDuplicatesBody;

  const visual = WALK_KIND_VISUAL[item.ref.kind];
  const KindIcon = visual.icon;
  const whyText = formatWalkReason(item, via, i18n);
  const isLong = item.words >= LONG_WORDS_THRESHOLD || Boolean(item.truncated);

  return (
    <article
      inert={!current}
      className={`bg-surface absolute inset-0 flex flex-col overflow-hidden ${
        dragging ? "" : "transition-transform duration-280 ease-out"
      }`}
      style={{ transform }}
    >
      <div className="scrollbar-hide medium:px-14 medium:pt-5 flex-1 touch-pan-y overflow-y-auto px-6 pt-1.5 pb-[calc(64px+var(--mobile-safe-bottom))]">
        <div className="mx-auto w-full max-w-[620px]">
          <div className="text-ink-3 mb-1.5 flex flex-wrap items-center gap-1.5 text-[12px]">
            <span className="text-accent-text inline-flex items-center gap-1 font-bold">
              <KindIcon size={13} strokeWidth={2} aria-hidden />
              {t(visual.labelKey)}
            </span>
            <span>·</span>
            <span className="tabular-nums">{formatWalkDate(item.createTime, locale)}</span>
            {isLong ? (
              <>
                <span>·</span>
                <span className="tabular-nums">
                  {t("meta.words", { words: item.words.toLocaleString(locale) })}
                </span>
              </>
            ) : null}
            {item.isTop ? (
              <>
                <span>·</span>
                <span className="text-accent-text font-semibold">{t("meta.pinned")}</span>
              </>
            ) : null}
          </div>

          <div className="text-ink-3 mb-4.5 flex items-center gap-1.5 text-[12px]">
            {via.type === "neighbor" ? (
              <GitBranch size={13} className="text-accent shrink-0 opacity-80" aria-hidden />
            ) : (
              <Footprints size={13} className="text-accent shrink-0 opacity-80" aria-hidden />
            )}
            <span className="min-w-0 truncate">{whyText}</span>
          </div>

          {showHeading ? (
            <h1 className="mobile-reading-font text-ink-1 medium:mb-5 medium:text-[25px] mb-4 text-[22px] leading-[1.42] font-extrabold tracking-tight">
              {formatWalkTitle(item, i18n)}
            </h1>
          ) : null}

          {item.source ? (
            <p className="text-ink-3 mb-3.5 text-[12.5px] font-medium">{item.source}</p>
          ) : null}

          {item.excerpt ? (
            <blockquote className="border-accent text-ink-2 mobile-reading-font mb-3.5 border-l-[2.5px] py-0.5 pl-3.5 text-[14.5px] leading-[1.78]">
              {item.excerpt}
            </blockquote>
          ) : null}

          {hasRichContent ? (
            <div className="min-w-0">
              <Editor
                kit={contentKit}
                className="mobile-card-editor-content"
                readonly={true}
                document={document}
              />
            </div>
          ) : (
            <div className="mobile-reading-font text-ink-1 medium:text-[16.5px] medium:leading-[1.92] space-y-3.5 text-[15.5px] leading-[1.88]">
              {item.paragraphs.map((paragraph, idx) => (
                <p key={idx}>{paragraph}</p>
              ))}
            </div>
          )}

          <div className="mt-6 flex flex-wrap items-center justify-between gap-2.5">
            <button
              type="button"
              onClick={() => onOpenOriginal(item)}
              className="text-accent-text active:bg-accent-soft hover:bg-accent-soft -ml-2.5 inline-flex items-center gap-1 rounded-[10px] px-2.5 py-1.5 text-[13px] font-bold transition-colors"
            >
              <span>
                {isLong
                  ? t("open.long", {
                      words: item.words.toLocaleString(locale),
                      minutes: readingMinutes(item.words),
                    })
                  : t("open.default")}
              </span>
              <ChevronRight size={14} strokeWidth={2.3} aria-hidden />
            </button>

            {item.tags.length > 0 ? <TagChips tags={item.tags} variant="soft" /> : null}
          </div>

          {neighbors.length > 0 ? (
            <section className="border-line-2 mt-7 border-t pt-4.5" aria-label={t("forks.title")}>
              <div className="text-ink-3 mb-2.5 flex items-center gap-1.5 text-[11.5px] font-bold">
                <GitBranch size={12} strokeWidth={2.1} aria-hidden />
                <span>{t("forks.title")}</span>
              </div>
              <div className="divide-line-2 divide-y">
                {neighbors.map(neighbor => {
                  const isLink = neighbor.relation === "link";
                  return (
                    <button
                      key={walkRefKey(neighbor.ref)}
                      type="button"
                      onClick={() => onFollowNeighbor(neighbor)}
                      className="hover:bg-hover active:bg-press flex w-full items-center gap-2.5 rounded-[10px] px-1 py-2.5 text-left transition-colors"
                    >
                      <span
                        className={`shrink-0 rounded-full px-2 py-0.5 text-[10.5px] font-bold ${
                          isLink ? "bg-accent-soft text-accent-text" : "bg-tag-2-soft text-tag-2"
                        }`}
                      >
                        {t(isLink ? "forks.link" : "forks.tag")}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="text-ink-1 block truncate text-[13.5px] font-semibold">
                          {formatWalkTitle(neighbor, i18n)}
                        </span>
                        <span className="text-ink-3 mt-0.5 block truncate text-[11.5px]">
                          {isLink
                            ? t("forks.linkReason")
                            : t("forks.tagReason", { tag: neighbor.sharedTag ?? "" })}
                        </span>
                      </span>
                      <ChevronRight size={15} className="text-ink-3 shrink-0" aria-hidden />
                    </button>
                  );
                })}
              </div>
            </section>
          ) : null}
        </div>
      </div>

      {/* 底部系统安全区纸色渐隐护栏：防止长文滚动压过 Home Indicator */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 bottom-0 z-10 h-[calc(32px+var(--mobile-safe-bottom))]"
        style={{
          background:
            "linear-gradient(to bottom, color-mix(in srgb, var(--tau-bg-surface) 0%, transparent) 0%, var(--tau-bg-surface) 44%, var(--tau-bg-surface) 100%)",
        }}
      />
    </article>
  );
}

async function navigatorClipboardWrite(text: string): Promise<void> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  try {
    textarea.select();
    if (!document.execCommand("copy")) throw new Error("COPY_FAILED");
  } finally {
    textarea.remove();
  }
}

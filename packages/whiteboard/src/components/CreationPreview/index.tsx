import { Fragment, useCallback, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { cn } from "@tau/ui";

import type Board from "../../Board";
import type { ElementBounds, ViewPort } from "../../types";
import { BOARD_TO_CONTAINER } from "../../constants/map";
import { PointUtil } from "../../utils";
import { HANDWRITE_TOOL_ID } from "../../constants/tools";
import { handwriteFill } from "../../utils/HandwriteUtil";
import { HandwritePlugin, type HandwriteElement } from "../../plugins/HandwritePlugin";
import useTheme from "../../hooks/useTheme";

const HIGHLIGHT_PADDING_SCREEN = 3;
const HIGHLIGHT_STROKE_WIDTH = 2;
const HIGHLIGHT_RADIUS_SCREEN = 4;
const BADGE_OFFSET_SCREEN = 8;

function inkElement(board: Board) {
  const preview = board.creationPreview;
  if (preview?.element.type !== "handwrite") return null;
  const plugin = board.getPlugin("handwrite");
  return plugin &&
    !preview.bounds &&
    !preview.highlight.length &&
    !preview.leaving &&
    Object.getPrototypeOf(plugin) === HandwritePlugin.prototype &&
    !Object.hasOwn(plugin, "render")
    ? (preview.element as HandwriteElement)
    : null;
}

function usePreview<T>(board: Board, read: () => T) {
  const subscribe = useCallback(
    (listener: () => void) => {
      board.on("internal:creation-preview-change", listener);
      board.on("active-tool:change", listener);
      return () => {
        board.off("internal:creation-preview-change", listener);
        board.off("active-tool:change", listener);
      };
    },
    [board]
  );
  return useSyncExternalStore(subscribe, read);
}

/** 落笔时分配位图，连续书写复用同一画布。切换工具和隐藏视图时释放。 */
export function InkPreview({
  board,
  viewport,
  onFailure,
}: {
  board: Board;
  viewport: ViewPort;
  onFailure: (failed: boolean) => void;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const { isDark } = useTheme();
  const visible = usePreview(
    board,
    () => board.activeTool === HANDWRITE_TOOL_ID || !!inkElement(board)
  );
  useLayoutEffect(() => {
    const canvas = ref.current;
    if (!visible || !canvas) return;
    const failed = () => onFailure(true);
    const ctx = canvas.getContext("2d");
    if (!ctx) return failed();
    canvas.addEventListener("contextlost", failed);
    const { width, height, minX, minY, zoom } = viewport;
    let painted = false;
    const draw = () => {
      const stroke = inkElement(board);
      if (painted) {
        ctx.resetTransform();
        ctx.clearRect(0, 0, canvas.width, canvas.height);
      }
      if (!stroke || stroke.outline.length < 2) {
        painted = false;
        return;
      }
      if (!painted) {
        const scale = window.devicePixelRatio * zoom;
        const w = Math.ceil(width * scale),
          h = Math.ceil(height * scale);
        if (canvas.width !== w) canvas.width = w;
        if (canvas.height !== h) canvas.height = h;
        painted = true;
      }
      ctx.scale(canvas.width / width, canvas.height / height);
      ctx.translate(stroke.x - minX, stroke.y - minY);
      ctx.scale(stroke.width, stroke.height);
      ctx.fillStyle = handwriteFill(stroke.style, isDark);
      ctx.globalAlpha = stroke.style.opacity;
      // 与 SVG 的 Q 段一致，使用相邻点中点作为端点，省去每次移动时的路径编解码。
      const points = stroke.outline;
      ctx.beginPath();
      ctx.moveTo(points[0][0], points[0][1]);
      for (let i = 0; i < points.length; i++) {
        const [x, y] = points[i],
          [nextX, nextY] = points[(i + 1) % points.length];
        ctx.quadraticCurveTo(x, y, (x + nextX) / 2, (y + nextY) / 2);
      }
      ctx.closePath();
      ctx.fill();
    };
    draw();
    board.on("internal:creation-preview-change", draw);
    return () => {
      canvas.removeEventListener("contextlost", failed);
      board.off("internal:creation-preview-change", draw);
      canvas.width = 1;
      canvas.height = 1;
    };
  }, [board, visible, viewport, isDark, onFailure]);
  return visible ? (
    <canvas
      ref={ref}
      width={1}
      height={1}
      aria-hidden="true"
      style={{
        position: "absolute",
        inset: 0,
        width: "100%",
        height: "100%",
        pointerEvents: "none",
        willChange: "transform",
        contain: "strict",
      }}
    />
  ) : null;
}

/** 取消退场：整组淡出 120ms，motion-reduce 下无过渡 */
const leavingClass =
  "opacity-0 transition-opacity duration-[120ms] ease-tau-out motion-reduce:transition-none";

/**
 * 创建手势预览覆盖层（svg 内）：高亮元素包围盒 + 预览元素（插件 render）+ 包围盒描边。
 * 预览不进入 children/命中/空间索引，整组 pointer-events-none。
 */
export const CreationPreview = ({
  board,
  zoom,
  separateInk,
}: {
  board: Board;
  zoom: number;
  separateInk?: boolean;
}) => {
  const preview = usePreview(board, () =>
    separateInk && inkElement(board) ? null : board.creationPreview
  );
  if (!preview) return null;
  const { element, highlight, leaving, bounds: drawBounds } = preview;

  const bounds = board.getBounds(element);
  const targets = new Set(highlight);
  const byId = new Map<string, ElementBounds>();
  const visit = (elements: Board["children"]) => {
    for (const element of elements) {
      if (targets.delete(element.id)) {
        const bounds = board.getBounds(element);
        if (bounds) byId.set(element.id, bounds);
      }
      if (!targets.size) return;
      if (element.children) visit(element.children);
    }
  };
  if (targets.size) visit(board.children);
  const highlightBounds = highlight
    .map(id => byId.get(id))
    .filter((value): value is ElementBounds => value !== undefined);

  return (
    <g data-layer="creation-preview" className={cn("pointer-events-none", leaving && leavingClass)}>
      {highlightBounds.map((box, index) => {
        const padding = HIGHLIGHT_PADDING_SCREEN / zoom;
        return (
          <rect
            key={`highlight-${index}`}
            x={box.minX - padding}
            y={box.minY - padding}
            width={box.maxX - box.minX + padding * 2}
            height={box.maxY - box.minY + padding * 2}
            fill="none"
            stroke="var(--tau-accent-soft)"
            strokeWidth={HIGHLIGHT_STROKE_WIDTH}
            vectorEffect="non-scaling-stroke"
            rx={HIGHLIGHT_RADIUS_SCREEN / zoom}
          />
        );
      })}
      <Fragment key={board.creationPreviewSession?.id}>{board.renderElement(element)}</Fragment>
      {drawBounds && bounds && (
        <rect
          data-creation-preview-bounds
          x={bounds.minX}
          y={bounds.minY}
          width={bounds.maxX - bounds.minX}
          height={bounds.maxY - bounds.minY}
          fill="none"
          stroke="var(--tau-accent-text)"
          strokeWidth={1}
          vectorEffect="non-scaling-stroke"
        />
      )}
    </g>
  );
};

/**
 * 创建手势的尺寸徽标（画布 HTML 覆盖层）：屏幕空间固定大小，
 * 位于预览包围盒底边中点下方 8 屏幕像素、水平居中；随预览整组淡出。
 */
export const CreationPreviewBadge = ({ board }: { board: Board }) => {
  const preview = usePreview(board, () =>
    board.creationPreview?.sizeLabel ? board.creationPreview : null
  );
  if (!preview?.sizeLabel) return null;
  const bounds = board.getBounds(preview.element);
  const container = BOARD_TO_CONTAINER.get(board);
  if (!bounds || !container) return null;

  const anchor = PointUtil.viewPortToScreen(
    board,
    (bounds.minX + bounds.maxX) / 2,
    bounds.maxY + BADGE_OFFSET_SCREEN / board.viewPort.zoom
  );
  if (!anchor) return null;
  const containerRect = container.getBoundingClientRect();

  return (
    <div
      data-creation-preview-badge
      className={cn("pointer-events-none absolute inset-0", preview.leaving && leavingClass)}
    >
      <div
        className="bg-ink-1 text-surface rounded-[5px] px-1.5 py-[3px] font-mono text-[11px] leading-[1.2] font-medium whitespace-nowrap tabular-nums"
        style={{
          position: "absolute",
          left: anchor.x - containerRect.left,
          top: anchor.y - containerRect.top,
          transform: "translateX(-50%)",
        }}
      >
        {preview.sizeLabel}
      </div>
    </div>
  );
};

export default CreationPreview;

/**
 * Slider —— 滑杆基础件（「浮纸陶环」形制，与 Switch / Radio 同族）。
 *
 * 原生 input[type=range] 透明覆满 24px 热区承载交互、键盘与读屏语义；视觉层由轨道
 * （bg-track 底槽 + accent 实填）与浮起圆钮（surface 实底 + 2px accent 外环 + 轻投影）
 * 构成。悬停与拖拽只变描边、投影与焦点环，不放大不抖动；滑钮中心活动区间按半径内缩，
 * 两端与容器齐平且与刻度点像素对齐。
 */

import {
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { cn } from "../cn";

export interface SliderMark {
  value: number;
  label?: ReactNode;
  /** 突出标记（如推荐基准值：轨道竖刻度 + accent-text 标签） */
  highlight?: boolean;
}

export interface SliderProps extends Omit<
  ComponentProps<"input">,
  "type" | "size" | "value" | "defaultValue" | "min" | "max" | "step" | "onChange"
> {
  value?: number;
  defaultValue?: number;
  onValueChange?: (value: number) => void;
  /** 拖拽松手、方向键松开或点击刻度标记时提交最终值 */
  onValueCommit?: (value: number) => void;
  min?: number;
  max?: number;
  step?: number;
  size?: "sm" | "md";
  /** 轨道刻度微点与可选可点击文字标记 */
  marks?: readonly SliderMark[];
  /** 传入后在拖拽或键盘聚焦时于滑钮上方浮现数值气泡 */
  formatTooltip?: (value: number) => ReactNode;
}

const COMMIT_KEYS = new Set([
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "ArrowDown",
  "Home",
  "End",
  "PageUp",
  "PageDown",
]);

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value) || max <= min) return min;
  return Math.min(max, Math.max(min, value));
}

function toRatio(value: number, min: number, max: number): number {
  if (max <= min) return 0;
  return Math.min(1, Math.max(0, (value - min) / (max - min)));
}

function thumbCenterExpr(ratio: number, thumbPx: number): string {
  return `calc(${ratio} * (100% - ${thumbPx}px) + ${thumbPx / 2}px)`;
}

export function Slider({
  value: valueProp,
  defaultValue,
  onValueChange,
  onValueCommit,
  min = 0,
  max = 100,
  step = 1,
  size = "md",
  marks,
  formatTooltip,
  disabled,
  className,
  onPointerDown,
  onKeyUp,
  ...props
}: SliderProps) {
  const [internal, setInternal] = useState<number>(() => clamp(defaultValue ?? min, min, max));
  const [dragging, setDragging] = useState(false);

  const controlled = valueProp !== undefined;
  const current = clamp(controlled ? valueProp : internal, min, max);
  const ratio = toRatio(current, min, max);
  const thumbPx = size === "sm" ? 14 : 16;
  const pos = thumbCenterExpr(ratio, thumbPx);

  const latestRef = useRef(current);
  latestRef.current = current;
  const commitRef = useRef(onValueCommit);
  commitRef.current = onValueCommit;

  // 松手可能落在滑杆外，拖拽期间挂 window 统一收尾并提交终值
  useEffect(() => {
    if (!dragging) return;
    const finish = () => {
      setDragging(false);
      commitRef.current?.(latestRef.current);
    };
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
    return () => {
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
    };
  }, [dragging]);

  const updateValue = (next: number) => {
    const clamped = clamp(next, min, max);
    latestRef.current = clamped;
    if (!controlled) setInternal(clamped);
    onValueChange?.(clamped);
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLInputElement>) => {
    onPointerDown?.(event);
    if (!disabled) setDragging(true);
  };

  const handleKeyUp = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    onKeyUp?.(event);
    if (!disabled && COMMIT_KEYS.has(event.key)) {
      commitRef.current?.(latestRef.current);
    }
  };

  const handleMarkSelect = (markValue: number) => {
    if (disabled) return;
    const clamped = clamp(markValue, min, max);
    updateValue(clamped);
    commitRef.current?.(clamped);
  };

  const labeledMarks = marks?.filter(m => m.label != null) ?? [];

  return (
    <div
      data-dragging={dragging || undefined}
      data-disabled={disabled || undefined}
      className={cn(
        "group/sl relative w-full select-none",
        disabled && "pointer-events-none opacity-55",
        className
      )}
    >
      <div className="relative flex h-6 items-center">
        {/* input 在最前：轨道、滑钮与浮标是其后续兄弟，peer-focus-visible 才可达 */}
        <input
          {...props}
          type="range"
          min={min}
          max={max}
          step={step}
          value={current}
          disabled={disabled}
          onChange={e => updateValue(Number(e.target.value))}
          onPointerDown={handlePointerDown}
          onKeyUp={handleKeyUp}
          className={cn(
            "peer absolute inset-0 z-[2] m-0 size-full cursor-pointer appearance-none opacity-0 outline-none disabled:cursor-default",
            "[&::-webkit-slider-thumb]:appearance-none",
            size === "sm"
              ? "[&::-webkit-slider-thumb]:size-3.5"
              : "[&::-webkit-slider-thumb]:size-4"
          )}
        />

        {/* 轨道槽 + 已填进度 + 可选刻度微点 */}
        <div
          aria-hidden
          className={cn(
            "bg-track pointer-events-none relative w-full rounded-full",
            size === "sm" ? "h-[3px]" : "h-1"
          )}
        >
          <div
            style={{ width: pos }}
            className={cn(
              "bg-accent ease-tau-out absolute inset-y-0 left-0 rounded-full transition-[background-color] duration-[140ms]",
              "group-hover/sl:bg-accent-hover group-data-[dragging=true]/sl:bg-accent-hover"
            )}
          />
          {marks?.map((mark, index) => {
            const markRatio = toRatio(mark.value, min, max);
            const passed = current >= mark.value;
            return (
              <span
                key={`${mark.value}-${index}`}
                style={{ left: thumbCenterExpr(markRatio, thumbPx) }}
                className={cn(
                  "pointer-events-none absolute top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full",
                  mark.highlight
                    ? "bg-accent h-2 w-[2px] opacity-85"
                    : cn("size-[3px]", passed ? "bg-ink-inverse opacity-75" : "bg-ink-3 opacity-55")
                )}
              />
            );
          })}
        </div>

        {/* 浮纸陶环滑钮 */}
        <span
          aria-hidden
          style={{ left: pos }}
          className={cn(
            "bg-surface border-accent pointer-events-none absolute top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full border-2",
            "shadow-[0_1px_3px_rgba(0,0,0,0.16)]",
            "ease-tau-out transition-[border-color,box-shadow] duration-[140ms]",
            "group-hover/sl:border-accent-hover group-hover/sl:shadow-[0_2px_5px_rgba(0,0,0,0.22)]",
            "group-data-[dragging=true]/sl:border-accent-hover group-data-[dragging=true]/sl:shadow-[var(--tau-focus-ring),0_2px_5px_rgba(0,0,0,0.22)]",
            "peer-focus-visible:border-accent-hover peer-focus-visible:shadow-[var(--tau-focus-ring),0_2px_5px_rgba(0,0,0,0.22)]",
            size === "sm" ? "size-3.5" : "size-4"
          )}
        />

        {/* 可选拖拽/聚焦数值气泡 */}
        {formatTooltip && (
          <span
            aria-hidden
            style={{ left: pos }}
            className={cn(
              "bg-ink-1 text-ink-inverse shadow-card pointer-events-none absolute bottom-[calc(100%+6px)] z-10",
              "-translate-x-1/2 translate-y-[2px] rounded-[6px] px-[7px] py-[2px] text-[11px] leading-[1.45] font-semibold whitespace-nowrap tabular-nums opacity-0",
              "ease-tau-out transition-[opacity,transform] duration-[120ms]",
              "group-data-[dragging=true]/sl:translate-y-0 group-data-[dragging=true]/sl:opacity-100",
              "peer-focus-visible:translate-y-0 peer-focus-visible:opacity-100"
            )}
          >
            {formatTooltip(current)}
            <span className="border-t-ink-1 absolute top-full left-1/2 -translate-x-1/2 border-4 border-transparent" />
          </span>
        )}
      </div>

      {/* 可点击文字刻度行 */}
      {labeledMarks.length > 0 && (
        <div className="relative mt-0.5 h-[18px]">
          {labeledMarks.map((mark, index) => {
            const markRatio = toRatio(mark.value, min, max);
            const atStart = markRatio <= 0.02;
            const atEnd = markRatio >= 0.98;
            const left = atStart ? "0" : atEnd ? "100%" : thumbCenterExpr(markRatio, thumbPx);
            const align = atStart
              ? "translate-x-0"
              : atEnd
                ? "-translate-x-full"
                : "-translate-x-1/2";
            return (
              <button
                key={`${mark.value}-${index}`}
                type="button"
                disabled={disabled}
                onClick={() => handleMarkSelect(mark.value)}
                style={{ left }}
                className={cn(
                  "ease-tau-out absolute top-0 cursor-pointer rounded-[4px] px-0.5 text-[11px] leading-[1.4] whitespace-nowrap tabular-nums outline-none transition-colors",
                  "focus-visible:shadow-[var(--tau-focus-ring)]",
                  align,
                  mark.highlight
                    ? "text-accent-text hover:text-accent font-medium"
                    : "text-ink-3 hover:text-ink-1"
                )}
              >
                {mark.label}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

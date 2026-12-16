import clsx from "clsx";
import { isMac, isWinOrLinux } from "@/platform";
import { MacTrafficLights, WindowControls } from "./WindowControls";

export interface StartupScreenProps {
  /** 主状态文案（如「正在准备应用」「正在加载内容插件」「正在打开资料库」） */
  title: string;
  /** 可选细节文案（如当前正在扫描/装配的插件名、或正在打开的资料库名） */
  detail?: string;
  /** 可选确定进度：total > 0 时展示「current / total」与真实比例进度条 */
  progress?: {
    current: number;
    total: number;
    label?: string;
  };
  /** 无确定总量但需要表达持续进展时展示柔和流光进度轨 */
  indeterminate?: boolean;
  error?: boolean;
}

/**
 * 统一启动过渡画面：从首帧冷启动到资料库就绪共用同一居中视觉锚点与窗口栏，
 * 避免阶段切换时的布局跳动与样式割裂。保持轻依赖以便首帧立即挂载。
 */
export function StartupScreen({
  title,
  detail,
  progress,
  indeterminate = false,
  error = false,
}: StartupScreenProps) {
  const determinate = progress && progress.total > 0 ? progress : null;
  const ratio = determinate
    ? Math.max(0, Math.min(100, (determinate.current / determinate.total) * 100))
    : 0;
  const countText = determinate
    ? (determinate.label ?? `${determinate.current} / ${determinate.total}`)
    : "";
  const hasDetailRow = Boolean(detail || countText);
  const showTrack = !error && (Boolean(determinate) || indeterminate);

  return (
    <main className="app bg-page font-tau text-tau-body text-ink-1 relative isolate grid h-screen min-w-0 grid-rows-[var(--tau-titlebar-h)_1fr] overflow-hidden antialiased select-none">
      {/* 极淡暖纸极光底，与主壳层 AuroraBackdrop 自然衔接 */}
      <div aria-hidden className="pointer-events-none absolute inset-0 -z-10 overflow-hidden">
        <span className="absolute -top-[35%] left-[15%] h-[80%] w-[68%] rounded-full bg-[radial-gradient(closest-side,color-mix(in_oklab,var(--tau-glow-1)_58%,transparent),transparent)] blur-[40px]" />
        <span className="absolute -right-[18%] -bottom-[30%] h-[78%] w-[60%] rounded-full bg-[radial-gradient(closest-side,color-mix(in_oklab,var(--tau-glow-2)_48%,transparent),transparent)] blur-[40px]" />
      </div>

      <header className="app-region-drag flex items-center justify-between px-3.5">
        {isMac ? <MacTrafficLights collapsed={false} /> : <span />}
        {isWinOrLinux && (
          <div className="app-region-no-drag">
            <WindowControls />
          </div>
        )}
      </header>

      <div
        role={error ? "alert" : "status"}
        aria-live="polite"
        className="flex flex-col items-center justify-center px-6 pb-10 text-center"
      >
        <div className="flex w-full max-w-[360px] flex-col items-center">
          {/* 固定高度 Spinner 槽位，避免主文案垂直跳动 */}
          <div className="mb-3.5 flex h-6 items-center justify-center">
            {!error && (
              <span
                aria-hidden
                className="border-accent/30 border-t-accent inline-block size-[18px] animate-spin rounded-full border-2"
              />
            )}
          </div>

          <p
            className={clsx(
              "text-tau-title font-medium tracking-tight",
              error ? "text-danger" : "text-ink-1"
            )}
          >
            {title}
          </p>

          {/* 固定高度细节与进度槽：细节出现或消失不撑跳主标题 */}
          <div className="mt-2.5 flex min-h-[44px] w-full flex-col items-center">
            <div
              className={clsx(
                "text-tau-sm text-ink-2 flex w-full items-center justify-center gap-2 transition-opacity duration-200",
                hasDetailRow ? "opacity-100" : "opacity-0"
              )}
            >
              <span className="max-w-[240px] truncate">{detail || "\u00a0"}</span>
              {detail && countText && (
                <span aria-hidden className="text-ink-3">
                  ·
                </span>
              )}
              {countText && <span className="text-ink-3 tabular-nums">{countText}</span>}
            </div>

            <div
              className={clsx(
                "bg-track relative mt-2.5 h-[3px] w-[216px] overflow-hidden rounded-full transition-opacity duration-200",
                showTrack ? "opacity-100" : "opacity-0"
              )}
            >
              {determinate ? (
                <div
                  role="progressbar"
                  aria-label={title}
                  aria-valuenow={determinate.current}
                  aria-valuetext={determinate.label}
                  aria-valuemin={0}
                  aria-valuemax={determinate.total}
                  style={{ width: `${ratio}%` }}
                  className="bg-accent h-full rounded-full transition-[width] duration-200 ease-out"
                />
              ) : (
                showTrack && (
                  <i className="bg-accent animate-progress-flow absolute inset-y-0 block w-1/3 rounded-full" />
                )
              )}
            </div>
          </div>
        </div>
      </div>
    </main>
  );
}

/** 字节、时长与相对时间的纯格式化工具（保持 tabular-nums 稳定字宽）。 */

export function formatSpaceBytes(bytes: number, locale = "zh-CN"): string {
  const safe = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  if (safe < 1024) return `${safe.toLocaleString(locale)} B`;
  const gb = safe / (1024 * 1024 * 1024);
  if (gb >= 1) {
    return `${gb.toLocaleString(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} GB`;
  }
  const mb = safe / (1024 * 1024);
  if (mb >= 1) {
    const digits = 1;
    return `${mb.toLocaleString(locale, { minimumFractionDigits: digits, maximumFractionDigits: digits })} MB`;
  }
  const kb = Math.max(1, Math.round(safe / 1024));
  return `${kb.toLocaleString(locale)} KB`;
}

export function formatElapsedClock(totalSeconds: number): string {
  const sec = Math.max(0, Math.floor(totalSeconds));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export function formatOptimizationPercent(
  completed: number | undefined,
  total: number | undefined
): number | null {
  if (
    typeof completed !== "number" ||
    typeof total !== "number" ||
    !Number.isFinite(completed) ||
    !Number.isFinite(total) ||
    total <= 0
  ) {
    return null;
  }
  const ratio = Math.max(0, Math.min(1, completed / total));
  return Math.floor(ratio * 100);
}

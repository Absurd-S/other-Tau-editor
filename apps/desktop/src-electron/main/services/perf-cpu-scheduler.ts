import {
  CPU_DURATION_MS,
  CPU_INTERVAL_US,
  HIGH_CPU_CORE_PERCENT,
  type PerfCpuCapture,
  type ProfilerTiming,
} from "../../../shared/perf-cpu";
import type { PerfIncident, PerfSource } from "../../../shared/perf-diagnostics";

type Result = ProfilerTiming &
  Pick<PerfCpuCapture, "profile" | "summary" | "actualDurationMs" | "profileOmitted">;
export class PerfCpuScheduler {
  private active?: AbortController;
  private nextAllowed = 0;
  private nextProcessAllowed = new Map<string, number>();
  private attempts: number[] = [];
  private closed = false;
  constructor(
    private options: {
      buildId: string;
      now?: () => number;
      capture: (source: PerfSource, signal: AbortSignal) => Promise<Result>;
      update: (id: string, value: PerfCpuCapture) => void;
    }
  ) {}

  consider(incident: PerfIncident) {
    if (
      incident.status !== "recording" ||
      this.closed ||
      (incident.cpu && incident.cpu.status !== "skipped")
    )
      return;
    const now = (this.options.now ?? Date.now)();
    this.attempts = this.attempts.filter(at => now - at < 30 * 60_000);
    // 普通异常和单次卡顿只留档。Profiler 启动本身可能阻塞渲染线程。
    const candidates = incident.reasons.map(reason => ({
      reason: reason.reason,
      pid: reason.pid,
      source: incident.events.findLast(event => event.source.pid === reason.pid)?.source,
    }));
    const supported = candidates.filter(
      row => row.source?.type === "main" || row.source?.type === "renderer"
    );
    // 采样可能因忙碌、冷却而推迟。保留原触发原因，但不为已恢复的进程补录。
    const target =
      supported.find(row => {
        if (row.reason !== "window-unresponsive") return false;
        const state = incident.events.findLast(
          event =>
            event.source.pid === row.pid &&
            (event.kind === "unresponsive" ||
              (event.kind === "context" && event.label === "window.responsive"))
        );
        return state?.kind === "unresponsive";
      }) ??
      supported.find(row => row.reason === "react-loop") ??
      supported.find(row => {
        if (row.reason !== "sustained-cpu") return false;
        const sample = incident.events.findLast(
          event =>
            event.source.pid === row.pid &&
            event.kind === "resource" &&
            event.values?.cpuCorePercent !== undefined
        );
        return (sample?.values?.cpuCorePercent ?? 0) >= HIGH_CPU_CORE_PERCENT;
      });
    const selected = target ?? supported[0] ?? candidates[0];
    const source = selected?.source;
    const processKey = `${source?.pid}:${source?.creationTime ?? 0}`;
    const value: PerfCpuCapture = {
      buildId: this.options.buildId,
      pid: source?.pid ?? selected?.pid ?? 0,
      type: source?.type ?? "unknown",
      webContentsId: source?.webContentsId,
      status: "skipped",
      startedAt: now,
      intervalUs: CPU_INTERVAL_US,
      durationMs: CPU_DURATION_MS,
    };
    const skip =
      !source || !["main", "renderer"].includes(source.type)
        ? "unsupported-process"
        : !target
          ? selected.reason === "heap-growth"
            ? "heap-only"
            : "passive-only"
          : this.active
            ? "busy"
            : this.attempts.length >= 6
              ? "window-budget"
              : now < Math.max(this.nextAllowed, this.nextProcessAllowed.get(processKey) ?? 0)
                ? "cooldown"
                : undefined;
    if (skip || !source) {
      if (incident.cpu?.reason !== skip || incident.cpu?.pid !== value.pid)
        this.options.update(incident.id, { ...value, reason: skip });
      return;
    }
    const controller = new AbortController();
    this.active = controller;
    this.nextAllowed = now + 10_000;
    this.nextProcessAllowed.set(processKey, now + 300_000);
    if (this.nextProcessAllowed.size > 64)
      this.nextProcessAllowed.delete(this.nextProcessAllowed.keys().next().value as string);
    this.attempts.push(now);
    this.options.update(incident.id, { ...value, status: "recording" });
    void Promise.resolve()
      .then(() => this.options.capture(source, controller.signal))
      .then(
        result => {
          this.options.update(incident.id, {
            ...value,
            ...result,
            status: controller.signal.aborted ? "interrupted" : "complete",
            endedAt: (this.options.now ?? Date.now)(),
          });
        },
        error => {
          const reason =
            error instanceof Error && /^[a-z-]{1,60}$/.test(error.message)
              ? error.message
              : "capture-failed";
          if (["inspector-busy", "debugger-busy"].includes(reason)) {
            this.attempts = this.attempts.filter(at => at !== now);
            this.nextProcessAllowed.delete(processKey);
          }
          this.options.update(incident.id, {
            ...value,
            status: controller.signal.aborted
              ? "interrupted"
              : ["inspector-busy", "debugger-busy"].includes(reason)
                ? "skipped"
                : "failed",
            reason,
            endedAt: (this.options.now ?? Date.now)(),
          });
        }
      )
      .finally(() => {
        if (this.active === controller) this.active = undefined;
      });
  }

  tick(incidents: readonly PerfIncident[]) {
    for (const incident of incidents) this.consider(incident);
  }

  close() {
    this.closed = true;
    this.active?.abort();
  }
}

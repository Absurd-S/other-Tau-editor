import type { BrowserWindow, WebContents } from "electron";
import { setTimeout as delay } from "node:timers/promises";
import { perfToken, type PerfInput, type PerfSource } from "../../../shared/perf-diagnostics";
import { cpuAssetUrl } from "./perf-cpu-profile";
import { acquireRendererDebugger } from "./renderer-debugger";

const interval = 512 * 1024;
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

// 只留安装包内的代码位置，不保存函数名、完整 URL、调用栈或对象值。
export function allocationHotspots(reply: unknown, root: string) {
  if (!record(reply) || !record(reply.profile) || !record(reply.profile.head))
    throw new Error("invalid-allocation-profile");
  const sites = new Map<
    string,
    { label: string; lineNumber: number; columnNumber: number; bytes: number }
  >();
  const stack: unknown[] = [reply.profile.head];
  let visited = 0;
  while (stack.length && visited++ < 4096) {
    const node = stack.pop();
    if (!record(node)) continue;
    if (Array.isArray(node.children)) {
      for (const child of node.children) {
        if (stack.length >= 4096) break;
        stack.push(child);
      }
    }
    const { callFrame: frame, selfSize } = node;
    if (
      !record(frame) ||
      typeof frame.url !== "string" ||
      typeof selfSize !== "number" ||
      !Number.isFinite(selfSize) ||
      selfSize <= 0
    )
      continue;
    const asset = cpuAssetUrl(frame.url, root);
    if (!asset.startsWith("renderer/assets/")) continue;
    const label = perfToken("allocation:" + asset.slice("renderer/assets/".length));
    const { lineNumber, columnNumber } = frame;
    if (
      !label ||
      typeof lineNumber !== "number" ||
      typeof columnNumber !== "number" ||
      !Number.isSafeInteger(lineNumber) ||
      !Number.isSafeInteger(columnNumber)
    )
      continue;
    const key = [label, lineNumber, columnNumber].join(":");
    const site = sites.get(key) ?? { label, lineNumber, columnNumber, bytes: 0 };
    site.bytes += selfSize;
    sites.set(key, site);
  }
  return [...sites.values()].sort((a, b) => b.bytes - a.bytes).slice(0, 5);
}

interface Observation {
  pid: number;
  samples: { at: number; used: number }[];
}

export class PerfAllocationSampler {
  private readonly observations = new WeakMap<WebContents, Observation>();
  private nextAllowed = 0;
  private active?: AbortController;
  private closed = false;

  constructor(
    private readonly root: string,
    private readonly report: (input: PerfInput, source: PerfSource) => void
  ) {}

  observe(win: BrowserWindow, source: PerfSource, used: number, now = Date.now()) {
    if (this.closed || source.role !== "main" || now < this.nextAllowed || this.active) return;
    const contents = win.webContents;
    if ((win.isVisible() && !win.isMinimized()) || win.isFocused() || used >= 1024) {
      this.observations.delete(contents);
      return;
    }
    const previous = this.observations.get(contents);
    const samples =
      previous?.pid === source.pid ? previous.samples.filter(row => now - row.at <= 60000) : [];
    if (samples.length && now - samples[samples.length - 1].at < 4000) return;
    samples.push({ at: now, used });
    this.observations.set(contents, { pid: source.pid, samples });
    // 结束采样也可能暂停页面。仅在持续隐藏且堆持续增长的窗口短采，过大时只留计数。
    if (
      samples.length < 4 ||
      now - samples[0].at < 15000 ||
      used - samples[0].used < 128 ||
      samples[samples.length - 2].used - samples[0].used < 64 ||
      contents.debugger.isAttached() ||
      contents.isDevToolsOpened()
    )
      return;
    this.nextAllowed = now + 30 * 60_000;
    const control = new AbortController();
    this.active = control;
    void this.capture(win, source, control.signal)
      .catch(() => {
        if (!this.closed)
          this.report(
            { kind: "collector", label: "allocation.sample", status: "error", t: Date.now() },
            source
          );
      })
      .finally(() => {
        this.active = undefined;
      });
  }

  private async capture(win: BrowserWindow, source: PerfSource, signal: AbortSignal) {
    const contents = win.webContents;
    const lease = acquireRendererDebugger(contents, "allocation");
    const restored = new AbortController();
    const cancellation = AbortSignal.any([signal, restored.signal]);
    const cancel = () => restored.abort();
    const release = () => lease.release();
    cancellation.addEventListener("abort", release, { once: true });
    const eligible = () =>
      !cancellation.aborted &&
      lease.alive() &&
      contents.getOSProcessId() === source.pid &&
      !win.isFocused() &&
      (!win.isVisible() || win.isMinimized());
    win.once("show", cancel);
    win.once("restore", cancel);
    win.once("focus", cancel);
    win.once("closed", cancel);
    const start = performance.now();
    try {
      if (!eligible()) return;
      await lease.send("HeapProfiler.startSampling", {
        samplingInterval: interval,
        includeObjectsCollectedByMajorGC: true,
        includeObjectsCollectedByMinorGC: true,
      });
      const opened = performance.now() - start;
      await delay(3000, undefined, { signal: cancellation });
      if (!eligible()) return;
      const end = performance.now();
      const reply = await lease.send("HeapProfiler.stopSampling");
      if (!eligible()) return;
      const t = Date.now();
      const sites = allocationHotspots(reply, this.root);
      this.report(
        {
          kind: "collector",
          label: "allocation.sample",
          status: "ok",
          t,
          values: {
            collectionMs: opened + performance.now() - end,
            count: sites.length,
          },
        },
        source
      );
      for (const { label, ...values } of sites)
        this.report({ kind: "collector", label, t, values }, source);
    } catch (error) {
      if (!signal.aborted && !restored.signal.aborted) throw error;
    } finally {
      cancellation.removeEventListener("abort", release);
      win.off("show", cancel);
      win.off("restore", cancel);
      win.off("focus", cancel);
      win.off("closed", cancel);
      lease.release();
    }
  }

  close() {
    this.closed = true;
    this.active?.abort();
  }
}

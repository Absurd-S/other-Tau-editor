// @vitest-environment node
import { expect, it, vi } from "vitest";
import { PerfDiagnostics } from "../perf-diagnostics";
import { PerfCpuScheduler } from "../perf-cpu-scheduler";

it("CPU 更新不重复启动采样，进程间共享冷却且故障不阻塞异常留档", async () => {
  let now = 1000;
  let release: (() => void) | undefined;
  const capture = vi.fn(
    () =>
      new Promise<{ actualDurationMs: number }>(resolve => {
        release = () => resolve({ actualDurationMs: 1 });
      })
  );
  const recorder = new PerfDiagnostics("test", {
    now: () => now,
    afterMs: 100,
    cooldownMs: 0,
    onIncident: incident => scheduler.consider(incident),
  });
  const scheduler = new PerfCpuScheduler({
    buildId: "test-build",
    now: () => now,
    capture,
    update: (id, value) => recorder.updateCpu(id, value),
  });
  recorder.record(
    { t: now, kind: "exception", label: "react-loop" },
    { pid: 1, type: "renderer", webContentsId: 1 }
  );
  await Promise.resolve();
  expect(capture).toHaveBeenCalledTimes(1);
  expect(recorder.snapshot().incidents[0].cpu?.status).toBe("recording");
  release?.();
  await vi.waitFor(() => expect(recorder.snapshot().incidents[0].cpu?.status).toBe("complete"));
  now += 101;
  recorder.record({ t: now, kind: "exception", label: "react-loop" }, { pid: 2, type: "main" });
  expect(recorder.snapshot().incidents.at(-1)?.cpu).toMatchObject({
    status: "skipped",
    reason: "cooldown",
  });
  now += 300_001;
  capture.mockImplementationOnce(() =>
    Promise.reject(new Error("native adapter failure with private path"))
  );
  recorder.record({ t: now, kind: "exception", label: "react-loop" }, { pid: 3, type: "main" });
  await vi.waitFor(() =>
    expect(recorder.snapshot().incidents.at(-1)?.cpu).toMatchObject({
      status: "failed",
      reason: "capture-failed",
    })
  );
  expect(recorder.snapshot().incidents.at(-1)?.status).toBe("recording");
});

it("关闭时取消当前采样，不再为新片段创建任务", async () => {
  let signal: AbortSignal | undefined;
  const recorder = new PerfDiagnostics("test", {
    onIncident: incident => scheduler.consider(incident),
  });
  const scheduler = new PerfCpuScheduler({
    buildId: "test",
    update: (id, value) => recorder.updateCpu(id, value),
    capture: (_source, current) => {
      signal = current;
      return new Promise((_, reject) =>
        current.addEventListener("abort", () => reject(new Error("cancelled")))
      );
    },
  });
  recorder.record(
    { t: Date.now(), kind: "exception", label: "react-loop" },
    { pid: 1, type: "main" }
  );
  await Promise.resolve();
  scheduler.close();
  expect(signal?.aborted).toBe(true);
  await vi.waitFor(() => expect(recorder.snapshot().incidents[0].cpu?.status).toBe("interrupted"));
});

it("后台进程先触发异常时，随后无响应的窗口仍能取得调用栈", async () => {
  let now = 1000;
  const recorder = new PerfDiagnostics("test", {
    now: () => now,
    onIncident: incident => scheduler.consider(incident),
  });
  const scheduler = new PerfCpuScheduler({
    buildId: "test",
    now: () => now,
    capture: async () => ({ actualDurationMs: 5000 }),
    update: (id, value) => recorder.updateCpu(id, value),
  });
  for (let i = 0; i < 4; i++) {
    recorder.record(
      { t: now, kind: "resource", values: { cpuCorePercent: 100 } },
      { pid: 1, type: "utility" }
    );
    now += 5000;
  }
  expect(recorder.snapshot().incidents[0].cpu).toMatchObject({ reason: "unsupported-process" });
  recorder.record({ t: now, kind: "unresponsive" }, { pid: 2, type: "renderer", webContentsId: 3 });
  await vi.waitFor(() =>
    expect(recorder.snapshot().incidents[0].cpu).toMatchObject({ pid: 2, status: "complete" })
  );
  expect(recorder.snapshot().incidents[0].cpuHistory).toEqual([
    expect.objectContaining({ pid: 1, reason: "unsupported-process" }),
  ]);
});

it("长会话不会永久耗尽采样预算", async () => {
  let now = 1000;
  const recorder = new PerfDiagnostics("test", {
    now: () => now,
    cooldownMs: 0,
    onIncident: incident => scheduler.consider(incident),
  });
  const scheduler = new PerfCpuScheduler({
    buildId: "test",
    now: () => now,
    capture: async () => ({ actualDurationMs: 5000 }),
    update: (id, value) => recorder.updateCpu(id, value),
  });
  for (let i = 0; i < 7; i++) {
    recorder.record(
      { t: now, kind: "exception", label: "react-loop" },
      { pid: i + 1, type: "main" }
    );
    await vi.waitFor(() =>
      expect(recorder.snapshot().incidents.at(-1)?.cpu?.status).toBe("complete")
    );
    now += 300_001;
  }
});

it("采样忙碌时保留候选，后续 tick 在冷却结束后恢复录制", async () => {
  let now = 1000;
  let release: (() => void) | undefined;
  const recorder = new PerfDiagnostics("test", {
    now: () => now,
    cooldownMs: 0,
    onIncident: incident => scheduler.consider(incident),
  });
  const scheduler = new PerfCpuScheduler({
    buildId: "test",
    now: () => now,
    capture: async () => {
      await new Promise<void>(resolve => {
        release = resolve;
      });
      return { actualDurationMs: 5000 };
    },
    update: (id, value) => recorder.updateCpu(id, value),
  });
  recorder.record({ t: now, kind: "exception", label: "react-loop" }, { pid: 1, type: "main" });
  await Promise.resolve();
  recorder.finish(false);
  now += 101;
  recorder.record({ t: now, kind: "exception", label: "react-loop" }, { pid: 2, type: "main" });
  expect(recorder.snapshot().incidents.at(-1)?.cpu?.reason).toBe("busy");
  release?.();
  await vi.waitFor(() => expect(recorder.snapshot().incidents[0].cpu?.status).toBe("complete"));
  const candidate = recorder.snapshot().incidents.at(-1);
  if (!candidate) throw new Error("缺少第二个异常片段");
  now += 10_000;
  scheduler.tick([candidate]);
  expect(recorder.snapshot().incidents.at(-1)?.cpu?.status).toBe("recording");
  await Promise.resolve();
  release?.();
});

it("外部调试会话占用期间不耗尽录制预算，释放后可取得调用栈", async () => {
  let now = 1000;
  let busy = true;
  const recorder = new PerfDiagnostics("test", {
    now: () => now,
    afterMs: 100,
    cooldownMs: 0,
    onIncident: incident => scheduler.consider(incident),
  });
  const scheduler = new PerfCpuScheduler({
    buildId: "test",
    now: () => now,
    capture: async () => {
      if (busy) throw new Error("debugger-busy");
      return { actualDurationMs: 5000 };
    },
    update: (id, value) => recorder.updateCpu(id, value),
  });
  for (let i = 0; i < 6; i++) {
    recorder.record(
      { t: now, kind: "exception", label: "react-loop" },
      { pid: 1, type: "renderer", webContentsId: 1 }
    );
    await vi.waitFor(() =>
      expect(recorder.snapshot().incidents.at(-1)?.cpuHistory).toEqual(
        expect.arrayContaining([expect.objectContaining({ reason: "debugger-busy" })])
      )
    );
    now += 10_001;
  }
  busy = false;
  recorder.record(
    { t: now, kind: "exception", label: "react-loop" },
    { pid: 1, type: "renderer", webContentsId: 1 }
  );
  await vi.waitFor(() =>
    expect(recorder.snapshot().incidents.at(-1)?.cpu?.status).toBe("complete")
  );
});

it("打开大画布的堆增长保留异常与采样预算，随后同窗口无响应仍能取得 CPU 栈", async () => {
  // 只有堆增长时启动 V8 采样，曾在拖动 PDF 卡后同步阻塞窗口近一秒。
  let now = 1000;
  const recorder = new PerfDiagnostics("test", {
    now: () => now,
    onIncident: incident => scheduler.consider(incident),
  });
  const scheduler = new PerfCpuScheduler({
    buildId: "test",
    now: () => now,
    capture: async () => ({ actualDurationMs: 5000 }),
    update: (id, value) => recorder.updateCpu(id, value),
  });
  const source = { pid: 2, type: "renderer" as const, webContentsId: 3 };
  recorder.record({ t: now, kind: "heap", values: { usedMB: 70 } }, source);
  now += 5000;
  recorder.record({ t: now, kind: "heap", values: { usedMB: 259 } }, source);
  scheduler.tick(recorder.snapshot().incidents);
  const incident = recorder.snapshot().incidents[0];
  expect(incident.reasons).toContainEqual(
    expect.objectContaining({ reason: "heap-growth", pid: 2 })
  );
  expect(incident.cpu).toMatchObject({ status: "skipped", reason: "heap-only" });
  recorder.record({ t: now, kind: "unresponsive" }, source);
  await vi.waitFor(() =>
    expect(recorder.snapshot().incidents[0].cpu).toMatchObject({
      status: "complete",
      pid: 2,
    })
  );
  scheduler.close();
});

it("普通异常和卡顿只留档，升级为持续高占用时只采样对应进程并标明启动重叠帧", async () => {
  // 一次弹窗异常触发 Profiler.start，曾额外阻塞渲染线程近一秒。
  let now = 1000;
  const recorder = new PerfDiagnostics("upgrade", {
    now: () => now,
    onIncident: incident => scheduler.consider(incident),
  });
  const scheduler = new PerfCpuScheduler({
    buildId: "test",
    now: () => now,
    update: (id, value) => recorder.updateCpu(id, value),
    capture: async () => ({ profilerStartAt: now, profilerStartMs: 600 }),
  });
  const main = { pid: 1, type: "main" };
  const renderer = { pid: 2, type: "renderer", webContentsId: 3 };
  recorder.record({ t: now, kind: "exception", label: "react-error" }, main);
  recorder.record({ t: now, kind: "longtask", ms: 600 }, renderer);
  recorder.record({ t: now, kind: "ipc", ms: 1200 }, main);
  scheduler.tick(recorder.snapshot().incidents);
  expect(recorder.snapshot().incidents[0].cpu).toMatchObject({ status: "skipped" });
  for (const t of [1000, 6000, 11000, 16000]) {
    now = t;
    recorder.record({ t, kind: "resource", values: { cpuCorePercent: 92 } }, renderer);
  }
  recorder.record({ t: now - 10, kind: "frame", ms: 650 }, renderer);
  await vi.waitFor(() =>
    expect(recorder.snapshot().incidents[0].cpu).toMatchObject({
      status: "complete",
      pid: renderer.pid,
    })
  );
  recorder.record({ t: now + 10, kind: "frame", ms: 55 }, { ...renderer, pid: 3 });
  recorder.record({ t: now + 600, kind: "frame", ms: 55 }, renderer);
  recorder.record({ t: now + 550, kind: "frame", ms: 60 }, renderer);
  const { events, incidents } = recorder.snapshot();
  for (const rows of [events, incidents[0].events]) {
    expect(rows.filter(row => row.profilerStartOverlap).map(row => row.t)).toEqual([15990, 16550]);
  }
});

it("冷却期间窗口恢复且 CPU 已回落时，保留原现场但不为旧原因补录", async () => {
  let now = 1000;
  const recorder = new PerfDiagnostics("recovered", {
    now: () => now,
    cooldownMs: 0,
    onIncident: incident => scheduler.consider(incident),
  });
  const scheduler = new PerfCpuScheduler({
    buildId: "test",
    now: () => now,
    update: (id, value) => recorder.updateCpu(id, value),
    capture: async () => ({ actualDurationMs: 5000 }),
  });
  const source = { pid: 3, type: "renderer", webContentsId: 5 };
  recorder.record({ t: now, kind: "unresponsive" }, source);
  await vi.waitFor(() => expect(recorder.snapshot().incidents[0].cpu?.status).toBe("complete"));
  recorder.finish(false);
  now += 280_000;
  recorder.record({ t: now, kind: "unresponsive" }, source);
  recorder.record({ t: now, kind: "context", label: "window.responsive" }, source);
  for (const cpuCorePercent of [91, 94, 96, 95, 1]) {
    recorder.record({ t: now, kind: "resource", values: { cpuCorePercent } }, source);
    now += 5000;
  }
  scheduler.tick(recorder.snapshot().incidents);
  const recovered = recorder.snapshot().incidents.at(-1);
  expect(recovered?.reasons.map(row => row.reason)).toEqual([
    "window-unresponsive",
    "sustained-cpu",
  ]);
  expect(recovered?.cpu?.status).toBe("skipped");
});

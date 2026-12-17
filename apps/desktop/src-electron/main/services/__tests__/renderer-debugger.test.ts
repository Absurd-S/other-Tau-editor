// @vitest-environment node
import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import { acquireRendererDebugger } from "../renderer-debugger";
import { allocationHotspots, PerfAllocationSampler } from "../perf-allocations";

function transport() {
  const debuggerApi = new EventEmitter();
  let attached = false;
  const api = Object.assign(debuggerApi, {
    isAttached: () => attached,
    attach: vi.fn(() => {
      attached = true;
    }),
    detach: vi.fn(() => {
      attached = false;
      debuggerApi.emit("detach");
    }),
    sendCommand: vi.fn(async () => ({})),
  });
  const contents = { debugger: api, isDestroyed: () => false, isDevToolsOpened: () => false };
  return { contents, api };
}

it("分配采样不抢占媒体或外部调试连接，结束后允许重新订阅", () => {
  const { contents, api } = transport();
  const media = acquireRendererDebugger(contents, "media");
  expect(() => acquireRendererDebugger(contents, "allocation")).toThrow("debugger-busy");
  expect(media.alive()).toBe(true);
  media.release();
  const sampling = acquireRendererDebugger(contents, "allocation");
  sampling.release();
  expect(api.isAttached()).toBe(false);
  const next = acquireRendererDebugger(contents, "media");
  expect(next.alive()).toBe(true);
  next.release();
});

it("分配热点合并同一产物的代码位置，丢弃外部脚本和原始函数名", () => {
  const node = (url: string, selfSize: number) => ({
    selfSize,
    callFrame: { url, lineNumber: 2, columnNumber: 4, functionName: "sensitive" },
  });
  const sites = allocationHotspots(
    {
      profile: {
        head: {
          children: [
            node("file:///private/app/dist/assets/editor.js?token=secret", 7),
            node("file:///private/app/dist/assets/editor.js", 12),
            node("https://external.invalid/dist/assets/other.js", 500),
            node("file:///private/app/dist/assets/../secret.js", 300),
          ],
        },
      },
    },
    "/private/app"
  );
  expect(sites).toEqual([
    { label: "allocation:editor.js", lineNumber: 2, columnNumber: 4, bytes: 19 },
  ]);
});

it("CPU 结束只释放自己的租约，媒体订阅在最后一个租约释放前继续有效", async () => {
  const { contents, api } = transport();
  const media = acquireRendererDebugger(contents, "media");
  const received: string[] = [];
  media.onMessage(method => received.push(method));
  const cpu = acquireRendererDebugger(contents, "profiler");
  await cpu.send("Profiler.enable");
  cpu.release();
  api.emit("message", {}, "Media.playerCreated", {});
  expect(received).toEqual(["Media.playerCreated"]);
  expect(media.alive()).toBe(true);
  expect(api.detach).not.toHaveBeenCalled();
  media.release();
  expect(api.isAttached()).toBe(false);
});

it("外部连接不可抢占，连接被外部终止后旧租约不可释放新连接", async () => {
  const { contents, api } = transport();
  api.attach();
  expect(() => acquireRendererDebugger(contents, "media")).toThrow("debugger-busy");
  api.detach();
  const media = acquireRendererDebugger(contents, "media");
  api.detach();
  api.attach();
  media.release();
  expect(api.isAttached()).toBe(true);
  await expect(media.send("Media.enable")).rejects.toThrow("target-detached");
});

it("窗口恢复立即释放采样连接，迟到的采样结果不会上报或断开新的媒体连接", async () => {
  const { contents, api } = transport();
  const win = Object.assign(new EventEmitter(), {
    webContents: { ...contents, getOSProcessId: () => 17 },
    isVisible: () => false,
    isFocused: () => false,
    isMinimized: () => true,
  });
  const reply = Promise.withResolvers<object>();
  api.sendCommand.mockImplementationOnce(() => reply.promise);
  const report = vi.fn();
  const sampler = new PerfAllocationSampler("/test", report);
  [100, 145, 195, 250].forEach((used, index) =>
    sampler.observe(
      win as unknown as Electron.BrowserWindow,
      { pid: 17, role: "main", type: "Tab" },
      used,
      index * 5000
    )
  );
  expect(api.isAttached()).toBe(true);
  win.emit("show");
  const media = acquireRendererDebugger(win.webContents, "media");
  reply.resolve({});
  await vi.waitFor(() => expect(win.listenerCount("focus")).toBe(0));
  expect(media.alive()).toBe(true);
  expect(report).not.toHaveBeenCalled();
  media.release();
  sampler.close();
});

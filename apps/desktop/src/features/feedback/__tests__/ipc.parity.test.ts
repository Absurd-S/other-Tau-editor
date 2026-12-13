// @vitest-environment node
import { beforeEach, expect, it, vi } from "vitest";
import {
  FeedbackCommandError,
  feedbackResult,
} from "../../../../src-electron/main/services/app-feedback";
const wire = vi.hoisted(() => vi.fn());
const onWire = vi.hoisted(() => vi.fn());
const offWire = vi.hoisted(() => vi.fn());
vi.mock("@/electron", () => ({ invoke: wire, on: onWire, off: offWire }));

beforeEach(() => {
  vi.resetModules();
  wire.mockReset();
  onWire.mockReset();
  offWire.mockReset();
});

it("后台模块尚未就绪时，并发的收件箱命令等待初始化完成再访问通道", async () => {
  let finish!: (result: { success: boolean }) => void;
  const ready = new Promise<{ success: boolean }>(resolve => {
    finish = resolve;
  });
  const snapshot = { items: [], revision: 0, lastSyncedAt: null };
  let registered = false;
  wire.mockImplementation(async (channel: string) => {
    if (channel === "module-init:init-module") {
      const result = await ready;
      registered = result.success;
      return result;
    }
    if (!registered) throw new Error(`No handler registered for '${channel}'`);
    return snapshot;
  });
  const { getFeedbackInbox, syncFeedbackInbox } = await import("../../../commands/feedback");
  // 侧栏可在 BACKGROUND 初始化前挂载；首次读取和手动同步必须共用就绪任务。
  const pending = Promise.allSettled([getFeedbackInbox(), syncFeedbackInbox()]);
  expect(wire.mock.calls).toEqual([["module-init:init-module", "app-feedback"]]);
  finish({ success: true });
  await expect(pending).resolves.toEqual([
    { status: "fulfilled", value: snapshot },
    { status: "fulfilled", value: snapshot },
  ]);
});

it("捕获失败跨IPC后保留错误代码、原诊断和参数，调用者仍收到拒绝", async () => {
  const { captureWindow } = await import("../../../commands/feedback");
  const { FeedbackHostError } = await import("../errors");
  const message = "原始窗口诊断";
  const encoded = await feedbackResult(() => {
    throw new FeedbackCommandError("FEEDBACK_WINDOW_UNAVAILABLE", message, { windowId: 17 });
  });
  wire.mockImplementation(async (channel: string) =>
    channel === "module-init:init-module" ? { success: true } : structuredClone(encoded)
  );
  let received: unknown;
  try {
    await captureWindow(17);
  } catch (error) {
    received = error;
  }
  expect(received).toBeInstanceOf(FeedbackHostError);
  expect(received).toMatchObject({
    code: "FEEDBACK_WINDOW_UNAVAILABLE",
    message,
    params: { windowId: 17 },
  });
  expect(wire).toHaveBeenLastCalledWith("app-feedback:capture", 17);
});

it("服务端声明的提交失败仍作为响应返回，不被误判为命令异常", async () => {
  const { submitFeedback } = await import("../../../commands/feedback");
  const encoded = await feedbackResult(() => ({
    ok: false as const,
    reason: "limit" as const,
    message: "服务端原始诊断",
  }));
  wire.mockImplementation(async (channel: string) =>
    channel === "module-init:init-module" ? { success: true } : structuredClone(encoded)
  );
  const input = {
    kind: "bug" as const,
    message: "用户正文",
    clientRequestId: "request-identifier",
    includeContext: true,
    theme: "paper · light",
    images: [],
    logs: { app: false, perf: false },
  };
  const result = await submitFeedback(input);
  expect(result).toEqual({ ok: false, reason: "limit", message: "服务端原始诊断" });
  expect(wire).toHaveBeenLastCalledWith("app-feedback:submit", input);
});

it("收件箱变更事件剥离 IPC event 参数后再交给订阅者，退订优先走 on 返回的清理函数", async () => {
  // 回归：ipcRenderer.on 首参为 IpcRendererEvent，未剥离时渲染端把 event 当 snapshot，已读广播无法清掉未读角标
  const dispose = vi.fn();
  let registered: ((event: unknown, payload: unknown) => void) | undefined;
  onWire.mockImplementation(
    (_channel: string, listener: (event: unknown, payload: unknown) => void) => {
      registered = listener;
      return dispose;
    }
  );
  const { onFeedbackInboxChanged } = await import("../../../commands/feedback");
  const received: unknown[] = [];
  const unsubscribe = onFeedbackInboxChanged(snapshot => received.push(snapshot));
  const snapshot = { items: [], revision: 2, lastSyncedAt: 1700000000000 };
  registered?.({ sender: {} }, snapshot);
  expect(received).toEqual([snapshot]);
  unsubscribe();
  expect(dispose).toHaveBeenCalledTimes(1);
  expect(offWire).not.toHaveBeenCalled();
});

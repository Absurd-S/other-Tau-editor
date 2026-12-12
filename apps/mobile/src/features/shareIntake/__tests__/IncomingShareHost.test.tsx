import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { IncomingShareHost } from "../IncomingShareHost";
import type { ShareIntakeSheetProps } from "../ShareIntakeSheet";
import type { IncomingShareBatch, IncomingShareTakeResult } from "../../../types";

const bridge = vi.hoisted(() => ({
  take: vi.fn(),
  acknowledge: vi.fn(),
  release: vi.fn(),
  openMarkdown: vi.fn(),
  error: vi.fn(),
  sheet: null as ShareIntakeSheetProps | null,
  foreground: undefined as (() => void) | undefined,
}));
vi.mock("../../../services/tauri", () => ({
  takeIncomingShare: bridge.take,
  acknowledgeIncomingShare: bridge.acknowledge,
  releaseIncomingShare: bridge.release,
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (_name: string, receive: () => void) => {
    bridge.foreground = receive;
    return () => {
      if (bridge.foreground === receive) bridge.foreground = undefined;
    };
  },
}));
vi.mock("../../../router", () => ({
  useNavigator: () => ({ pushForResult: bridge.openMarkdown }),
}));
vi.mock("../../../app/AppContext", () => ({
  useAppContext: () => ({ presentError: bridge.error }),
}));
vi.mock("../ShareIntakeSheet", () => ({
  ShareIntakeSheet: (props: ShareIntakeSheetProps) => {
    bridge.sheet = props;
    return <div data-batch={props.batch.batchId} data-open={props.open} />;
  },
}));
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}
const batch = (id: string): IncomingShareBatch => ({
  batchId: id,
  text: id,
  attachments: [],
  truncatedCount: 0,
  failedCount: 0,
});
const received = (value: IncomingShareBatch): IncomingShareTakeResult => ({
  status: "batch",
  batch: value,
});
const host = document.createElement("div");
let root: ReturnType<typeof createRoot> | undefined;
function sheet() {
  if (!bridge.sheet) throw new Error("分享面板尚未打开");
  return bridge.sheet;
}
async function mount() {
  bridge.acknowledge.mockImplementation(async () => undefined);
  bridge.release.mockImplementation(async () => undefined);
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root?.render(<IncomingShareHost />));
}
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  host.remove();
  bridge.sheet = null;
  bridge.foreground = undefined;
  vi.resetAllMocks();
});

it("保存时拒绝取消，确认和退出动画均结束后才交付下一批，旧回调不影响新批次", async () => {
  bridge.take
    .mockResolvedValueOnce(received(batch("a")))
    .mockResolvedValueOnce(received(batch("b")))
    .mockResolvedValue({ status: "empty" });
  await mount();
  const first = sheet();
  const acknowledgement = deferred<void>();
  bridge.acknowledge.mockReturnValueOnce(acknowledgement.promise);
  await act(async () => {
    first.onBusyChange(true);
    window.dispatchEvent(new Event("tau:incoming-share"));
    first.onDismiss();
  });
  expect(host.querySelector('[data-batch="a"]')?.getAttribute("data-open")).toBe("true");
  expect(bridge.acknowledge).not.toHaveBeenCalled();
  await act(async () => {
    first.onComplete();
    first.onBusyChange(false);
    first.onClosed();
  });
  expect(host.querySelector('[data-batch="b"]')).toBeNull();
  await act(async () => acknowledgement.resolve());
  await act(async () => first.onComplete());
  expect(host.querySelector('[data-batch="b"]')?.getAttribute("data-open")).toBe("true");
  expect(bridge.acknowledge.mock.calls.map(call => call[0])).toEqual(["a"]);
});

it("Markdown 未结束前不领取第二篇，页面结束确认后按顺序继续", async () => {
  const first = deferred<void>();
  const second = deferred<void>();
  bridge.openMarkdown.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const pending = ["a", "b"].map(id =>
    received({ ...batch(id), markdownHandoff: { title: id, markdown: `# ${id}` } })
  );
  pending.push(received(batch("next")));
  bridge.take.mockImplementation(async () => pending.shift() ?? { status: "empty" });
  await mount();
  await act(async () => window.dispatchEvent(new Event("tau:incoming-share")));
  expect(pending.map(value => value.status === "batch" && value.batch.batchId)).toEqual([
    "b",
    "next",
  ]);
  expect(host.querySelector("[data-batch]")).toBeNull();
  expect(bridge.acknowledge).not.toHaveBeenCalled();
  await act(async () => first.reject(new Error("dismissed")));
  expect(pending.map(value => value.status === "batch" && value.batch.batchId)).toEqual(["next"]);
  await act(async () => second.resolve());
  expect(host.querySelector('[data-batch="next"]')?.getAttribute("data-open")).toBe("true");
  expect(bridge.acknowledge.mock.calls.map(call => call[0])).toEqual(["a", "b"]);
  expect(bridge.error).not.toHaveBeenCalled();
});

it("扩展只落盘而没有 Opened 事件时，原生前台恢复仍会显示批次", async () => {
  let pending: IncomingShareTakeResult = { status: "empty" };
  bridge.take.mockImplementation(async () => {
    const next = pending;
    pending = { status: "empty" };
    return next;
  });
  await mount();
  expect(host.querySelector("[data-batch]")).toBeNull();
  pending = received(batch("recovered"));
  await act(async () => bridge.foreground?.());
  expect(host.querySelector('[data-batch="recovered"]')?.getAttribute("data-open")).toBe("true");
});

it("已消费的坏清单不会阻断后面的合法批次", async () => {
  bridge.take
    .mockResolvedValueOnce({
      status: "skipped",
      error: "INCOMING_SHARE_INVALID: malformed manifest",
    })
    .mockResolvedValueOnce(received(batch("valid")))
    .mockResolvedValue({ status: "empty" });
  await mount();
  expect(host.querySelector('[data-batch="valid"]')?.getAttribute("data-open")).toBe("true");
  expect(bridge.error).toHaveBeenCalledTimes(1);
});

it("传输失败停止消费，后续前台通知可以安全重试", async () => {
  bridge.take
    .mockRejectedValueOnce(new Error("IPC unavailable"))
    .mockResolvedValue({ status: "empty" });
  await mount();
  bridge.take.mockResolvedValueOnce(received(batch("retry")));
  await act(async () => bridge.foreground?.());
  expect(host.querySelector('[data-batch="retry"]')?.getAttribute("data-open")).toBe("true");
});

it("卸载期间返回的旧领取会退回，且不能关闭重挂后重投的批次", async () => {
  const stale = deferred<IncomingShareTakeResult>();
  bridge.take
    .mockReturnValueOnce(stale.promise)
    .mockResolvedValueOnce(received(batch("replayed")))
    .mockResolvedValue({ status: "empty" });
  await mount();
  const oldClaim = bridge.take.mock.calls[0]?.[0];
  await act(async () => root?.unmount());
  bridge.sheet = null;
  await mount();
  const newClaim = bridge.take.mock.calls[1]?.[0];
  expect(newClaim).not.toBe(oldClaim);
  await act(async () => stale.resolve(received(batch("replayed"))));
  expect(host.querySelector('[data-batch="replayed"]')?.getAttribute("data-open")).toBe("true");
  expect(bridge.release).toHaveBeenCalledWith(oldClaim);
  await act(async () => sheet().onDismiss());
  expect(bridge.acknowledge).toHaveBeenCalledWith("replayed", newClaim);
});

it("确认传输失败只重试确认，不重新打开已保存的表单", async () => {
  bridge.take
    .mockResolvedValueOnce(received(batch("saved")))
    .mockResolvedValueOnce(received(batch("next")))
    .mockResolvedValue({ status: "empty" });
  await mount();
  bridge.acknowledge.mockRejectedValueOnce(new Error("IPC unavailable"));
  const saved = sheet();
  await act(async () => {
    saved.onComplete();
    saved.onClosed();
  });
  expect(host.querySelector('[data-batch="saved"]')?.getAttribute("data-open")).toBe("false");
  await act(async () => bridge.foreground?.());
  expect(host.querySelector('[data-batch="next"]')?.getAttribute("data-open")).toBe("true");
  expect(bridge.acknowledge.mock.calls.map(call => call[0])).toEqual(["saved", "saved"]);
});

it("Markdown 导航失败退回后，下一次前台重试使用新领取标识", async () => {
  const retry = deferred<void>();
  bridge.openMarkdown
    .mockRejectedValueOnce(new Error("invalid-page"))
    .mockReturnValueOnce(retry.promise);
  const markdown = received({
    ...batch("markdown"),
    markdownHandoff: { title: "A", markdown: "# A" },
  });
  bridge.take
    .mockResolvedValueOnce(markdown)
    .mockResolvedValueOnce(markdown)
    .mockResolvedValue({ status: "empty" });
  await mount();
  const firstClaim = bridge.take.mock.calls[0]?.[0];
  expect(bridge.release).toHaveBeenCalledWith(firstClaim);
  await act(async () => bridge.foreground?.());
  expect(bridge.take.mock.calls.at(-1)?.[0]).not.toBe(firstClaim);
  expect(bridge.acknowledge).not.toHaveBeenCalled();
  await act(async () => retry.reject(new Error("dismissed")));
});

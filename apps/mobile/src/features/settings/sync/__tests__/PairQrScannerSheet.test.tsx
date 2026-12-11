import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PairQrScannerSheet } from "../PairQrScannerSheet";

const boundary = vi.hoisted(() => ({ image: vi.fn(), canvas: vi.fn() }));
vi.mock("@tau/shared/qr-code", async original => ({
  ...(await original<typeof import("@tau/shared/qr-code")>()),
  decodeQrFromImageFile: boundary.image,
  decodeQrFromCanvas: boundary.canvas,
}));
vi.mock("../../../../components/BottomSheet", () => ({
  BottomSheet: ({ open, children }: { open: boolean; children: React.ReactNode }) =>
    open ? children : null,
}));

let root: Root;
let host: HTMLDivElement;
let media: ReturnType<typeof vi.fn>;
let originalMedia: PropertyDescriptor | undefined;
const detected = vi.fn();
const closed = vi.fn();
const render = (open: boolean) =>
  act(async () =>
    root.render(<PairQrScannerSheet open={open} onClose={closed} onDetected={detected} />)
  );
const pairing = (sourceId: string) =>
  JSON.stringify({
    format: "tau-replica-pairing",
    version: 1,
    sourceId,
    epoch: "epoch",
    profileHash: "a".repeat(64),
    schemaRevision: 1,
  });
const pick = (name: string) =>
  act(async () => {
    const input = host.querySelector<HTMLInputElement>('input[type="file"]');
    if (!input) throw new Error("Image input missing");
    Object.defineProperty(input, "files", {
      configurable: true,
      value: [new File([name], `${name}.png`, { type: "image/png" })],
    });
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });

beforeEach(() => {
  vi.useFakeTimers();
  originalMedia = Object.getOwnPropertyDescriptor(navigator, "mediaDevices");
  media = vi.fn();
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: media },
  });
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  boundary.image.mockReset();
  boundary.canvas.mockReset().mockResolvedValue(null);
  detected.mockReset();
  closed.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  if (originalMedia) Object.defineProperty(navigator, "mediaDevices", originalMedia);
  else Reflect.deleteProperty(navigator, "mediaDevices");
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("等待视频播放时关闭会释放流，播放迟到结束不会留下扫描定时器", async () => {
  const stop = vi.fn();
  media.mockResolvedValue({ getTracks: () => [{ stop }] });
  let finish: () => void = () => undefined;
  vi.mocked(HTMLMediaElement.prototype.play).mockImplementation(
    () =>
      new Promise(resolve => {
        finish = resolve;
      })
  );
  await render(true);
  await render(false);
  await act(async () => finish());
  expect(stop).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
  expect(detected).not.toHaveBeenCalled();
});

it("相机授权迟到返回时释放原流且不开始扫描", async () => {
  const stop = vi.fn();
  const stream = { getTracks: () => [{ stop }] };
  let finish: (value: typeof stream) => void = () => undefined;
  media.mockImplementation(
    () =>
      new Promise(resolve => {
        finish = resolve;
      })
  );
  await render(true);
  await render(false);
  await act(async () => finish(stream));
  expect(stop).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it("关闭并重新扫码后忽略旧图片，只交付当前会话的配对信息", async () => {
  media.mockRejectedValue(new Error("camera denied"));
  let first: (value: string) => void = () => undefined;
  let second: (value: string) => void = () => undefined;
  boundary.image
    .mockImplementationOnce(
      () =>
        new Promise(resolve => {
          first = resolve;
        })
    )
    .mockImplementationOnce(
      () =>
        new Promise(resolve => {
          second = resolve;
        })
    );
  await render(true);
  await pick("first");
  await render(false);
  await render(true);
  await pick("second");
  await act(async () => first(pairing("first-library")));
  expect(detected).not.toHaveBeenCalled();
  expect(closed).not.toHaveBeenCalled();
  await act(async () => second(pairing("second-library")));
  expect(detected).toHaveBeenCalledExactlyOnceWith(pairing("second-library"));
  expect(closed).toHaveBeenCalledOnce();
});

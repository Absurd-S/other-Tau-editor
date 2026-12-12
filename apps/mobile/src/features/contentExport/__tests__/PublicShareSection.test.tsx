import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mobileLocaleSource } from "../../../services/i18n";
import { replaceLocalLibrary, setActiveDatabase } from "../../../services/database-runtime";
import type { PublicShareStateResponse } from "../../../services/tauri";

const {
  getStateMock,
  startPairingMock,
  pollPairingMock,
  cancelPairingMock,
  publishMock,
  cancelMock,
  checkOpMock,
  invalidateMock,
  openUrlMock,
} = vi.hoisted(() => ({
  getStateMock: vi.fn(),
  startPairingMock: vi.fn(),
  pollPairingMock: vi.fn(),
  cancelPairingMock: vi.fn(),
  publishMock: vi.fn(),
  cancelMock: vi.fn(),
  checkOpMock: vi.fn(),
  invalidateMock: vi.fn(),
  openUrlMock: vi.fn(async () => undefined),
}));

vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: openUrlMock }));
vi.mock("../../../services/tauri", () => ({
  publicShareGetState: getStateMock,
  publicShareStartPairing: startPairingMock,
  publicSharePollPairing: pollPairingMock,
  publicShareCancelPairing: cancelPairingMock,
  publicSharePublish: publishMock,
  publicShareCancel: cancelMock,
  publicShareCheckOperation: checkOpMock,
}));
vi.mock("../publicShare", async () => {
  const actual = await vi.importActual<typeof import("../publicShare")>("../publicShare");
  return {
    ...actual,
    buildPublicShareEditorContext: () => ({ builtinTypes: ["paragraph"], declarations: {} }),
    invalidatePublicShare: invalidateMock,
  };
});

import { PublicShareSection } from "../PublicShareSection";

function baseState(overrides: Partial<PublicShareStateResponse> = {}): PublicShareStateResponse {
  return {
    status: "ready",
    sourceId: "src-1",
    spaceId: "space-1",
    usage: {
      quotaBytes: 10_000_000,
      usedBytes: 1_200_000,
      reservedBytes: 0,
      reclaimingBytes: 0,
      breakdown: { snapshots: 200_000, images: 1_000_000, customPlugins: 0 },
      overQuota: false,
    },
    existing: null,
    pairing: null,
    pendingOperationId: null,
    preview: {
      title: "测试文章",
      contentType: "article",
      snapshotBytes: 4200,
      snapshotTooLarge: false,
      hostedImagesCount: 1,
      hostedBytes: 120_000,
      externalCount: 0,
      externalHosts: [],
      unsupported: [],
      plugins: [],
      missingTypes: [],
      contentSha256: "abc",
      modified: false,
    },
    ...overrides,
  };
}

let root: Root | null = null;
let host: HTMLDivElement | null = null;

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function findButton(pattern: RegExp): HTMLButtonElement {
  const buttons = Array.from(document.querySelectorAll("button"));
  const button = buttons.find(
    button =>
      pattern.test(button.textContent ?? "") ||
      pattern.test(button.getAttribute("aria-label") ?? "")
  );
  if (!button) throw new Error(`找不到动作 ${pattern}`);
  return button;
}

describe("PublicShareSection 状态流转", () => {
  beforeEach(() => {
    setActiveDatabase("share.db");
    mobileLocaleSource.setLocale("zh-CN");
    vi.clearAllMocks();
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root?.unmount());
    root = null;
    host = null;
    document.body.innerHTML = "";
  });

  it("未配对时生成 6 位配对码并展示倒计时卡片", async () => {
    getStateMock.mockResolvedValueOnce(
      baseState({ status: "needs-pairing", spaceId: null, usage: null })
    );
    startPairingMock.mockResolvedValueOnce({
      pairingId: "pair-1",
      code: "482917",
      expiresAt: Date.now() + 600_000,
    });

    await act(async () => {
      root!.render(<PublicShareSection open target={{ kind: "article", id: 7 }} />);
    });
    await flush();

    const pairBtn = findButton(/6 位配对码/);
    expect(pairBtn.disabled).toBe(false);
    await act(async () => {
      pairBtn!.click();
    });
    await flush();

    expect(document.body.textContent).toContain("482917");
    expect(startPairingMock).toHaveBeenCalledWith("src-1");
  });

  it("草稿发布成功后切换为已公开链接并支持二次确认取消公开", async () => {
    const liveShare = {
      shareId: "abc123",
      url: "https://share.taunote.app/abc123",
      revision: 1,
      publishedAt: Date.now(),
      publishedByDeviceName: "Tau Android",
      moderationState: "allowed",
      exclusiveBytes: 124_200,
    };
    getStateMock
      .mockResolvedValueOnce(baseState())
      .mockResolvedValueOnce(baseState({ existing: liveShare }))
      .mockResolvedValueOnce(baseState({ existing: null }));
    publishMock.mockResolvedValueOnce({
      status: "published",
      receipt: {
        operationId: "op-1",
        shareId: "abc123",
        url: liveShare.url,
        revision: 1,
        publishedAt: liveShare.publishedAt,
        usage: baseState().usage!,
      },
    });
    cancelMock.mockResolvedValueOnce({
      shareId: "abc123",
      authorState: "cancelled",
      usage: baseState().usage!,
    });

    await act(async () => {
      root!.render(<PublicShareSection open target={{ kind: "card", id: 42 }} />);
    });
    await flush();

    const publishBtn = findButton(/发布公开网页/);
    expect(publishBtn.disabled).toBe(false);
    await act(async () => {
      publishBtn!.click();
    });
    await flush();

    expect(publishMock).toHaveBeenCalledWith(expect.objectContaining({ kind: "card", id: 42 }));
    expect(invalidateMock).toHaveBeenCalledWith({ kind: "card", id: 42 });

    const cancelTrigger = findButton(/取消公开/);
    await act(async () => {
      cancelTrigger!.click();
    });
    await flush();

    const confirmBtn = findButton(/确认取消/);
    await act(async () => {
      confirmBtn!.click();
    });
    await flush();

    expect(cancelMock).toHaveBeenCalledWith({
      shareId: "abc123",
      observedRevision: 1,
      sourceId: "src-1",
    });
  });

  it("同名整库替换后旧响应不能恢复旧来源的配对操作", async () => {
    let finishOld!: (state: PublicShareStateResponse) => void;
    getStateMock
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            finishOld = resolve;
          })
      )
      .mockResolvedValue(baseState({ status: "needs-pairing", sourceId: "new-source" }));
    startPairingMock.mockResolvedValue({
      pairingId: "new-pair",
      code: "123456",
      expiresAt: Date.now() + 600000,
    });
    await act(async () => {
      root!.render(<PublicShareSection open target={{ kind: "card", id: 1 }} />);
    });
    await act(async () => {
      await replaceLocalLibrary("share.db", async () => undefined);
    });
    await flush();
    await act(async () => {
      finishOld(baseState({ status: "needs-pairing", sourceId: "old-source" }));
    });
    await act(async () => {
      findButton(/6 位配对码/).click();
    });
    expect(startPairingMock).toHaveBeenCalledWith("new-source");
  });
});

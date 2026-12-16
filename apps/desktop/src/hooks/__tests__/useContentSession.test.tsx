import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { ContentSessionSnapshot } from "@tau/collaboration";
import useContentSession from "../useContentSession";

const host = vi.hoisted(() => ({
  listeners: new Map<string, (event: unknown, payload: unknown) => void>(),
  open: vi.fn<() => Promise<ContentSessionSnapshot>>(),
}));
vi.mock("@/electron", () => ({
  invoke: async () => ({ success: true }),
  on: (channel: string, listener: (event: unknown, payload: unknown) => void) =>
    host.listeners.set(channel, listener),
}));
vi.mock("@/commands/contracts/collaboration", () => ({
  localContentCommands: { openContent: { call: host.open } },
}));
vi.mock("@/stores/useSettingStore", () => ({ default: () => "library.db" }));

function snapshot(documentId: string): ContentSessionSnapshot {
  return { documentId, mode: "local", frozen: false, title: "" };
}

async function broadcast(channel: string, payload: unknown) {
  const listener = host.listeners.get(channel);
  if (!listener) throw new Error(channel);
  await act(async () => listener(undefined, payload));
}

it("后台关闭其他正文或调整共享会话顺序时，当前正文保持连接，自己的会话退出才重开", async () => {
  // 后台恢复临时会话的退出曾让项目页每轮重新打开正文。
  host.open.mockResolvedValueOnce(snapshot("first")).mockResolvedValue(snapshot("next"));
  const root = createRoot(document.createElement("div"));
  let active: string | undefined;
  function Page() {
    active = useContentSession(27).entry?.documentId;
    return null;
  }
  try {
    await act(async () => root.render(<Page />));
    expect(active).toBe("first");
    await broadcast("collaboration:removed", { documentId: "background" });
    const sessions = [32, 65].map(contentId => ({
      id: String(contentId),
      status: "active",
      source: { databaseName: "library.db", contentId },
    }));
    await broadcast("collaboration:state", { sessions });
    await broadcast("collaboration:state", { sessions: sessions.reverse() });
    await broadcast("database:sync-reconnected", { databaseName: "another.db" });
    expect(active).toBe("first");
    await broadcast("collaboration:removed", { documentId: "first" });
    expect(active).toBe("next");
  } finally {
    await act(async () => root.unmount());
  }
});

it("本库重连时抛弃在途打开请求，旧连接的迟到响应不能覆盖新会话", async () => {
  const old = Promise.withResolvers<ContentSessionSnapshot>();
  host.open.mockImplementationOnce(() => old.promise).mockResolvedValue(snapshot("reconnected"));
  const root = createRoot(document.createElement("div"));
  let active: string | undefined;
  function Page() {
    active = useContentSession(11).entry?.documentId;
    return null;
  }
  try {
    await act(async () => root.render(<Page />));
    await broadcast("database:sync-reconnected", { databaseName: "library.db" });
    expect(active).toBe("reconnected");
    await act(async () => old.resolve(snapshot("obsolete")));
    expect(active).toBe("reconnected");
  } finally {
    await act(async () => root.unmount());
  }
});

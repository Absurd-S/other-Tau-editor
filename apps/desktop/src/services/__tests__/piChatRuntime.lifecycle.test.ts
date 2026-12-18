/**
 * runtime 条目回收：空闲条目按最近使用保留上限；挂着的、在跑的、等待交互的、有队列/插话的
 * 一律不回收；切库清掉全部空闲条目。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { ChatMessage } from "@/types";
import { Role } from "@/constants";
import { parsePerfInput } from "../../../shared/perf-diagnostics";
import { createContentSnapshot } from "../content-editing/snapshot";
import { getSnapshot, putSnapshot } from "../content-editing/snapshot-store";
import { piChatRuntime, type PiChatRuntimeDeps } from "../piChatRuntime";
import { receivePiSessionContext, forgetPiSessionContext } from "../piSessionContexts";
import { usePiInteractionStore } from "../piInteractions";

const mocks = vi.hoisted(() => ({
  listeners: new Map<string, (event: AgentSessionEvent) => void>(),
}));
vi.mock("@/constants", () => ({ Role: { Assistant: "assistant", User: "user" } }));
vi.mock("@/commands/piSession", () => ({
  onPiSessionEvent: (id: string, listener: (event: AgentSessionEvent) => void) => {
    mocks.listeners.set(id, listener);
    return () => mocks.listeners.delete(id);
  },
  onPiSessionInteractions: vi.fn(),
  piSessionInteractions: vi.fn().mockResolvedValue({ ok: true, snapshots: [] }),
  piSessionApproveTool: vi.fn(),
  piSessionAnswerQuestion: vi.fn(),
}));

const chat = (id: string): ChatMessage =>
  ({
    id,
    title: "t",
    titleDirty: true,
    createTime: 1,
    updateTime: 1,
    messages: [],
  }) as unknown as ChatMessage;
const deps = (): PiChatRuntimeDeps => ({ publish: vi.fn(), settle: vi.fn(async () => null) });
const keys: string[] = [];
const open = (id: string) => {
  const key = `main-chat:${id}`;
  keys.push(key);
  piChatRuntime.ensureConversation(key, chat(id), deps());
  return key;
};
/** 条目还在 = 再 ensure 拿到的是同一个容器 */
const alive = (key: string, container: { current: ChatMessage }) =>
  piChatRuntime.ensureConversation(key, chat("x"), deps()) === container;

beforeEach(() => {
  usePiInteractionStore.setState({ sessions: {}, readySessions: {} });
});
afterEach(() => {
  keys.splice(0).forEach(key => piChatRuntime.disposeConversation(key));
});

describe("runtime 条目回收", () => {
  it("原生切到另一条对话后旧聊天解除归约并保留原待发输入", () => {
    const key = open("original-binding");
    piChatRuntime.bindSession(key, "native-switching");
    piChatRuntime.enqueueMessage(key, [{ type: "text", text: "留在原对话" }]);
    piChatRuntime.addPendingSteer(key, {
      text: "first",
      content: [{ type: "text", text: "first" }],
    });
    piChatRuntime.addPendingSteer(key, {
      text: "second",
      content: [{ type: "text", text: "second" }],
    });
    receivePiSessionContext({
      sessionId: "native-switching",
      cwd: "target-cwd",
      conversationKey: "main-chat:new-native-chat",
      previousConversationKey: key,
      context: {
        runtimeId: "native-switching",
        generation: "switch-process",
        workspaceId: "target",
        sessionId: "new-native-chat",
        epoch: "new-open",
        revision: "target-history",
      },
    });
    expect(mocks.listeners.has("native-switching")).toBe(false);
    expect(piChatRuntime.isStreaming(key)).toBe(false);
    expect(piChatRuntime.dequeueMessage(key)).toBeUndefined();
    piChatRuntime.resumeQueue(key);
    expect(piChatRuntime.dequeueMessage(key)?.content).toEqual([{ type: "text", text: "first" }]);
    expect(piChatRuntime.dequeueMessage(key)?.content).toEqual([{ type: "text", text: "second" }]);
    expect(piChatRuntime.dequeueMessage(key)?.content).toEqual([
      { type: "text", text: "留在原对话" },
    ]);
    forgetPiSessionContext("native-switching", "switch-process");
  });
  it("关面板后后台运行与收尾保留正文，收尾完成后释放快照并保留聊天历史", async () => {
    const key = open("background-read");
    const sessionId = "snapshot-session";
    const release = piChatRuntime.retain(key);
    const sample = () =>
      parsePerfInput({ kind: "heap", t: 1, values: piChatRuntime.memoryUsage() })?.values;
    const snapshot = createContentSnapshot([], "database");
    putSnapshot(snapshot, key);
    piChatRuntime.bindSession(key, sessionId);
    const send = mocks.listeners.get(sessionId);
    if (!send) throw new Error("后台运行未绑定会话");
    send({ type: "agent_start" } as AgentSessionEvent);
    release();
    await Promise.resolve();
    expect(getSnapshot(snapshot.id)).toBe(snapshot);
    expect(sample()).toMatchObject({ snapshotCount: 1 });
    send({ type: "agent_settled" } as AgentSessionEvent);
    await Promise.resolve();
    expect(getSnapshot(snapshot.id)).toBe(snapshot);
    await vi.waitFor(() => expect(getSnapshot(snapshot.id)).toBeNull());
    expect(piChatRuntime.findByKey(key)?.chatId).toBe("background-read");
    expect(sample()).toMatchObject({ snapshotCount: 0, snapshotBytes: 0, snapshotStateBytes: 0 });
  });

  it("空闲条目超过上限按最近使用淘汰", () => {
    vi.useFakeTimers();
    const containers = ["a", "b", "c"].map((id, index) => {
      vi.setSystemTime(1000 + index);
      const key = open(id);
      return { key, container: piChatRuntime.ensureConversation(key, chat(id), deps()) };
    });
    vi.useRealTimers();
    const doomed = piChatRuntime.sweepIdle(2);
    expect(doomed).toEqual(["main-chat:a"]);
    expect(alive(containers[1].key, containers[1].container)).toBe(true);
  });

  it("挂着的条目不回收；卸载后才可回收", () => {
    const key = open("mounted");
    const release = piChatRuntime.retain(key);
    expect(piChatRuntime.sweepIdle(0)).not.toContain(key);
    release();
    expect(piChatRuntime.sweepIdle(0)).toContain(key);
  });

  it("切页中途释放旧视图不会清掉即将挂载的会话，手动压缩结束后重新核算空闲载荷", async () => {
    const old = open("previous");
    const release = piChatRuntime.retain(old);
    const key = open("returning");
    const container = piChatRuntime.ensureConversation(key, chat("returning"), deps());
    // 重用同一文本模拟超预算的历史，不分配对应大小的独立正文。
    const chunk = "字".repeat(64 * 1024);
    container.current.messages = Array.from({ length: 600 }, () => ({
      role: Role.User,
      content: chunk,
    }));
    release();
    const unmount = piChatRuntime.retain(key);
    await Promise.resolve();
    expect(piChatRuntime.findByKey(key)?.chatId).toBe("returning");
    piChatRuntime.setPending(key, true);
    unmount();
    await Promise.resolve();
    expect(piChatRuntime.findByKey(key)?.chatId).toBe("returning");
    piChatRuntime.setPending(key, false);
    await Promise.resolve();
    expect(piChatRuntime.findByKey(key)).toBeUndefined();
  });

  it("超出空闲载荷预算时释放大对话，正在显示的对话不占空闲预算", () => {
    const small = open("small");
    const large = open("large");
    const mounted = open("mounted");
    const release = piChatRuntime.retain(mounted);
    for (const key of [small, large, mounted]) {
      const container = piChatRuntime.ensureConversation(key, chat(key), deps());
      container.current.messages = [
        { role: Role.User, content: key === small ? "短" : "很长的历史" },
      ];
    }
    expect(piChatRuntime.sweepIdle(3, 4)).toEqual([large]);
    release();
  });

  it("在跑、等待交互、有队列的条目不回收；切库清掉其余空闲条目", () => {
    const running = open("running");
    piChatRuntime.bindSession(running, "s-running");
    mocks.listeners.get("s-running")?.({ type: "agent_start" } as AgentSessionEvent);

    const waiting = open("waiting");
    piChatRuntime.bindSession(waiting, "s-waiting");
    usePiInteractionStore.setState({
      sessions: {
        "s-waiting": {
          sessionId: "s-waiting",
          revision: 1,
          approvals: [{ requestId: "r" } as never],
          questions: [],
        },
      },
    });

    const pending = createContentSnapshot([], "database");
    putSnapshot(pending, waiting);
    piChatRuntime.sweepIdle();
    expect(getSnapshot(pending.id)).toBe(pending);

    const queued = open("queued");
    piChatRuntime.enqueueMessage(queued, [{ type: "text", text: "待发送" }]);

    const idle = open("idle");

    const released = piChatRuntime.releaseIdle();
    expect(released).toContain(idle);
    expect(released).not.toContain(running);
    expect(released).not.toContain(waiting);
    expect(released).not.toContain(queued);
  });
});

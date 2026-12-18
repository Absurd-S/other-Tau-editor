/**
 * 一轮结束后的收尾（M4）：内容由 pi 自己写进 JSONL，runtime 在 agent_settled 后重读投影回写
 * 容器（按位置沿用原 clientId），再生成标题并写目录行。这里覆盖：投影回写、竞态、标题。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { ChatMessage, ChatSessionMessage } from "@/types";
import type { PerfBatch } from "../../../shared/perf-diagnostics";
import { adoptTranscript, piChatRuntime, type PiChatRuntimeDeps } from "../piChatRuntime";
import { usePiInteractionStore } from "../piInteractions";
import { receivePiSessionContext, forgetPiSessionContext } from "../piSessionContexts";

const mocks = vi.hoisted(() => ({
  listeners: new Map<string, (event: AgentSessionEvent) => void>(),
  transcript: vi.fn(),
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
  piSessionTranscript: mocks.transcript,
}));

const chatId = "chat-21";
const key = `main-chat:${chatId}`;
const sessionId = "settle-session";
const baseChat = (): ChatMessage =>
  ({
    id: chatId,
    title: "新对话",
    titleDirty: false,
    createTime: 1,
    updateTime: 1,
    sessionFile: "f.jsonl",
    messages: [
      { clientId: "local-user", role: "user", content: [{ type: "text", text: "你好" }] },
      { clientId: "local-answer", role: "assistant", content: "你好！" },
    ],
  }) as unknown as ChatMessage;

/** 投影：clientId 是 `pi:<entryId>`（与本地乐观写入的不同），另带 entry id */
const transcript = (): ChatSessionMessage[] =>
  [
    {
      clientId: "pi:e1",
      piEntryIds: ["e1"],
      role: "user",
      content: [{ type: "text", text: "你好" }],
    },
    { clientId: "pi:e2", piEntryIds: ["e2"], role: "assistant", content: "你好！" },
  ] as unknown as ChatSessionMessage[];

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => {
    resolve = r;
  });
  return { promise, resolve };
};
const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};
const settleEvent = () =>
  mocks.listeners.get(sessionId)?.({ type: "agent_settled" } as AgentSessionEvent);

const setup = (deps: Partial<PiChatRuntimeDeps>) => {
  const full: PiChatRuntimeDeps = {
    publish: vi.fn(),
    settle: vi.fn(async () => transcript()),
    ...deps,
  };
  const container = piChatRuntime.ensureConversation(key, baseChat(), full);
  piChatRuntime.bindSession(key, sessionId);
  return { container, deps: full };
};

const receivedContext = (epoch = "open") => ({
  sessionId,
  cwd: "/local",
  sessionFile: "f.jsonl",
  conversationKey: key,
  historyRevision: "received-history",
  context: {
    runtimeId: sessionId,
    generation: "process",
    workspaceId: "data",
    sessionId: chatId,
    epoch,
    revision: "received-history",
  },
});

describe("piChatRuntime settled 投影回写与标题", () => {
  it("接收历史只刷新消息投影，保留容器、clientId、标题和本机待发队列且不生成写入", async () => {
    const { container, deps } = setup({ saveTitle: vi.fn(), generateTitle: vi.fn() });
    const title = container.current.title;
    const queued = [{ type: "text" as const, text: "本机待发输入" }];
    piChatRuntime.enqueueMessage(key, queued);
    mocks.transcript.mockResolvedValue({
      ok: true,
      messages: [
        ...transcript(),
        { clientId: "pi:remote", role: "user", content: [{ type: "text", text: "远端新问题" }] },
      ],
    });
    receivePiSessionContext(receivedContext());
    await flush();
    expect(container.current.messages.map(message => message.clientId)).toEqual([
      "local-user",
      "local-answer",
      "pi:remote",
    ]);
    expect(container.current.title).toBe(title);
    expect(piChatRuntime.ensureConversation(key, baseChat(), deps)).toBe(container);
    expect(piChatRuntime.dequeueMessage(key)).toEqual({ content: queued });
    expect(mocks.listeners.has(sessionId)).toBe(true);
    expect(deps.settle).not.toHaveBeenCalled();
    expect(deps.generateTitle).not.toHaveBeenCalled();
    expect(deps.saveTitle).not.toHaveBeenCalled();
  });

  it.each(["input", "rebind"])("接收读取期间发生%s时迟到结果不能覆盖当前会话", async kind => {
    const waiting = deferred<{ ok: boolean; messages: ChatSessionMessage[] }>();
    const current = deferred<{ ok: boolean; messages: ChatSessionMessage[] }>();
    const { container, deps } = setup({});
    const original = container.current.messages;
    mocks.transcript.mockReturnValueOnce(waiting.promise).mockReturnValueOnce(current.promise);
    receivePiSessionContext(receivedContext());
    if (kind === "input") piChatRuntime.setPending(key, true);
    else receivePiSessionContext({ ...receivedContext("next-open"), historyRevision: undefined });
    waiting.resolve({ ok: true, messages: [] });
    await flush();
    expect(container.current.messages).toBe(original);
    expect(deps.publish).not.toHaveBeenCalled();
    if (kind === "input") expect(piChatRuntime.isPending(key)).toBe(true);
    else {
      current.resolve({
        ok: true,
        messages: [
          ...transcript(),
          { clientId: "rebound", role: "assistant", content: "新宿主历史" } as ChatSessionMessage,
        ],
      });
      await flush();
      expect(container.current.messages.at(-1)?.content).toBe("新宿主历史");
    }
  });

  it("发送准备取消后自动补读已接收历史，仍保留本机待发内容", async () => {
    const { container } = setup({});
    const original = container.current.messages;
    const queued = [{ type: "text" as const, text: "取消后保留输入" }];
    piChatRuntime.enqueueMessage(key, queued);
    piChatRuntime.setPending(key, true);
    mocks.transcript.mockResolvedValue({
      ok: true,
      messages: [...transcript(), { clientId: "remote", role: "assistant", content: "远端完成" }],
    });
    receivePiSessionContext(receivedContext());
    await flush();
    expect(container.current.messages).toBe(original);
    piChatRuntime.setPending(key, false);
    await flush();
    expect(container.current.messages.at(-1)?.content).toBe("远端完成");
    expect(piChatRuntime.dequeueMessage(key)).toEqual({ content: queued });
  });
  it("删除后迟到的投影不再发布", async () => {
    const waiting = deferred<ChatSessionMessage[] | null>();
    const { deps } = setup({ settle: () => waiting.promise });
    settleEvent();
    piChatRuntime.disposeConversation(key);
    waiting.resolve(transcript());
    await flush();
    expect(deps.publish).not.toHaveBeenCalled();
  });
  beforeEach(() => {
    mocks.transcript.mockReset();
    usePiInteractionStore.setState({ sessions: {}, readySessions: {} });
  });
  afterEach(() => {
    piChatRuntime.disposeConversation(key);
    forgetPiSessionContext(sessionId, "process");
  });

  it("收尾读取尚未完成时先发出堆样本，回写后再上报更新后的消息数", async () => {
    const waiting = deferred<ChatSessionMessage[]>();
    const { container } = setup({ settle: () => waiting.promise });
    const send = vi.fn<(channel: string, batch: PerfBatch) => void>();
    const samples = () =>
      send.mock.calls.flatMap(([, batch]) => batch.events).filter(event => event.kind === "heap");
    const memory = { usedJSHeapSize: 1024 ** 2, totalJSHeapSize: 4 * 1024 ** 2 };
    vi.stubGlobal("electron", { send });
    Object.defineProperty(performance, "memory", { configurable: true, value: memory });
    try {
      settleEvent();
      expect(samples().at(-1)).toMatchObject({
        label: "chat.settle-start",
        values: { usedMB: 1, messageCount: container.current.messages.length },
      });
      memory.usedJSHeapSize *= 2;
      const messages = transcript().slice(0, 1);
      waiting.resolve(messages);
      await flush();
      expect(samples().at(-1)).toMatchObject({
        label: "chat.settle-end",
        values: { usedMB: 2, messageCount: messages.length },
      });
    } finally {
      Reflect.deleteProperty(performance, "memory");
      vi.unstubAllGlobals();
    }
  });

  it("用投影回写消息，但按位置沿用原 clientId（避免列表重挂载）", async () => {
    const { container, deps } = setup({});
    settleEvent();
    await flush();

    expect(container.current.messages.map(message => message.clientId)).toEqual([
      "local-user",
      "local-answer",
    ]);
    // 投影带回的 entry id 保留下来：改历史操作按它定位
    expect(container.current.messages.map(message => message.piEntryIds)).toEqual([["e1"], ["e2"]]);
    expect(deps.publish).toHaveBeenCalled();
  });

  it("没有可读投影（首轮失败、文件未落盘）时保留界面上的消息", async () => {
    const { container } = setup({ settle: vi.fn(async () => null) });
    settleEvent();
    await flush();
    expect(container.current.messages).toHaveLength(2);
    expect(container.current.messages[1]).toMatchObject({ content: "你好！" });
  });

  it("读投影期间容器已前进（排队消息开了新一轮）时不回写，保留新消息", async () => {
    const pending = deferred<ChatSessionMessage[]>();
    const { container } = setup({ settle: vi.fn(() => pending.promise) });
    settleEvent();

    const advanced = {
      ...container.current,
      messages: [
        ...container.current.messages,
        { role: "user", content: [{ type: "text", text: "第二条" }] },
        { role: "assistant", content: "" },
      ],
    } as ChatMessage;
    container.current = advanced;
    pending.resolve(transcript());
    await flush();

    expect(container.current).toBe(advanced);
    expect(container.current.messages).toHaveLength(4);
  });

  it("生成的标题补丁到最新快照并写目录行", async () => {
    const saveTitle = vi.fn(async () => undefined);
    const { container, deps } = setup({
      generateTitle: vi.fn(async () => "问候对话"),
      saveTitle,
    });
    settleEvent();
    await flush();

    expect(container.current).toMatchObject({ title: "问候对话", titleDirty: true });
    expect(saveTitle).toHaveBeenCalledWith(chatId, "问候对话");
    const lastPublished = vi.mocked(deps.publish).mock.calls.at(-1)?.[0];
    expect(lastPublished).toMatchObject({ title: "问候对话", titleDirty: true });
  });

  it("标题生成期间新一轮追加的消息不被标题回写冲掉", async () => {
    const title = deferred<string | null>();
    const { container } = setup({ generateTitle: vi.fn(() => title.promise) });
    settleEvent();
    await flush();

    container.current = {
      ...container.current,
      messages: [...container.current.messages, { role: "user", content: "第二条" }],
    } as ChatMessage;
    title.resolve("问候对话");
    await flush();

    expect(container.current.messages).toHaveLength(3);
    expect(container.current).toMatchObject({ title: "问候对话", titleDirty: true });
  });

  it("生成期间用户手动改名（titleDirty 置位）时不覆盖", async () => {
    const title = deferred<string | null>();
    const saveTitle = vi.fn(async () => undefined);
    const { container } = setup({ generateTitle: vi.fn(() => title.promise), saveTitle });
    settleEvent();
    await flush();

    container.current = { ...container.current, title: "我的标题", titleDirty: true };
    title.resolve("问候对话");
    await flush();

    expect(container.current.title).toBe("我的标题");
    expect(saveTitle).not.toHaveBeenCalled();
  });

  it("已有标题（titleDirty=true）不再生成；生成返回 null 不改标题", async () => {
    const generateTitle = vi.fn(async () => null);
    const { container } = setup({ generateTitle });
    settleEvent();
    await flush();
    expect(generateTitle).toHaveBeenCalledTimes(1);
    expect(container.current.title).toBe("新对话");

    container.current = { ...container.current, titleDirty: true };
    settleEvent();
    await flush();
    expect(generateTitle).toHaveBeenCalledTimes(1);
  });
});

describe("投影回写沿用 clientId（M4-d 会话树）", () => {
  it("同一条消息（entry id 相同或本地乐观消息还没有 entry id）沿用原 clientId", () => {
    const next = adoptTranscript(baseChat(), transcript());
    expect(next.messages.map(message => message.clientId)).toEqual(["local-user", "local-answer"]);
  });

  it("切了版本：同一位置换成了另一条消息（entry id 不同），用投影的 clientId，组件状态不串", () => {
    const current = { ...baseChat(), messages: transcript() } as ChatMessage;
    const switched = [
      {
        clientId: "pi:e9",
        piEntryIds: ["e9"],
        role: "user",
        content: [{ type: "text", text: "改过的" }],
      },
      { clientId: "pi:e10", piEntryIds: ["e10"], role: "assistant", content: "另一个回答" },
    ] as unknown as ChatSessionMessage[];
    const next = adoptTranscript(current, switched);
    expect(next.messages.map(message => message.clientId)).toEqual(["pi:e9", "pi:e10"]);
  });
});

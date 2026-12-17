import { replaceLocalLibrary, setActiveDatabase } from "../../database-runtime";
import { beforeEach, expect, it, vi } from "vitest";
import { Role, type ChatSessionMessage } from "@tau/shared/chat-core";
import type { AiRuntimeNotification } from "@tau/ai/runtime";
import type { AiRunStartRequest } from "@tau/ai/contracts";
import {
  buildMessage,
  createChat,
  listRecentChats,
  regenerateLast,
  requestApprovalRevision,
  releaseChatLibrary,
  refreshChatLibrary,
  sendMessage,
  useChatStore,
} from "../chatController";
import { selectActiveChatActivity, type ChatState } from "../chatStore";
import { getQueryClient } from "../../../router/query/PageQueryProvider";

const service = vi.hoisted(() => ({
  lifecycle: {
    waitForResume: async () => undefined,
    prepareMaintenance: async () => () => undefined,
    restoreMcp: vi.fn(async (_name: string) => undefined),
  },
  tools: { list: vi.fn() },
  sessions: {
    create: vi.fn(async () => ({ row: { title: "已有对话" }, messages: [], revision: "r1" })),
    editHistory: vi.fn(async () => ({ revision: "r2" })),
    list: vi.fn(),
    get: vi.fn(async () => ({
      row: { title: "已有对话" },
      messages: [] as ChatSessionMessage[],
      revision: "r1",
    })),
  },
  runs: {
    abort: vi.fn(async (_runId: string) => undefined),
    start: vi.fn(async (_request: AiRunStartRequest) => undefined),
    subscribe: vi.fn(
      (_id: string, _listener: (event: AiRuntimeNotification) => void) => () => undefined
    ),
  },
}));
vi.mock("../../ai", () => ({ getMobileAiService: () => service }));
vi.mock("../hostTools", () => ({
  registerHostCapabilities: () => ({ toolIds: ["host:read"], dispose: vi.fn() }),
}));

beforeEach(async () => {
  await releaseChatLibrary("one.db");
  vi.clearAllMocks();
  service.sessions.get
    .mockReset()
    .mockResolvedValue({ row: { title: "已有对话" }, messages: [], revision: "r1" });
  service.tools.list.mockReturnValue([]);
  useChatStore.setState({ chats: {} });
  getQueryClient().clear();
  await createChat("one.db", "chat-1", { providerId: "provider", modelId: "model" });
});

it("接收历史只更新持久投影，同一消息保留客户端身份及本机模型和交互状态", async () => {
  const message = {
    role: Role.User,
    content: "原问题",
    clientId: "local-ui",
    piEntryIds: ["old-entry"],
  };
  useChatStore
    .getState()
    .patch("chat-1", { messages: [message], error: { code: "local", message: "本机状态" } });
  const before = useChatStore.getState().chats["chat-1"];
  service.sessions.get.mockResolvedValueOnce({
    row: { title: "远端改名" },
    revision: "received",
    messages: [
      { ...message, clientId: "pi:old-entry" },
      { role: Role.Assistant, content: "收到的回答", piEntryIds: ["new-entry"] },
    ],
  });
  await refreshChatLibrary("one.db", () => undefined);
  const after = useChatStore.getState().chats["chat-1"];
  expect(after.messages.map(item => [item.content, item.clientId])).toEqual([
    ["原问题", "local-ui"],
    ["收到的回答", undefined],
  ]);
  expect(after.title).toBe("远端改名");
  expect(after.revision).toBe("received");
  expect(after.model).toBe(before.model);
  expect(after.error).toBe(before.error);
  expect(after.approvals).toBe(before.approvals);
  expect(after.questions).toBe(before.questions);
  expect(service.runs.start).not.toHaveBeenCalled();
  expect(service.sessions.editHistory).not.toHaveBeenCalled();
});

it.each(["older-first", "newer-first"])("开页和接收重叠读取时只采用后发请求（%s）", async order => {
  const finish: Array<(value: Awaited<ReturnType<typeof service.sessions.get>>) => void> = [];
  service.sessions.get.mockImplementation(
    () =>
      new Promise(resolve => {
        finish.push(resolve);
      })
  );
  const first = refreshChatLibrary("one.db", () => undefined);
  await vi.waitFor(() => expect(finish).toHaveLength(1));
  const second = refreshChatLibrary("one.db", () => undefined);
  await vi.waitFor(() => expect(finish).toHaveLength(2));
  const old = {
    row: { title: "早先读取" },
    revision: "older",
    messages: [{ role: Role.User, content: "旧事实" }],
  };
  const fresh = {
    row: { title: "后发读取" },
    revision: "newer",
    messages: [{ role: Role.User, content: "最新事实" }],
  };
  if (order === "older-first") {
    finish[0](old);
    await first;
    expect(useChatStore.getState().chats["chat-1"].revision).toBe("r1");
    finish[1](fresh);
    await second;
  } else {
    finish[1](fresh);
    await second;
    finish[0](old);
    await first;
  }
  expect(useChatStore.getState().chats["chat-1"].revision).toBe("newer");
  expect(useChatStore.getState().chats["chat-1"].messages.map(message => message.content)).toEqual([
    "最新事实",
  ]);
});

it("本机开始准备发送后，迟到的接收读取不覆盖当前消息或运行", async () => {
  let finish!: (value: Awaited<ReturnType<typeof service.sessions.get>>) => void;
  service.sessions.get.mockImplementationOnce(
    () =>
      new Promise(resolve => {
        finish = resolve;
      })
  );
  const reading = refreshChatLibrary("one.db", () => undefined);
  await vi.waitFor(() => expect(service.sessions.get).toHaveBeenCalledOnce());
  await sendMessage("chat-1", "本机待发输入");
  const preparing = useChatStore.getState().chats["chat-1"];
  expect(preparing.runId).not.toBeNull();
  finish({
    row: { title: "旧接收" },
    messages: [{ role: Role.User, content: "迟到历史" }],
    revision: "late",
  });
  await reading;
  expect(useChatStore.getState().chats["chat-1"]).toBe(preparing);
  service.sessions.get.mockClear();
  await refreshChatLibrary("one.db", () => undefined);
  expect(service.sessions.get).not.toHaveBeenCalled();
});

it("本机历史已修改或宿主已释放时，旧读取即使同会话编号也不能写回", async () => {
  let finish!: (value: Awaited<ReturnType<typeof service.sessions.get>>) => void;
  service.sessions.get.mockImplementationOnce(
    () =>
      new Promise(resolve => {
        finish = resolve;
      })
  );
  const reading = refreshChatLibrary("one.db", () => undefined);
  await vi.waitFor(() => expect(service.sessions.get).toHaveBeenCalledOnce());
  useChatStore.getState().patch("chat-1", {
    revision: "local-edit",
    messages: [{ role: Role.User, content: "本机新版本" }],
  });
  const changed = useChatStore.getState().chats["chat-1"];
  finish({ row: { title: "旧接收" }, messages: [], revision: "late" });
  await reading;
  expect(useChatStore.getState().chats["chat-1"]).toBe(changed);
  service.sessions.get.mockImplementationOnce(
    () =>
      new Promise(resolve => {
        finish = resolve;
      })
  );
  const releasedRead = refreshChatLibrary("one.db", () => undefined);
  await vi.waitFor(() => expect(service.sessions.get).toHaveBeenCalledTimes(2));
  await releaseChatLibrary("one.db");
  finish({ row: { title: "已释放宿主" }, messages: [], revision: "released" });
  await releasedRead;
  expect(useChatStore.getState().chats["chat-1"]).toBe(changed);
});

it("停止接收作用域后拒绝迟到结果，其他库的会话不参与读取", async () => {
  useChatStore.getState().patch("chat-1", { databaseName: "other.db" });
  await refreshChatLibrary("one.db", () => undefined);
  expect(service.sessions.get).not.toHaveBeenCalled();
  useChatStore.getState().patch("chat-1", { databaseName: "one.db" });
  let active = true;
  let finish!: (value: Awaited<ReturnType<typeof service.sessions.get>>) => void;
  service.sessions.get.mockImplementationOnce(
    () =>
      new Promise(resolve => {
        finish = resolve;
      })
  );
  const reading = refreshChatLibrary("one.db", () => {
    if (!active) throw new Error("scope expired");
  });
  await vi.waitFor(() => expect(service.sessions.get).toHaveBeenCalledOnce());
  const before = useChatStore.getState().chats["chat-1"];
  active = false;
  finish({ row: { title: "失效接收" }, messages: [], revision: "expired" });
  await expect(reading).rejects.toThrow("scope expired");
  expect(useChatStore.getState().chats["chat-1"]).toBe(before);
});

it("最近对话跨过其他作用域的记录，凑满所需条目后停止分页", async () => {
  service.sessions.list
    .mockResolvedValueOnce({
      items: [{ id: "plugin-1", scope: "plugin:notes" }],
      nextOffset: 30,
      hasMore: true,
    })
    .mockResolvedValueOnce({
      items: [
        { id: "main-1", scope: "main-chat" },
        { id: "plugin-2", scope: "plugin:notes" },
        { id: "content-1", scope: "content-chat" },
      ],
      nextOffset: 60,
      hasMore: true,
    })
    .mockResolvedValueOnce({
      items: [
        { id: "main-2", scope: "main-chat" },
        { id: "main-3", scope: "main-chat" },
      ],
      nextOffset: 90,
      hasMore: true,
    });

  expect((await listRecentChats("one.db")).map(item => item.id)).toEqual([
    "main-1",
    "content-1",
    "main-2",
  ]);
  expect(service.sessions.list.mock.calls.map(([, filter]) => filter.offset)).toEqual([0, 30, 60]);
});

it("目录分页游标未前进时明确失败，避免空页无限循环", async () => {
  service.sessions.list.mockResolvedValue({ items: [], nextOffset: 0, hasMore: true });
  await expect(listRecentChats("one.db")).rejects.toThrow("对话记录分页未前进");
});

it("后台生成落盘后使当前库列表失效，保留其他库缓存", async () => {
  const client = getQueryClient();
  const recentKey = ["aiChat", "recent", "one.db"];
  const historyKey = ["aiChat", "history", "one.db"];
  const otherKey = ["aiChat", "recent", "two.db"];
  client.setQueryData(recentKey, []);
  client.setQueryData(historyKey, []);
  client.setQueryData(otherKey, []);
  service.sessions.get.mockResolvedValue({
    row: { title: "已有对话" },
    messages: [],
    revision: "r2",
  });

  await sendMessage("chat-1", "查找笔记");
  const subscription = service.runs.subscribe.mock.calls.at(-1);
  if (!subscription) throw new Error("运行未登记订阅");
  const [runId, notify] = subscription;
  notify({
    runId,
    seq: 1,
    session: { databaseName: "one.db", sessionId: "chat-1" },
    event: {
      type: "settled",
      result: {
        runId,
        session: { databaseName: "one.db", sessionId: "chat-1" },
        outcome: "completed",
        messages: [],
        committedRevision: "r2",
      },
    },
  });

  expect(client.getQueryState(recentKey)?.isInvalidated).toBe(true);
  expect(client.getQueryState(historyKey)?.isInvalidated).toBe(true);
  expect(client.getQueryState(otherKey)?.isInvalidated).toBe(false);
});

it("每轮读取本库当前工具，插件新增和停用立即反映到聊天请求", async () => {
  service.tools.list.mockReturnValue([{ id: "host:read" }, { id: "plugin:notes:lookup" }]);
  await sendMessage("chat-1", "查找笔记");
  expect(service.tools.list).toHaveBeenCalledWith({ databaseName: "one.db" });
  expect(service.runs.start.mock.calls.at(-1)?.[0]).toEqual(
    expect.objectContaining({
      toolIds: ["host:read", "plugin:notes:lookup"],
    })
  );
  useChatStore.getState().patch("chat-1", { runId: null });
  service.tools.list.mockReturnValue([{ id: "plugin:calendar:lookup" }]);
  await sendMessage("chat-1", "再查日程");
  expect(service.runs.start.mock.calls.at(-1)?.[0]).toEqual(
    expect.objectContaining({
      toolIds: ["host:read", "plugin:calendar:lookup"],
    })
  );
});

it("能力准备重叠的两次发送只有第一条取得运行归属，另一条得到拒绝回执", async () => {
  const results = await Promise.all([
    sendMessage("chat-1", "先点的问题"),
    sendMessage("chat-1", "后点的问题"),
  ]);
  expect(results).toEqual([true, false]);
  expect(service.runs.start).toHaveBeenCalledOnce();
  expect(useChatStore.getState().chats["chat-1"].runId).toBe(
    service.runs.start.mock.calls[0][0].runId
  );
});

it("订阅同步回放已结束运行时仍完成收尾并释放订阅，不把确认过的输入判作失败", async () => {
  const messages: ChatSessionMessage[] = [
    { role: Role.User, content: "已确认输入", piEntryIds: ["native-input"] },
  ];
  const stop = vi.fn();
  service.sessions.get.mockResolvedValue({
    row: { title: "已有对话" },
    revision: "finished",
    messages,
  });
  service.runs.subscribe.mockImplementationOnce((runId, listener) => {
    const session = { databaseName: "one.db", sessionId: "chat-1" };
    listener({
      runId,
      session,
      seq: 1,
      event: {
        type: "settled",
        result: { runId, session, outcome: "completed", committedRevision: "finished", messages },
      },
    });
    return stop;
  });
  expect(await sendMessage("chat-1", "已确认输入")).toBe(true);
  expect(useChatStore.getState().chats["chat-1"]).toEqual(
    expect.objectContaining({ runId: null, revision: "finished", messages, error: null })
  );
  expect(stop).toHaveBeenCalledOnce();
});

it("手动 Skill 绑定消息并进入运行，历史重新生成仍携带原选择", async () => {
  const input = { text: "整理周报", skillIds: ["notes:weekly", "notes:weekly"] };
  await sendMessage("chat-1", input);
  expect(service.runs.start.mock.calls.at(-1)?.[0]).toEqual(
    expect.objectContaining({
      skillIds: ["notes:weekly"],
      message: [{ type: "text", text: "整理周报", skills: ["notes:weekly"] }],
    })
  );
  useChatStore.getState().patch("chat-1", {
    runId: null,
    messages: [{ role: Role.User, content: buildMessage(input), piEntryIds: ["user-entry"] }],
  });
  await regenerateLast("chat-1");
  expect(service.sessions.editHistory).toHaveBeenCalledWith(
    { databaseName: "one.db", sessionId: "chat-1" },
    "r1",
    { kind: "rewind", entryId: "user-entry" },
    expect.any(Symbol)
  );
  expect(service.runs.start.mock.calls.at(-1)?.[0]).toEqual(
    expect.objectContaining({
      expectedRevision: "r2",
      skillIds: ["notes:weekly"],
    })
  );
});

it("纯图片的手动 Skill 保留在展示消息中，不改变图片输入", () => {
  expect(
    buildMessage({ text: "", images: ["data:image/png;base64,AA=="], skillIds: ["notes:vision"] })
  ).toEqual([
    { type: "image", image: "data:image/png;base64,AA==" },
    { type: "text", text: "", skills: ["notes:vision"] },
  ]);
});

it("内置 Skill 的历史标识与桌面一致，运行时恢复来源限定", async () => {
  await sendMessage("chat-1", { text: "查数据库", skillIds: ["internal:database-schema"] });
  expect(service.runs.start.mock.calls.at(-1)?.[0]).toEqual(
    expect.objectContaining({
      message: [{ type: "text", text: "查数据库", skills: ["database-schema"] }],
      skillIds: ["internal:database-schema"],
    })
  );
});

it("活跃对话摘要只看当前库并按待审批 > 提问 > 生成中排序", () => {
  const base = (overrides: Partial<ChatState>): ChatState => ({
    sessionId: "s",
    databaseName: "one.db",
    title: "对话",
    revision: "r1",
    messages: [],
    runId: null,
    status: "idle",
    approvals: [],
    questions: [],
    error: null,
    model: null,
    ...overrides,
  });
  const chats: Record<string, ChatState> = {
    other: base({ sessionId: "other", databaseName: "two.db", runId: "r0", title: "其他库" }),
    idle: base({ sessionId: "idle", title: "空闲" }),
    running: base({ sessionId: "running", runId: "r1", title: "生成中" }),
    question: base({
      sessionId: "question",
      runId: "r2",
      title: "提问中",
      questions: [{} as ChatState["questions"][number]],
    }),
    approval: base({
      sessionId: "approval",
      runId: "r3",
      title: "待审批",
      approvals: [{} as ChatState["approvals"][number]],
    }),
  };
  expect(selectActiveChatActivity(chats, "one.db")).toEqual({
    sessionId: "approval",
    title: "待审批",
    kind: "approval",
    activeCount: 3,
  });
  const withoutApproval = { ...chats };
  delete withoutApproval.approval;
  expect(selectActiveChatActivity(withoutApproval, "one.db")).toEqual({
    sessionId: "question",
    title: "提问中",
    kind: "question",
    activeCount: 2,
  });
  expect(selectActiveChatActivity(chats, "two.db")).toEqual({
    sessionId: "other",
    title: "其他库",
    kind: "running",
    activeCount: 1,
  });
  expect(selectActiveChatActivity(chats, "")).toBeNull();
});

it("较早运行的延迟重读不能覆盖后续已完成运行", async () => {
  let finishOld: ((snapshot: Awaited<ReturnType<typeof service.sessions.get>>) => void) | undefined;
  service.sessions.get
    .mockImplementationOnce(
      () =>
        new Promise(resolve => {
          finishOld = resolve;
        })
    )
    .mockResolvedValue({ row: { title: "new" }, messages: [], revision: "r3" });
  const settle = (revision: string) => {
    const subscription = service.runs.subscribe.mock.calls.at(-1);
    if (!subscription) throw new Error("运行未订阅");
    const [runId, notify] = subscription;
    const session = { databaseName: "one.db", sessionId: "chat-1" };
    notify({
      runId,
      seq: 1,
      session,
      event: {
        type: "settled",
        result: {
          runId,
          session,
          outcome: "completed",
          messages: [],
          committedRevision: revision,
        },
      },
    });
  };
  await sendMessage("chat-1", "first");
  settle("r2");
  await sendMessage("chat-1", "next");
  settle("r3");
  await Promise.resolve();
  if (!finishOld) throw new Error("旧运行重读未发起");
  finishOld({ row: { title: "old" }, messages: [], revision: "r2" });
  await Promise.resolve();
  expect(useChatStore.getState().chats["chat-1"]).toMatchObject({ revision: "r3", title: "new" });
  await sendMessage("chat-1", "继续");
  expect(service.runs.start.mock.calls.at(-1)?.[0]).toEqual(
    expect.objectContaining({ expectedRevision: "r3" })
  );
});

it("切库完成后不再刷新上个库的已打开对话", async () => {
  setActiveDatabase("one.db");
  try {
    await replaceLocalLibrary("one.db", async () => setActiveDatabase("other.db"));
    await refreshChatLibrary("one.db", () => undefined);
    expect(service.sessions.get).not.toHaveBeenCalled();
    await expect(
      createChat("one.db", "stale", { providerId: "provider", modelId: "model" })
    ).rejects.toThrow("DATABASE_REPLACED");
  } finally {
    setActiveDatabase("");
  }
});

it("审批修改已提交时，结束旧运行期间切后台也能发送原修改意见", async () => {
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const approval = {
    requestId: "approval",
    executionId: "operation",
    revision: 1,
    toolName: "create_card",
  } as ChatState["approvals"][number];
  useChatStore.getState().patch("chat-1", { runId: "old", approvals: [approval] });
  service.runs.abort.mockImplementationOnce(async () => {
    visibility.mockReturnValue("hidden");
    useChatStore.getState().patch("chat-1", { runId: null, approvals: [] });
  });
  try {
    await expect(requestApprovalRevision("chat-1", approval, "删去第二段")).resolves.toBe(true);
    expect(service.runs.start.mock.calls.at(-1)?.[0].message).toEqual([
      { type: "text", text: expect.stringContaining("删去第二段") },
    ]);
  } finally {
    visibility.mockRestore();
  }
});

it("切库失败解除阻塞后，仍在原库时恢复声明和历史刷新", async () => {
  setActiveDatabase("one.db");
  try {
    await expect(
      replaceLocalLibrary("one.db", async () => {
        throw new Error("切库失败");
      })
    ).rejects.toThrow("切库失败");
    expect(service.lifecycle.restoreMcp).toHaveBeenCalledWith("one.db");
    await refreshChatLibrary("one.db", () => undefined);
    expect(service.sessions.get).toHaveBeenCalledWith({
      databaseName: "one.db",
      sessionId: "chat-1",
    });
  } finally {
    setActiveDatabase("");
  }
});

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AiToolExecutionContext } from "@tau/ai/contracts";
import { setActiveDatabase } from "../../database-runtime";

const mocks = vi.hoisted(() => ({
  generation: vi.fn(),
  pomodoroListPresets: vi.fn(),
  pomodoroStartSession: vi.fn(),
  pomodoroGetActiveSession: vi.fn(),
  pomodoroGetLiveSnapshot: vi.fn(),
  pomodoroDeletePreset: vi.fn(),
  projectList: vi.fn(),
  projectGet: vi.fn(),
  projectUpdate: vi.fn(),
  projectItemList: vi.fn(),
  todoGetItemById: vi.fn(),
  articleCreate: vi.fn(),
  articleGet: vi.fn(),
  articleUpdate: vi.fn(),
  addContentLink: vi.fn(),
  aiSqlQuery: vi.fn(),
  getContentDetail: vi.fn(),
  diaryListEntries: vi.fn(),
  diaryDeleteTagSetting: vi.fn(),
  navPush: vi.fn(),
  navGetScreenStack: vi.fn(),
  parseIncomingMarkdown: vi.fn(async (md: string) => ({
    content: [{ type: "paragraph", children: [{ type: "formatted", text: md }] }],
    contracts: {},
  })),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.generation }));

vi.mock("../../tauri", () => ({
  pomodoroListPresets: mocks.pomodoroListPresets,
  pomodoroStartSession: mocks.pomodoroStartSession,
  pomodoroGetActiveSession: mocks.pomodoroGetActiveSession,
  pomodoroGetLiveSnapshot: mocks.pomodoroGetLiveSnapshot,
  pomodoroDeletePreset: mocks.pomodoroDeletePreset,
  projectList: mocks.projectList,
  projectGet: mocks.projectGet,
  projectUpdate: mocks.projectUpdate,
  projectItemList: mocks.projectItemList,
  todoGetItemById: mocks.todoGetItemById,
  articleCreate: mocks.articleCreate,
  articleGet: mocks.articleGet,
  articleUpdate: mocks.articleUpdate,
  addContentLink: mocks.addContentLink,
  aiSqlQuery: mocks.aiSqlQuery,
  getContentDetail: mocks.getContentDetail,
  diaryListEntries: mocks.diaryListEntries,
  diaryDeleteTagSetting: mocks.diaryDeleteTagSetting,
}));
vi.mock("../../../features/markdownImport/parseIncomingMarkdown", () => ({
  parseIncomingMarkdown: mocks.parseIncomingMarkdown,
}));
vi.mock("../../../features/reminders/pomodoroLive", () => ({
  syncPomodoroLive: vi.fn(async () => undefined),
}));
vi.mock("../../../router", async () => ({
  ...(await vi.importActual("../../../router/core/paramsSchema").then(schema => ({
    createPageSchema: schema.createPageSchema,
    paramOptional: schema.optional,
    paramString: schema.string,
  }))),
  definePage: (await import("../../../router/definePage")).definePage,
  usePage: vi.fn(),
  getNavigator: () => ({
    push: mocks.navPush,
    getScreenStack: mocks.navGetScreenStack,
  }),
  getQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));
vi.mock("../../../router/query/PageQueryProvider", () => ({
  getQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));

import { POMODORO_TOOLS } from "../pomodoroTools";
import { PROJECT_TOOLS } from "../projectTools";
import { CONTEXT_TOOLS } from "../contextTools";
import { ARTICLE_TOOLS } from "../articleTools";
import { CONTENT_LINK_TOOLS } from "../contentLinkTools";
import { NOTE_TOOLS } from "../noteTools";
import { readAllProjects } from "../noteQueries";
import "../../../features/aiChat/pages/aiChat.page";
import { getPageMeta } from "../../../router/core/pageMeta";
import { sanitizeParams } from "../../../router/core/paramsSchema";

const ctx = (): AiToolExecutionContext => ({
  session: { databaseName: "data.db", sessionId: "s1" },
  runId: "r1",
  executionId: "e1",
  toolCallId: "t1",
  signal: new AbortController().signal,
  operationId: "o1",
});

beforeEach(() => {
  vi.clearAllMocks();
  setActiveDatabase("data.db");
  mocks.generation.mockResolvedValue("generation-a");
  mocks.pomodoroGetActiveSession.mockResolvedValue(null);
});

describe("host tool actions", () => {
  it.each(["chat", "aiChat"])("%s 页面入口满足真实路由契约且不自动导航", async pageKey => {
    const open = CONTEXT_TOOLS.find(tool => tool.name === "open_app_target")!;
    const output = JSON.parse((await open.execute({ targetType: "page", pageKey }, ctx())).content);
    expect(output.success).toBe(true);
    const meta = getPageMeta(output.target.routeKey);
    if (!meta) throw new Error("未注册 AI 对话路由");
    expect(sanitizeParams(meta.paramsSchema, output.target.routeParams)).toEqual(
      output.target.routeParams
    );
    expect(output.target.routeParams.sessionId).toEqual(expect.any(String));
    expect(output.target.routeParams.isNew).toBe("1");
    expect(mocks.navPush).not.toHaveBeenCalled();
    const existing = JSON.parse(
      (
        await open.execute(
          { targetType: "page", pageKey, pageParams: { sessionId: "existing" } },
          ctx()
        )
      ).content
    );
    expect(existing.target.routeParams).toEqual({ sessionId: "existing" });
  });
  it.each(["cancel", "switch"])("等待读取时 %s 后不再删除预设", async action => {
    let release!: (value: unknown[]) => void;
    mocks.pomodoroListPresets.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          release = resolve;
        })
    );
    const controller = new AbortController();
    const control = POMODORO_TOOLS.find(tool => tool.name === "pomodoro_control")!;
    const pending = control.execute(
      { action: "delete_preset", presetId: 1 },
      { ...ctx(), signal: controller.signal }
    );
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    if (action === "cancel") controller.abort();
    else setActiveDatabase("other.db");
    release([{ id: 1, name: "Original" }]);
    const output = JSON.parse((await pending).content);
    expect(output.success).toBe(false);
    expect(mocks.pomodoroDeletePreset).not.toHaveBeenCalled();
  });

  it("已有会话时拒绝启动且保留当前会话", async () => {
    mocks.pomodoroListPresets.mockResolvedValue([
      { id: 1, name: "Focus", mode: "countdown", durationMin: 25 },
    ]);
    mocks.pomodoroGetActiveSession.mockResolvedValue({ id: 99, status: "paused" });
    const control = POMODORO_TOOLS.find(tool => tool.name === "pomodoro_control")!;
    const output = JSON.parse(
      (await control.execute({ action: "start", presetId: 1 }, ctx())).content
    );
    expect(output).toMatchObject({ success: false, errorCode: "INVALID_STATE" });
    expect(mocks.pomodoroStartSession).not.toHaveBeenCalled();
  });

  it("项目挂载查询包含分页末尾的项目", async () => {
    const projects = Array.from({ length: 201 }, (_, index) => ({
      id: index + 1,
      children: index === 200 ? [7] : [],
    }));
    mocks.projectList.mockImplementation(async ({ offset, limit }) => ({
      total: projects.length,
      items: projects.slice(offset, offset + limit),
    }));
    const loaded = await readAllProjects();
    expect(loaded.find(project => project.id === 201)?.children).toEqual([7]);
    expect(new Set(loaded.map(project => project.id)).size).toBe(201);
  });

  it("全局删标签的影响数包含分页末尾的日记", async () => {
    const entries = Array.from({ length: 501 }, (_, index) => ({
      id: index + 1,
      segments: [{ id: index + 1, tags: index === 500 ? ["late"] : [] }],
    }));
    mocks.diaryListEntries.mockImplementation(async ({ offset, limit }) =>
      entries.slice(offset, offset + limit)
    );
    mocks.diaryDeleteTagSetting.mockResolvedValue([]);
    const manage = NOTE_TOOLS.find(tool => tool.name === "manage_diary_segment")!;
    const output = JSON.parse(
      (await manage.execute({ action: "delete_tag", tagName: "late" }, ctx())).content
    );
    expect(output.affectedSegments).toBe(1);
  });

  it("pomodoro_control 按模式推导 expectedMs，拒绝已归档预设与桌面独有 set_sound", async () => {
    const control = POMODORO_TOOLS.find(tool => tool.name === "pomodoro_control")!;
    mocks.pomodoroListPresets.mockResolvedValue([
      {
        id: 1,
        name: "深度工作",
        mode: "countdown",
        durationMin: 25,
        archived: false,
        sortOrder: 0,
      },
      { id: 2, name: "自由计时", mode: "countup", durationMin: 0, archived: false, sortOrder: 1 },
      { id: 3, name: "旧预设", mode: "countdown", durationMin: 10, archived: true, sortOrder: 2 },
    ]);
    mocks.pomodoroStartSession.mockResolvedValue({ id: 99, presetId: 1, status: "running" });

    const started = JSON.parse(
      (await control.execute({ action: "start", presetId: 1 }, ctx())).content
    );
    expect(started.success).toBe(true);
    expect(mocks.pomodoroStartSession).toHaveBeenCalledWith(
      1,
      25 * 60 * 1000,
      null,
      expect.objectContaining({ database: "data.db", generation: "generation-a" })
    );

    await control.execute({ action: "start", presetId: 2 }, ctx());
    expect(mocks.pomodoroStartSession).toHaveBeenLastCalledWith(
      2,
      undefined,
      null,
      expect.objectContaining({ database: "data.db", generation: "generation-a" })
    );

    const archivedErr = JSON.parse(
      (await control.execute({ action: "start", presetId: 3 }, ctx())).content
    );
    expect(archivedErr.success).toBe(false);
    expect(archivedErr.errorCode).toBe("INVALID_STATE");

    const soundErr = JSON.parse(
      (await control.execute({ action: "set_sound", sound: "rain" }, ctx())).content
    );
    expect(soundErr.success).toBe(false);
    expect(soundErr.errorCode).toBe("INVALID_PARAMS");
  });

  it("manage_project 归档项目时自动取消置顶", async () => {
    const manageProject = PROJECT_TOOLS.find(tool => tool.name === "manage_project")!;
    mocks.projectGet.mockResolvedValue({
      id: 4,
      title: "旧项目",
      descText: "",
      pinned: true,
      archived: false,
    });
    mocks.projectUpdate.mockResolvedValue({
      id: 4,
      title: "旧项目",
      descText: "",
      pinned: false,
      archived: true,
    });

    const result = JSON.parse(
      (await manageProject.execute({ action: "set_archived", projectId: 4, archived: true }, ctx()))
        .content
    );
    expect(result.success).toBe(true);
    expect(mocks.projectUpdate).toHaveBeenCalledWith(
      { id: 4, archived: true, pinned: false },
      expect.objectContaining({ database: "data.db", generation: "generation-a" })
    );
  });

  it("open_app_target 拒绝桌面独有目标、正确映射别名且不主动推页", async () => {
    const openTarget = CONTEXT_TOOLS.find(tool => tool.name === "open_app_target")!;

    const whiteboard = JSON.parse(
      (await openTarget.execute({ targetType: "whiteboard", id: 1 }, ctx())).content
    );
    expect(whiteboard.success).toBe(false);
    expect(whiteboard.errorCode).toBe("UNSUPPORTED_ON_MOBILE");

    const settings = JSON.parse(
      (await openTarget.execute({ targetType: "settings", settingsSection: "llm" }, ctx())).content
    );
    expect(settings).toMatchObject({
      success: true,
      readyToOpen: true,
      target: { routeKey: "settingsModule", routeParams: { module: "ai-models" } },
    });

    mocks.todoGetItemById.mockResolvedValue({ id: 12, groupId: 3, title: "复盘方案" });
    const todo = JSON.parse(
      (
        await openTarget.execute(
          { targetType: "page", pageKey: "todos", pageParams: { selectedId: 12 } },
          ctx()
        )
      ).content
    );
    expect(todo).toMatchObject({
      success: true,
      target: {
        routeKey: "todoDetail",
        routeParams: { todoId: 12, groupId: 3 },
        title: "复盘方案",
      },
    });
    expect(mocks.navPush).not.toHaveBeenCalled();
  });

  it("get_current_context 把详情页路由键翻译为可读中文名称", async () => {
    const getContext = CONTEXT_TOOLS.find(tool => tool.name === "get_current_context")!;
    mocks.navGetScreenStack.mockReturnValue({
      entries: [
        { key: "home", params: {} },
        { key: "articleEditor", params: { articleId: 9 } },
        { key: "aiContentChat", params: {} },
      ],
    });
    mocks.pomodoroGetLiveSnapshot.mockResolvedValue(null);

    const result = JSON.parse((await getContext.execute({}, ctx())).content);
    expect(result.page.label).toBe("就近对话");
    expect(result.previousPage.label).toBe("文章编辑");
  });

  it("create_article 省略标题时从 Markdown 首行推导，update_article_title 在 metadata 记录旧标题", async () => {
    const createArticle = ARTICLE_TOOLS.find(tool => tool.name === "create_article")!;
    const renameArticle = ARTICLE_TOOLS.find(tool => tool.name === "update_article_title")!;

    mocks.articleCreate.mockResolvedValue({
      id: 8,
      contentId: 88,
      title: "离线同步方案",
      tags: ["架构"],
      content: [],
      count: 12,
    });
    const created = JSON.parse(
      (await createArticle.execute({ markdown: "# 离线同步方案\n正文", tags: ["架构"] }, ctx()))
        .content
    );
    expect(created.success).toBe(true);
    expect(mocks.articleCreate).toHaveBeenCalledWith(
      expect.objectContaining({ title: "离线同步方案", tags: ["架构"] }),
      expect.objectContaining({ database: "data.db", generation: "generation-a" })
    );

    mocks.articleGet.mockResolvedValue({ id: 8, contentId: 88, title: "旧标题" });
    mocks.articleUpdate.mockResolvedValue({ id: 8, contentId: 88, title: "新标题" });
    const renamed = await renameArticle.execute({ articleId: 8, title: "新标题" }, ctx());
    expect(renamed.metadata).toEqual({ before: { title: "旧标题" } });
  });

  it("add_content_link 返回双端实体供结果卡直达", async () => {
    const addLink = CONTENT_LINK_TOOLS.find(tool => tool.name === "add_content_link")!;
    mocks.addContentLink.mockResolvedValue(true);
    mocks.aiSqlQuery
      .mockResolvedValueOnce({ rows: [{ type: "card", id: 1, title: "" }] })
      .mockResolvedValueOnce({ rows: [{ type: "article", id: 2, title: "同步策略" }] });
    mocks.getContentDetail.mockResolvedValue({
      content: [{ type: "paragraph", children: [{ type: "formatted", text: "离线优先取舍" }] }],
    });

    const res = await addLink.execute({ fromContentId: 10, toContentId: 20 }, ctx());
    const body = JSON.parse(res.content);
    expect(body).toMatchObject({
      success: true,
      changed: true,
      fromEntity: { type: "card", id: 1, title: "离线优先取舍" },
      toEntity: { type: "article", id: 2, title: "同步策略" },
    });
  });

  it("manage_diary_segment(delete_tag) 统计受影响日记片段数", async () => {
    const manageDiary = NOTE_TOOLS.find(tool => tool.name === "manage_diary_segment")!;
    mocks.diaryListEntries.mockResolvedValue([
      {
        id: 1,
        date: "2026-12-10",
        segments: [
          { id: 10, contentId: 100, tags: ["旧项目", "复盘"], content: [], createTime: 1 },
          { id: 11, contentId: 101, tags: ["其他"], content: [], createTime: 2 },
        ],
      },
      {
        id: 2,
        date: "2026-12-11",
        segments: [{ id: 12, contentId: 102, tags: ["旧项目"], content: [], createTime: 3 }],
      },
    ]);
    mocks.diaryDeleteTagSetting.mockResolvedValue([]);

    const res = JSON.parse(
      (await manageDiary.execute({ action: "delete_tag", tagName: "旧项目" }, ctx())).content
    );
    expect(res).toMatchObject({
      success: true,
      tagName: "旧项目",
      affectedSegments: 2,
      deleted: true,
    });
    expect(mocks.diaryDeleteTagSetting).toHaveBeenCalledWith(
      "旧项目",
      expect.objectContaining({ database: "data.db", generation: "generation-a" })
    );
  });
});

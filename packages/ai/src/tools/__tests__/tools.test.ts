import { describe, expect, it, vi } from "vitest";
import type { AiToolExecutionContext, AiToolSpec } from "../../contracts";
import { MAX_TOOL_TEXT, toolTextPage } from "../../tool-output";
import { AiToolRegistry, requiresToolApproval, type AiToolApprovalChoice } from "../index";

const spec = (risk: AiToolSpec["risk"] = "read"): AiToolSpec => ({
  id: "cards:read",
  name: "read_card",
  description: "读取卡片",
  inputSchema: {
    type: "object",
    properties: { id: { type: "integer", minimum: 1 } },
    required: ["id"],
    additionalProperties: false,
  },
  risk,
  sourceId: "cards",
  executionIdentity: "cards:1",
});
const context = (signal = new AbortController().signal): AiToolExecutionContext => ({
  session: { databaseName: "test.db", sessionId: "session-1" },
  runId: "run-1",
  executionId: crypto.randomUUID(),
  toolCallId: "call-1",
  operationId: "operation-1",
  signal,
});

describe("工具权限与注册快照", () => {
  it("转义后的分页仍能逐字拼回原文，续读边界不拆开表情", () => {
    const text = "a🙂" + '\n"\\🙂'.repeat(8_000);
    let range: [number, number] | null = [0, 2];
    let output = "";
    while (range) {
      const page = toolTextPage(text, range, (content, info) => ({ content, ...info }));
      expect(page.content).not.toMatch(/[\uD800-\uDBFF]$/);
      expect(page.start).toBe(output.length);
      expect(page.end).toBeGreaterThan(page.start);
      expect(JSON.stringify(page).length).toBeLessThanOrEqual(MAX_TOOL_TEXT);
      output += page.content;
      range = page.nextRange;
      if (range && output.length === 1) range[1] = text.length;
    }
    expect(output).toBe(text);
  });

  it("多段模型文本共用限额，保留图片和展示摘要", async () => {
    const registry = new AiToolRegistry();
    const definition = spec();
    const image = { type: "image" as const, data: "YQ==", mimeType: "image/png" };
    const part = "内容".repeat(10_000);
    registry.register(definition, async () => ({
      content: "摘要",
      modelContent: [{ type: "text", text: part }, image, { type: "text", text: part }],
    }));
    const result = await registry
      .capture([definition.id])
      .execute(definition.id, { id: 1 }, context(), { interactionMode: "none" });
    expect(result.content).toBe("摘要");
    if (!Array.isArray(result.modelContent)) throw new Error("图片丢失");
    expect(result.modelContent).toContainEqual(image);
    const text = result.modelContent
      .flatMap(item => (item.type === "text" ? [item.text] : []))
      .join("");
    expect(text.length).toBeLessThanOrEqual(MAX_TOOL_TEXT);
    expect(JSON.parse(text).truncated).toBe(true);
  });

  it("风险缺省为执行，权限模式与桌面一致", () => {
    expect(requiresToolApproval(undefined, "manual")).toBe(true);
    expect(requiresToolApproval("read", "manual")).toBe(false);
    expect(requiresToolApproval("write", "acceptEdits")).toBe(false);
    expect(requiresToolApproval("execute", "acceptEdits")).toBe(true);
    expect(requiresToolApproval("execute", "bypass")).toBe(false);
  });

  it("快照捕获定义与执行器，原对象修改不改变已注册工具", async () => {
    const registry = new AiToolRegistry();
    const definition = spec();
    const execute = vi.fn(async () => ({ content: "卡片正文" }));
    registry.register(definition, execute);
    definition.inputSchema.required = ["changed"];
    const snapshot = registry.capture([definition.id]);
    expect(
      await snapshot.execute(definition.id, { id: 1 }, context(), { interactionMode: "none" })
    ).toEqual({ content: "卡片正文" });
    expect(execute).toHaveBeenCalledOnce();
    await expect(
      snapshot.execute(definition.id, { id: "invalid" }, context(), { interactionMode: "none" })
    ).rejects.toMatchObject({ code: "AI_TOOL_ARGUMENT_INVALID" });
    expect(execute).toHaveBeenCalledOnce();
  });

  it("没有交互承载时拒绝写工具，不等待也不执行", async () => {
    const registry = new AiToolRegistry();
    const execute = vi.fn(async () => ({ content: "不应执行" }));
    registry.register(spec("write"), execute);
    await expect(
      registry
        .capture(["cards:read"])
        .execute("cards:read", { id: 1 }, context(), { interactionMode: "none" })
    ).rejects.toMatchObject({ code: "AI_INTERACTION_UNAVAILABLE" });
    expect(execute).not.toHaveBeenCalled();
  });

  it("会话授权绑定原注册，其他会话和重注册仍需确认", async () => {
    const registry = new AiToolRegistry();
    const execute = vi.fn(async () => ({ content: "完成" }));
    const dispose = registry.register(spec("write"), execute);
    const approve = vi.fn(async (): Promise<AiToolApprovalChoice> => "allow-session");
    const options = { interactionMode: "host" as const, approve };
    await registry.capture(["cards:read"]).execute("cards:read", { id: 1 }, context(), options);
    await registry.capture(["cards:read"]).execute("cards:read", { id: 1 }, context(), options);
    expect(approve).toHaveBeenCalledTimes(1);
    const other = context();
    other.session.sessionId = "another";
    await registry.capture(["cards:read"]).execute("cards:read", { id: 1 }, other, options);
    expect(approve).toHaveBeenCalledTimes(2);
    dispose();
    registry.register(spec("write"), execute);
    await registry.capture(["cards:read"]).execute("cards:read", { id: 1 }, context(), options);
    expect(approve).toHaveBeenCalledTimes(3);
  });

  it("等待审批时来源停用立即终止，迟到的同意不能执行", async () => {
    const registry = new AiToolRegistry();
    const execute = vi.fn(async () => ({ content: "不应执行" }));
    const dispose = registry.register(spec("write"), execute);
    let approve!: (choice: AiToolApprovalChoice) => void;
    const run = registry.capture(["cards:read"]).execute("cards:read", { id: 1 }, context(), {
      interactionMode: "host",
      approve: () =>
        new Promise(resolve => {
          approve = resolve;
        }),
    });
    const failure = expect(run).rejects.toMatchObject({ code: "AI_TOOL_UNAVAILABLE" });
    dispose();
    await failure;
    approve("allow");
    expect(execute).not.toHaveBeenCalled();
  });

  it("已开始的写入中断时报告结果未知，不声称没有写入", async () => {
    const registry = new AiToolRegistry();
    const controller = new AbortController();
    let finish!: (value: { content: string }) => void;
    let toolSignal: AbortSignal | undefined;
    registry.register(spec("write"), async (_args, ctx) => {
      toolSignal = ctx.signal;
      return new Promise(resolve => {
        finish = resolve;
      });
    });
    const run = registry
      .capture(["cards:read"])
      .execute("cards:read", { id: 1 }, context(controller.signal), {
        interactionMode: "none",
        permissionMode: "acceptEdits",
      });
    const failure = expect(run).rejects.toMatchObject({ code: "AI_TOOL_OUTCOME_UNKNOWN" });
    controller.abort();
    await failure;
    expect(toolSignal?.aborted).toBe(true);
    finish({ content: "迟到结果" });
  });

  it("停用后旧快照失效，同名新来源不能被旧快照认领", async () => {
    const registry = new AiToolRegistry();
    const dispose = registry.register(spec(), async () => ({ content: "旧来源" }));
    const snapshot = registry.capture(["cards:read"]);
    dispose();
    const replacement = vi.fn(async () => ({ content: "新来源" }));
    registry.register({ ...spec(), executionIdentity: "cards:2" }, replacement);
    expect(snapshot.isCurrent()).toBe(false);
    await expect(
      snapshot.execute("cards:read", { id: 1 }, context(), { interactionMode: "none" })
    ).rejects.toMatchObject({ code: "AI_TOOL_UNAVAILABLE" });
    expect(replacement).not.toHaveBeenCalled();
  });

  it.each(["manual", "acceptEdits", "bypass"] as const)(
    "%s 模式下预演失败直接返回错误，不进入确认或执行",
    async permissionMode => {
      const registry = new AiToolRegistry();
      const approve = vi.fn(async (): Promise<AiToolApprovalChoice> => "allow");
      const execute = vi.fn(async () => ({ content: "已写入" }));
      const blockedResult = { content: JSON.stringify({ errorCode: "CONFLICT" }) };
      registry.register({ ...spec("write"), approvalPolicy: () => ({ blockedResult }) }, execute);
      const result = await registry
        .capture(["cards:read"])
        .execute("cards:read", { id: 1 }, context(), {
          interactionMode: "host",
          permissionMode,
          approve,
        });
      expect(JSON.parse(result.content)).toMatchObject({ errorCode: "CONFLICT" });
      expect(approve).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
    }
  );

  it("禁止会话授权后忽略原有授权，强制确认也约束自动编辑模式", async () => {
    const registry = new AiToolRegistry();
    let policy = { allowSession: true, forceAsk: false };
    registry.register({ ...spec("write"), approvalPolicy: () => policy }, async () => ({
      content: "已执行",
    }));
    const snapshot = registry.capture(["cards:read"]);
    await snapshot.execute("cards:read", { id: 1 }, context(), {
      interactionMode: "host",
      approve: async () => "allow-session",
    });
    policy = { allowSession: false, forceAsk: false };
    await expect(
      snapshot.execute("cards:read", { id: 1 }, context(), { interactionMode: "none" })
    ).rejects.toMatchObject({ code: "AI_INTERACTION_UNAVAILABLE" });
    policy = { allowSession: true, forceAsk: true };
    await expect(
      snapshot.execute("cards:read", { id: 1 }, context(), {
        interactionMode: "none",
        permissionMode: "acceptEdits",
      })
    ).rejects.toMatchObject({ code: "AI_INTERACTION_UNAVAILABLE" });
  });

  it("approvalPolicy 支持按作用域收敛会话授权、强制重审与免审预演", async () => {
    const registry = new AiToolRegistry();
    const execute = vi.fn(async () => ({ content: "完成" }));
    const approve = vi.fn(async (): Promise<AiToolApprovalChoice> => "allow-session");
    let forceAsk = false;
    registry.register(
      {
        ...spec("execute"),
        id: "net:fetch",
        name: "http_fetch",
        inputSchema: {
          type: "object",
          properties: {
            host: { type: "string" },
            method: { type: "string" },
            dryRun: { type: "boolean" },
          },
          required: ["host", "method"],
          additionalProperties: false,
        },
        approvalPolicy: raw => {
          const input = raw as { host: string; method: string; dryRun?: boolean };
          if (input.dryRun) return { skipApproval: true };
          if (input.method !== "GET") return { allowSession: false, forceAsk: true };
          return { scopeKey: `GET:${input.host}`, allowSession: true, forceAsk };
        },
      },
      execute
    );
    const snapshot = registry.capture(["net:fetch"]);
    const options = { interactionMode: "host" as const, approve };
    // dryRun 跳过确认
    await snapshot.execute(
      "net:fetch",
      { host: "a.com", method: "GET", dryRun: true },
      context(),
      options
    );
    expect(approve).toHaveBeenCalledTimes(0);
    // GET a.com 首次确认并授予同域名会话免确认
    await snapshot.execute("net:fetch", { host: "a.com", method: "GET" }, context(), options);
    await snapshot.execute("net:fetch", { host: "a.com", method: "GET" }, context(), options);
    expect(approve).toHaveBeenCalledTimes(1);
    // 不同域名仍需确认
    await snapshot.execute("net:fetch", { host: "b.com", method: "GET" }, context(), options);
    expect(approve).toHaveBeenCalledTimes(2);
    // POST 即使选 allow-session 也不写入免确认，每次都确认
    await snapshot.execute("net:fetch", { host: "a.com", method: "POST" }, context(), options);
    await snapshot.execute("net:fetch", { host: "a.com", method: "POST" }, context(), options);
    expect(approve).toHaveBeenCalledTimes(4);
    // 已授权作用域在 forceAsk=true 时仍强制确认
    forceAsk = true;
    await snapshot.execute("net:fetch", { host: "a.com", method: "GET" }, context(), options);
    expect(approve).toHaveBeenCalledTimes(5);
  });
});

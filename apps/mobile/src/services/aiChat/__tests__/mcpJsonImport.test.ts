import { describe, expect, it } from "vitest";
import {
  createMcpServerId,
  maskHeaderValue,
  MAX_CUSTOM_MCP_HEADERS,
  parseMcpImportJson,
} from "../mcpJsonImport";

describe("parseMcpImportJson", () => {
  it("兼容 mcpServers 外层，识别 HTTP、跳过 stdio 与 SSE，并标记同名覆盖", () => {
    const raw = JSON.stringify({
      mcpServers: {
        Notion: {
          type: "http",
          url: "https://mcp.notion.com/mcp",
          headers: { Authorization: "Bearer secret_123456789" },
        },
        Context7: {
          url: "https://mcp.context7.com/mcp",
        },
        LocalFiles: {
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-filesystem"],
        },
        LegacySse: {
          type: "sse",
          url: "https://legacy.example.com/sse",
        },
      },
    });

    const result = parseMcpImportJson(raw, [{ id: "notion-old", name: "Notion" }]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.entries).toHaveLength(4);
    expect(result.entries[0]).toMatchObject({
      name: "Notion",
      url: "https://mcp.notion.com/mcp",
      overwriteId: "notion-old",
      headers: { Authorization: "Bearer secret_123456789" },
    });
    expect(result.entries[0].issue).toBeUndefined();

    expect(result.entries[1]).toMatchObject({
      name: "Context7",
      url: "https://mcp.context7.com/mcp",
    });
    expect(result.entries[1].overwriteId).toBeUndefined();
    expect(result.entries[1].issue).toBeUndefined();

    expect(result.entries[2].issue).toEqual({ code: "stdioUnsupported" });
    expect(result.entries[3].issue).toEqual({ code: "sseUnsupported" });
  });

  it("兼容 VS Code servers 外层、裸映射表与单个服务器对象", () => {
    const vscode = parseMcpImportJson(
      JSON.stringify({ servers: { Linear: { url: "https://mcp.linear.app/mcp" } } })
    );
    expect(vscode.ok && vscode.entries[0].name).toBe("Linear");

    const bare = parseMcpImportJson(
      JSON.stringify({ Stripe: { type: "streamable-http", url: "https://mcp.stripe.com/" } })
    );
    expect(bare.ok && bare.entries[0].name).toBe("Stripe");

    const single = parseMcpImportJson(
      JSON.stringify({ url: "https://mcp.example.com/v1", headers: { "X-API-Key": "k_12345678" } })
    );
    expect(single.ok && single.entries[0].name).toBe("mcp.example.com");
    expect(single.ok && single.entries[0].issue).toBeUndefined();
  });

  it("拒绝带凭据或片段的 URL、非 http(s) 协议及超限/非法请求头", () => {
    const tooManyHeaders = Object.fromEntries(
      Array.from({ length: MAX_CUSTOM_MCP_HEADERS + 1 }, (_, i) => [`X-H-${i}`, "1"])
    );
    const result = parseMcpImportJson(
      JSON.stringify({
        mcpServers: {
          Creds: { url: "https://user:pass@example.com/mcp" },
          Frag: { url: "https://example.com/mcp#frag" },
          Ftp: { url: "ftp://example.com/mcp" },
          BadHeader: { url: "https://example.com/mcp", headers: { "Bad Header": "v" } },
          CrLfHeader: { url: "https://example.com/mcp", headers: { "X-Test": "a\nb" } },
          ManyHeaders: { url: "https://example.com/mcp", headers: tooManyHeaders },
        },
      })
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const byName = Object.fromEntries(result.entries.map(e => [e.name, e.issue]));
    expect(byName.Creds).toEqual({ code: "urlCredentials" });
    expect(byName.Frag).toEqual({ code: "urlCredentials" });
    expect(byName.Ftp).toEqual({ code: "urlProtocol" });
    expect(byName.BadHeader).toEqual({ code: "headerInvalid", name: "Bad Header" });
    expect(byName.CrLfHeader).toEqual({ code: "headerInvalid", name: "X-Test" });
    expect(byName.ManyHeaders).toEqual({ code: "headersTooMany" });
  });

  it("非法 JSON、非对象顶层或空配置返回顶层错误", () => {
    expect(parseMcpImportJson("{bad")).toEqual({ ok: false, issue: { code: "invalidJson" } });
    expect(parseMcpImportJson("[]")).toEqual({ ok: false, issue: { code: "invalidRoot" } });
    expect(parseMcpImportJson("{}")).toEqual({ ok: false, issue: { code: "emptyConfig" } });
  });

  for (const value of [null, 42, true, ["token"], { token: "secret" }, { toString: null }]) {
    it(`非字符串请求头返回条目错误而不转换或抛出异常：${JSON.stringify(value)}`, () => {
      const result = parseMcpImportJson(
        JSON.stringify({
          name: "Invalid header",
          url: "https://example.com/mcp",
          headers: { Authorization: value },
        })
      );
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error("应保留逐项导入结果");
      expect(result.entries[0].issue).toEqual({ code: "headerInvalid", name: "Authorization" });
      expect(result.entries[0].headers).toEqual({});
    });
  }

  it("同批次粘贴出现去除空白后重复的名称时跳过后者", () => {
    const raw = JSON.stringify({
      mcpServers: {
        Notion: { url: "https://mcp.notion.com/v1" },
        " Notion ": { url: "https://mcp.notion.com/v2" },
      },
    });
    const result = parseMcpImportJson(raw);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.entries[0].issue).toBeUndefined();
    expect(result.entries[1].issue).toEqual({ code: "duplicateName" });
  });
});

describe("maskHeaderValue & createMcpServerId", () => {
  it("遮蔽敏感请求头并保留非敏感请求头", () => {
    expect(maskHeaderValue("Accept", "application/json")).toBe("application/json");
  });

  it.each(["abcdef", "abcdefg", "abcdefgh", "ctx_abcdef12345", "ntn_1234567890abc"])(
    "敏感凭据不因长度或前缀而暴露字符：%s",
    token => {
      for (const [name, value] of [
        ["Authorization", `Bearer ${token}`],
        ["X-API-Key", token],
      ]) {
        const preview = maskHeaderValue(name, value).replace(/^Bearer\s+/i, "");
        expect(preview).not.toMatch(/[a-z0-9]/i);
      }
    }
  );

  it("生成满足原生 [a-z0-9-] 与长度约束的唯一 ID", () => {
    const taken = new Set<string>();
    const a = createMcpServerId("Notion 团队知识库", taken);
    const b = createMcpServerId("Notion 团队知识库", taken);
    expect(a).toMatch(/^[a-z0-9-]+$/);
    expect(a.length).toBeLessThanOrEqual(64);
    expect(a).not.toBe(b);
  });
});

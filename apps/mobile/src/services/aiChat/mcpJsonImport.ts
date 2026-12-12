// 移动端远程 MCP JSON 批量导入纯函数层：
// 兼容 Claude Desktop / Cursor（mcpServers）、VS Code（servers）、裸映射表与单个服务器对象。
// 移动端只导入 Streamable HTTP（http/https），自动识别并跳过本地 stdio / SSE 与非法项。

export const MAX_CUSTOM_MCP_SERVERS = 32;
export const MAX_CUSTOM_MCP_HEADERS = 16;

export type McpImportIssue =
  | { code: "invalidJson" }
  | { code: "invalidRoot" }
  | { code: "emptyConfig" }
  | { code: "notObject" }
  | { code: "stdioUnsupported" }
  | { code: "sseUnsupported" }
  | { code: "unsupportedTransport"; transport: string }
  | { code: "missingTransport" }
  | { code: "nameRequired" }
  | { code: "nameLong" }
  | { code: "urlInvalid" }
  | { code: "urlProtocol" }
  | { code: "urlCredentials" }
  | { code: "headersTooMany" }
  | { code: "headerInvalid"; name: string }
  | { code: "duplicateName" };

export interface McpImportEntry {
  key: string;
  name: string;
  url: string;
  headers: Record<string, string>;
  /** 命中已有同名服务器时的原 ID；存在表示覆盖更新 */
  overwriteId?: string;
  /** 无法导入的原因（有值则跳过） */
  issue?: McpImportIssue;
}

export type McpImportParseResult =
  | { ok: true; entries: McpImportEntry[] }
  | { ok: false; issue: McpImportIssue };

const HTTP_TYPES = new Set(["http", "streamable-http", "streamable_http", "streamableHttp"]);
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const SENSITIVE_KEY_RE = /key|token|secret|password|passwd|auth|cookie|credential/i;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function validateUrl(raw: string): { url?: string; issue?: McpImportIssue } {
  const trimmed = raw.trim();
  if (!trimmed) return { issue: { code: "missingTransport" } };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { issue: { code: "urlInvalid" } };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { issue: { code: "urlProtocol" } };
  }
  if (parsed.username || parsed.password || parsed.hash) {
    return { issue: { code: "urlCredentials" } };
  }
  return { url: parsed.toString() };
}

function parseHeaders(raw: unknown): {
  headers: Record<string, string>;
  issue?: McpImportIssue;
} {
  if (raw === undefined || raw === null) return { headers: {} };
  if (!isRecord(raw)) return { headers: {}, issue: { code: "headerInvalid", name: "headers" } };
  const entries = Object.entries(raw);
  if (entries.length > MAX_CUSTOM_MCP_HEADERS) {
    return { headers: {}, issue: { code: "headersTooMany" } };
  }
  const headers: Record<string, string> = {};
  for (const [rawKey, rawValue] of entries) {
    const name = rawKey.trim();
    if (typeof rawValue !== "string") {
      return { headers: {}, issue: { code: "headerInvalid", name } };
    }
    const value = rawValue;
    if (!name || name.length > 128 || !HEADER_NAME_RE.test(name)) {
      return { headers: {}, issue: { code: "headerInvalid", name: name || rawKey } };
    }
    if (value.length > 8192 || /[\r\n]/.test(value)) {
      return { headers: {}, issue: { code: "headerInvalid", name } };
    }
    headers[name] = value;
  }
  return { headers };
}

function fallbackNameFromUrl(rawUrl: string): string {
  try {
    const host = new URL(rawUrl.trim()).hostname.replace(/^www\./, "");
    return host.slice(0, 64);
  } catch {
    return "";
  }
}

function parseSingleEntry(
  rawName: string,
  config: unknown,
  existingByName: Map<string, string>,
  index: number
): McpImportEntry {
  const key = `${index}:${rawName}`;
  if (!isRecord(config)) {
    return { key, name: rawName.trim(), url: "", headers: {}, issue: { code: "notObject" } };
  }

  const explicitName =
    rawName.trim() || (typeof config.name === "string" ? config.name.trim() : "");
  const rawType = typeof config.type === "string" ? config.type.trim() : undefined;
  const rawUrl = typeof config.url === "string" ? config.url : "";
  const resolvedName = explicitName || (rawUrl ? fallbackNameFromUrl(rawUrl) : "");

  if (rawType === "sse") {
    return {
      key,
      name: resolvedName,
      url: rawUrl,
      headers: {},
      issue: { code: "sseUnsupported" },
    };
  }
  if (rawType === "stdio" || (typeof config.command === "string" && !rawUrl.trim())) {
    return {
      key,
      name: resolvedName,
      url: "",
      headers: {},
      issue: { code: "stdioUnsupported" },
    };
  }
  if (rawType && !HTTP_TYPES.has(rawType)) {
    return {
      key,
      name: resolvedName,
      url: rawUrl,
      headers: {},
      issue: { code: "unsupportedTransport", transport: rawType },
    };
  }

  if (!resolvedName) {
    return { key, name: "", url: rawUrl, headers: {}, issue: { code: "nameRequired" } };
  }
  if (resolvedName.length > 64) {
    return { key, name: resolvedName, url: rawUrl, headers: {}, issue: { code: "nameLong" } };
  }

  const urlCheck = validateUrl(rawUrl);
  if (urlCheck.issue || !urlCheck.url) {
    return {
      key,
      name: resolvedName,
      url: rawUrl,
      headers: {},
      issue: urlCheck.issue ?? { code: "missingTransport" },
    };
  }

  const headerCheck = parseHeaders(config.headers);
  if (headerCheck.issue) {
    return {
      key,
      name: resolvedName,
      url: urlCheck.url,
      headers: {},
      issue: headerCheck.issue,
    };
  }

  const overwriteId = existingByName.get(resolvedName);
  return {
    key,
    name: resolvedName,
    url: urlCheck.url,
    headers: headerCheck.headers,
    ...(overwriteId ? { overwriteId } : {}),
  };
}

export function parseMcpImportJson(
  text: string,
  existing: ReadonlyArray<{ id: string; name: string }> = []
): McpImportParseResult {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return { ok: false, issue: { code: "invalidJson" } };
  }
  if (!isRecord(data)) return { ok: false, issue: { code: "invalidRoot" } };

  const map: Record<string, unknown> = isRecord(data.mcpServers)
    ? data.mcpServers
    : isRecord(data.servers)
      ? data.servers
      : typeof data.command === "string" || typeof data.url === "string"
        ? { [typeof data.name === "string" ? data.name : ""]: data }
        : data;

  const rawEntries = Object.entries(map);
  if (rawEntries.length === 0) {
    return { ok: false, issue: { code: "emptyConfig" } };
  }

  const existingByName = new Map(existing.map(server => [server.name.trim(), server.id]));
  const seenValidNames = new Set<string>();
  const entries = rawEntries.map(([name, config], index) => {
    const parsed = parseSingleEntry(name, config, existingByName, index);
    if (!parsed.issue) {
      if (seenValidNames.has(parsed.name)) {
        return { ...parsed, overwriteId: undefined, issue: { code: "duplicateName" as const } };
      }
      seenValidNames.add(parsed.name);
    }
    return parsed;
  });
  return { ok: true, entries };
}

/** 预览中对敏感请求头值做遮蔽，避免整段凭据直接暴露在界面上 */
export function maskHeaderValue(name: string, value: string): string {
  if (!SENSITIVE_KEY_RE.test(name)) {
    return value.length > 36 ? `${value.slice(0, 36)}…` : value;
  }
  const bearerMatch = /^(Bearer\s+)(.+)$/i.exec(value.trim());
  return bearerMatch ? `${bearerMatch[1]}••••` : "••••";
}

/** 生成满足原生 `[a-z0-9-]` 且 <= 64 字符约束的服务器 ID */
export function createMcpServerId(name: string, takenIds: Set<string>): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 28);
  const randomSuffix = () =>
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID().replace(/-/g, "").slice(0, 8)
      : Math.random().toString(36).slice(2, 10);
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const candidate = slug ? `${slug}-${randomSuffix()}` : `mcp-${randomSuffix()}`;
    if (!takenIds.has(candidate)) {
      takenIds.add(candidate);
      return candidate;
    }
  }
  const fallback = `mcp-${Date.now().toString(36)}`;
  takenIds.add(fallback);
  return fallback;
}

export const MCP_IMPORT_EXAMPLE_JSON = JSON.stringify(
  {
    mcpServers: {
      Notion: {
        type: "http",
        url: "https://mcp.notion.com/mcp",
        headers: {
          Authorization: "Bearer ntn_your_token_here",
        },
      },
      Context7: {
        url: "https://mcp.context7.com/mcp",
        headers: {
          "X-API-Key": "ctx_your_api_key",
        },
      },
      LocalFiles: {
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-filesystem", "/Users"],
      },
    },
  },
  null,
  2
);

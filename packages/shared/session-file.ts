/** 会话原件由同步和对话宿主共同校验，读取不需要模型或运行时。 */
export const SESSION_FORMAT_VERSION = 3;

export interface SessionHeader {
  type: "session";
  version: typeof SESSION_FORMAT_VERSION;
  id: string;
  timestamp: string;
  cwd: string;
  [key: string]: unknown;
}

export interface SessionFileEntry {
  type: string;
  id: string;
  parentId: string | null;
  timestamp: string;
  [key: string]: unknown;
}

export interface SessionDiagnostic {
  code: "incomplete-tail";
  line: number;
  byteOffset: number;
  raw: string;
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export class SessionFileError extends Error {
  constructor(
    readonly code: "AI_SESSION_INVALID" | "AI_SESSION_FORMAT_UNSUPPORTED",
    message: string,
    readonly details?: Record<string, unknown>
  ) {
    super(message);
  }
}

const invalid = (message: string, line?: number): never => {
  throw new SessionFileError("AI_SESSION_INVALID", message, line ? { line } : undefined);
};

const validIdentity = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_-]+$/.test(value);

function readHeader(value: unknown): SessionHeader {
  if (!isRecord(value)) return invalid("会话文件头不是对象");
  if (value.type !== "session" || value.version !== SESSION_FORMAT_VERSION)
    throw new SessionFileError("AI_SESSION_FORMAT_UNSUPPORTED", "只支持 pi 会话格式 v3", {
      version: value.version ?? value.v ?? null,
    });
  if (
    !validIdentity(value.id) ||
    typeof value.timestamp !== "string" ||
    !Number.isFinite(Date.parse(value.timestamp)) ||
    typeof value.cwd !== "string"
  )
    return invalid("会话文件头缺少有效身份、时间或来源目录");
  return value as SessionHeader;
}

function readEntry(value: unknown, line: number, ids: Set<string>): SessionFileEntry {
  if (
    !isRecord(value) ||
    typeof value.type !== "string" ||
    !validIdentity(value.id) ||
    !(value.parentId === null || typeof value.parentId === "string") ||
    typeof value.timestamp !== "string" ||
    !Number.isFinite(Date.parse(value.timestamp))
  )
    return invalid("会话记录缺少有效类型、身份、父节点或时间", line);
  if (ids.has(value.id)) return invalid("会话记录 ID 重复", line);
  if (value.parentId !== null && !ids.has(value.parentId))
    return invalid("会话记录的父节点不存在或位于子节点之后", line);
  if (
    value.type === "message" &&
    (!isRecord(value.message) || typeof value.message.role !== "string")
  )
    return invalid("消息记录没有有效角色", line);
  if (
    value.type === "context_edit" &&
    (typeof value.targetId !== "string" ||
      !ids.has(value.targetId) ||
      !(
        value.replacement === null ||
        (isRecord(value.replacement) && "content" in value.replacement)
      ))
  )
    return invalid("上下文修改记录的目标或替换内容无效", line);
  if (
    value.type === "compaction" &&
    (typeof value.summary !== "string" ||
      !(value.firstKeptEntryId === null || typeof value.firstKeptEntryId === "string") ||
      typeof value.tokensBefore !== "number" ||
      !Number.isFinite(value.tokensBefore) ||
      (value.systemMessage !== undefined &&
        (!isRecord(value.systemMessage) || value.systemMessage.role !== "system")))
  )
    return invalid("压缩记录缺少摘要、保留边界或系统快照", line);
  if (
    value.type === "branch_summary" &&
    (typeof value.summary !== "string" || typeof value.fromId !== "string")
  )
    return invalid("分支摘要记录无效", line);
  if (
    (value.type === "custom" || value.type === "custom_message") &&
    typeof value.customType !== "string"
  )
    return invalid("自定义记录缺少类型", line);
  if (
    value.type === "model_change" &&
    (typeof value.provider !== "string" || typeof value.modelId !== "string")
  )
    return invalid("模型变更记录无效", line);
  if (value.type === "thinking_level_change" && typeof value.thinkingLevel !== "string")
    return invalid("思考档位记录无效", line);
  ids.add(value.id);
  // 上方逐字段校验后的受控断言：JSON 解析出的开放记录在此获得 entry 身份，
  // 未经此路径的 unknown 不允许直接当 SessionFileEntry 使用。
  return value as SessionFileEntry;
}

function sessionLines(bytes: Uint8Array) {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let offset = 0,
    line = 0;
  const next = () => {
    while (offset < bytes.length) {
      const start = offset;
      const lf = bytes.indexOf(10, start);
      const end = lf === -1 ? bytes.length : lf;
      const text = decoder.decode(bytes.subarray(start, end));
      line++;
      offset = end + 1;
      if (!text.trim()) continue;
      try {
        const value: unknown = JSON.parse(text);
        return { value, text, start, end };
      } catch {
        return invalid(
          lf === -1 ? "会话文件尾部未完成，原文件保留" : "会话文件存在无法解析的完整记录",
          line
        );
      }
    }
  };
  function* entries(ids: Set<string>) {
    for (let row = next(); row; row = next()) {
      const entry = readEntry(row.value, line, ids);
      yield { entry, text: row.text, start: row.start, end: row.end };
    }
  }
  return { next, entries };
}

/** 复制端只接纳完整文件，按行解码并保留原始字节位置。 */
export function sessionFileBytes(bytes: Uint8Array) {
  const lines = sessionLines(bytes);
  const first = lines.next();
  if (!first) return invalid("会话文件为空");
  return {
    header: readHeader(first.value),
    rawHeader: first.text,
    entries: lines.entries(new Set()),
  };
}

/** 只允许从已核实的尾节点继续，跨分支引用交给完整文件核对。 */
export function sessionFileAppend(bytes: Uint8Array, parent: string) {
  return sessionLines(bytes).entries(new Set([parent]));
}

export function parseSessionFile(text: string) {
  const lines = text.split("\n");
  const entries: SessionFileEntry[] = [];
  const diagnostics: SessionDiagnostic[] = [];
  let header: SessionHeader | undefined;
  const ids = new Set<string>();
  let byteOffset = 0;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const isTail = index === lines.length - 1 && !text.endsWith("\n");
    if (line.trim()) {
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch {
        if (!header || !isTail) return invalid("会话文件存在无法解析的完整记录", index + 1);
        diagnostics.push({
          code: "incomplete-tail",
          line: index + 1,
          byteOffset,
          raw: line,
        });
        break;
      }
      if (!header) header = readHeader(value);
      else entries.push(readEntry(value, index + 1, ids));
    }
    byteOffset += new TextEncoder().encode(
      line + (index < lines.length - 1 ? "\n" : "")
    ).byteLength;
  }
  if (!header) return invalid("会话文件为空");
  return { header, entries, diagnostics };
}

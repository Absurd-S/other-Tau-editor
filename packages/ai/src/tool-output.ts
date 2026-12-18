export const DEFAULT_TOOL_PAGE = 10_000;
export const MAX_TOOL_TEXT = 30_000;

export const TOOL_PAGE_HELP = `默认读取 ${DEFAULT_TOOL_PAGE} 个 UTF-16 码元。range 为左闭右开区间，单次结果含 JSON 最多 ${MAX_TOOL_TEXT} 码元。按返回的 nextRange 继续读取，直到 nextRange 为空。`;

export const TOOL_RANGE_SCHEMA = {
  type: "array",
  description: "可选字符范围 [start, end)，续读时传 nextRange",
  items: { type: "integer" },
  minItems: 2,
  maxItems: 2,
};

function boundary(text: string, offset: number) {
  const code = text.charCodeAt(offset);
  const previous = text.charCodeAt(offset - 1);
  return code >= 0xdc00 && code <= 0xdfff && previous >= 0xd800 && previous <= 0xdbff
    ? offset - 1
    : offset;
}

interface Page {
  start: number;
  end: number;
  totalLength: number;
  returnedLength: number;
  truncated: boolean;
  nextRange: [number, number] | null;
}

/** 按最终 JSON 计量，转义、定位信息和块索引都占用同一页的预算。 */
export function toolTextPage<T>(
  text: string,
  range: readonly number[] | undefined,
  build: (chunk: string, page: Page) => T,
  bounds = { start: 0, end: text.length }
): T {
  if (
    range !== undefined &&
    (!Array.isArray(range) || range.length !== 2 || !range.every(Number.isSafeInteger))
  )
    throw new Error("range 需要两个整数偏移量");
  const start = Math.min(bounds.end, Math.max(bounds.start, range?.[0] ?? bounds.start));
  if (boundary(text, start) !== start) throw new Error("range 起点位于字符内部，请使用 nextRange");
  const size = range ? Math.min(MAX_TOOL_TEXT, range[1] - start) : DEFAULT_TOOL_PAGE;
  if (size <= 0 && start < bounds.end) throw new Error("range 终点须大于起点");
  let end = boundary(text, Math.min(bounds.end, start + Math.max(0, size)));
  while (end > start || start === bounds.end) {
    const result = build(text.slice(start, end), {
      start,
      end,
      totalLength: text.length,
      returnedLength: end - start,
      truncated: start > bounds.start || end < bounds.end,
      nextRange: end < bounds.end ? [end, Math.min(bounds.end, end + Math.max(size, 2))] : null,
    });
    const length = JSON.stringify(result).length;
    if (length <= MAX_TOOL_TEXT) return result;
    if (end === start) break;
    const shrink = Math.ceil(((end - start) * (length - MAX_TOOL_TEXT)) / length);
    end = boundary(text, end - Math.max(1, shrink));
  }
  throw new Error("当前范围无法容纳完整字符或元数据，请调整读取范围");
}

/** 搜索结果只缩短摘录，定位仍使用原始的 matchId 和绝对范围。 */
export function toolExcerpt(text: string) {
  let end = Math.min(text.length, 384);
  while (JSON.stringify(text.slice(0, end)).length > 512) end = Math.floor(end / 2);
  return end === text.length ? text : text.slice(0, boundary(text, end)) + "…";
}

const receiptKeys = [
  "success",
  "ok",
  "status",
  "action",
  "dryRun",
  "errorCode",
  "code",
  "message",
  "id",
  "contentId",
  "snapshotId",
  "proposalId",
  "operationId",
  "undoToken",
  "hash",
  "documentHash",
  "beforeHash",
  "afterHash",
  "total",
  "rowCount",
  "hunkCount",
  "addedChars",
  "removedChars",
];

/** 无分页协议的工具只返回明确标注的预览，不切断 JSON 或丢失写入回执。 */
export function limitToolText(text: string): string {
  if (text.length <= MAX_TOOL_TEXT) return text;
  const receipt: Record<string, unknown> = {};
  if (/^\s*[\[{]/.test(text)) {
    try {
      const parsed: unknown = JSON.parse(text);
      const compact = JSON.stringify(parsed);
      if (compact.length <= MAX_TOOL_TEXT) return compact;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const key of receiptKeys) {
          const value = (parsed as Record<string, unknown>)[key];
          if (
            typeof value === "boolean" ||
            typeof value === "number" ||
            (typeof value === "string" && value.length <= 200)
          )
            receipt[key] = value;
        }
      }
      text = compact;
    } catch {
      // 普通文本也可能以括号开头。
    }
  }
  const page = toolTextPage(
    text,
    [0, MAX_TOOL_TEXT],
    (preview, { totalLength, returnedLength }) => ({
      ...receipt,
      truncated: true,
      totalLength,
      returnedLength,
      note: "结果过长，仅显示开头。读取时请缩小范围或分页。不要因为回执被截断而重复写入。",
      preview,
    })
  );
  return JSON.stringify(page);
}

type ContentBlock = { type: string; text?: string };

/** 多个文本块共享额度；图片等非文本块沿用原协议。 */
export function limitToolBlocks<T extends ContentBlock>(blocks: T[]): T[] {
  let length = 0;
  let count = 0;
  for (const block of blocks) {
    if (block.type !== "text") continue;
    length += (block.text?.length ?? 0) + (count ? 2 : 0);
    count++;
  }
  if (length <= MAX_TOOL_TEXT) return blocks;
  const text = blocks
    .filter(block => block.type === "text")
    .map(block => block.text)
    .join("\n\n");
  const bounded = limitToolText(text);
  let emitted = false;
  return blocks.flatMap(block => {
    if (block.type !== "text") return [block];
    if (emitted) return [];
    emitted = true;
    return [{ ...block, text: bounded }];
  });
}

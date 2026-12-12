// 移动端正文定位、快照、Diff 预演与安全撤销引擎：
// 复用 @tau/markdown 可逆编解码与 mobileMarkdown，不依赖桌面编辑器分栏审阅态。

import type { Descendant } from "slate";
import type { ContentContractDictionary } from "@tau/db-schema/content-contracts";
import { decodeTauMarkdown, encodeTauMarkdown, tauMarkdownEquals } from "@tau/markdown";
import * as tauri from "../tauri";
import {
  assertContentWriteContext,
  captureContentWriteContext,
  type ContentWriteContext,
} from "../content-write-context";
import { clearContentApprovals } from "./contentApproval";
import { prepareEditedDocument, prepareBlockInsertion } from "./contentEditMarkdown";
import { mobileMarkdown } from "../editorMarkdown";
import { richTextPlainText } from "../../utils/richTextText";
import { getQueryClient } from "../../router/query/PageQueryProvider";
import { resolveContentOwner, type ContentOwnerSummary } from "./readTools";

export type ContentMatchMode = "exact" | "normalized" | "fuzzy";

export interface ContentRangeCandidate {
  matchId: string;
  start: number;
  end: number;
  line: number;
  excerpt: string;
  before: string;
  after: string;
  confidence: number;
}

export interface ContentEditLocator {
  kind: "block-id" | "full-document" | "markdown-range" | "match-id";
  start?: { line: number; ch: number };
  end?: { line: number; ch: number };
  matchId?: string;
  blockId?: string;
}

export interface ContentEditOperation {
  id?: string;
  op: "insert" | "delete" | "replace";
  locator: ContentEditLocator;
  text?: string;
  position?: "start" | "end" | "before" | "after";
  expectedText?: string;
  reason?: string;
}

export interface ContentEditHunk {
  index: number;
  op: "insert" | "delete" | "replace";
  reason?: string;
  before: string;
  after: string;
  start: number;
  end: number;
}

export interface ContentEditDiffSegment {
  kind: "same" | "del" | "add";
  text: string;
}

export interface ContentSnapshot {
  id: string;
  contentId: number;
  databaseName: string;
  hash: string;
  content: Descendant[];
  markdown: string;
  format: "tau";
  writeContext: ContentWriteContext;
  contracts?: ContentContractDictionary;
  revision?: string;
  documentId?: string;
  librarySourceId?: string;
  blockRanges: Array<{ start: number; end: number }>;
  matches: Map<string, ContentRangeCandidate>;
  createdAt: number;
}

export interface ContentEditPlan {
  contentId: number;
  entity?: ContentOwnerSummary;
  snapshot: ContentSnapshot;
  baseHash: string;
  currentHash: string;
  baseHashDrifted: boolean;
  nextMarkdown: string;
  nextContent: Descendant[];
  nextContracts: ContentContractDictionary;
  hunks: ContentEditHunk[];
  fullSegments: ContentEditDiffSegment[];
  addedChars: number;
  removedChars: number;
  changeRatio: number;
}

export interface ContentEditCheckpoint {
  token: string;
  contentId: number;
  databaseName: string;
  entity?: ContentOwnerSummary;
  beforeContent: Descendant[];
  writeContext: ContentWriteContext;
  documentId: string;
  librarySourceId: string;
  afterRevision: string;
  confirmedConflict?: { revision: string; hash: string };
  beforeHash: string;
  afterHash: string;
  hunks: ContentEditHunk[];
  fullSegments: ContentEditDiffSegment[];
  addedChars: number;
  removedChars: number;
  undone: boolean;
  createdAt: number;
}

const SNAPSHOT_MAX = 60;
const SNAPSHOT_TTL_MS = 30 * 60 * 1000;
const CHECKPOINT_MAX = 40;

const snapshots = new Map<string, ContentSnapshot>();
const checkpoints = new Map<string, ContentEditCheckpoint>();

/** 确定性双路 FNV-1a 哈希：同步可用，不依赖 SubtleCrypto 环境 */
export function hashContentText(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= code + (i & 0xff);
    h2 = Math.imul(h2, 0x01000193) >>> 0;
  }
  return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}-${text.length}`;
}

function pruneSnapshots() {
  const now = Date.now();
  for (const [id, snap] of snapshots) {
    if (now - snap.createdAt > SNAPSHOT_TTL_MS) snapshots.delete(id);
  }
  while (snapshots.size > SNAPSHOT_MAX) {
    const oldest = snapshots.keys().next().value;
    if (!oldest) break;
    snapshots.delete(oldest);
  }
}

async function readSnapshot(
  writeContext: ContentWriteContext,
  contentId: number
): Promise<ContentSnapshot> {
  assertContentWriteContext(writeContext);
  const detail = await tauri.getContentDetail(contentId, writeContext);
  assertContentWriteContext(writeContext);
  if (detail.contentId !== contentId || !Array.isArray(detail.content))
    throw new Error("CONTENT_NOT_FOUND: 正文身份或内容无效");
  const content = structuredClone(detail.content);
  const markdown = encodeTauMarkdown(content, { processor: mobileMarkdown });
  const { blockRanges } = decodeTauMarkdown(markdown, { processor: mobileMarkdown });
  return {
    id: `snap_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`,
    contentId,
    databaseName: writeContext.database,
    writeContext,
    contracts: detail.contracts ?? undefined,
    revision: detail.revision ?? undefined,
    documentId: detail.documentId ?? undefined,
    librarySourceId: detail.librarySourceId ?? undefined,
    hash: hashContentText(markdown),
    content,
    markdown,
    format: "tau",
    blockRanges,
    matches: new Map(),
    createdAt: Date.now(),
  };
}

export async function loadContentSnapshot(databaseName: string, contentId: number) {
  const snapshot = await readSnapshot(await captureContentWriteContext(databaseName), contentId);
  snapshots.set(snapshot.id, snapshot);
  pruneSnapshots();
  return snapshot;
}

export function getContentSnapshot(
  snapshotId: string,
  databaseName?: string
): ContentSnapshot | undefined {
  pruneSnapshots();
  const snapshot = snapshots.get(snapshotId);
  if (!snapshot) return undefined;
  assertContentWriteContext(snapshot.writeContext);
  if (databaseName && snapshot.databaseName !== databaseName) return undefined;
  return snapshot;
}

export function getContentEditCheckpoint(token: string): ContentEditCheckpoint | undefined {
  return checkpoints.get(token);
}

export function clearContentEditCaches() {
  clearContentApprovals();
  snapshots.clear();
  checkpoints.clear();
}

export function clearContentEditCachesForDatabase(databaseName: string) {
  clearContentApprovals(databaseName);
  for (const [id, snap] of snapshots) {
    if (snap.databaseName === databaseName) snapshots.delete(id);
  }
  for (const [token, cp] of checkpoints) {
    if (cp.databaseName === databaseName) checkpoints.delete(token);
  }
}

/** 禁止 AI 经普通写入覆盖已开启协作共享的正文（遵循移动端协作只读投影边界） */
async function assertNotCollaborating(contentId: number, writeContext: ContentWriteContext) {
  assertContentWriteContext(writeContext);
  let binding: unknown;
  try {
    binding = await tauri.collabGetBinding(contentId);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`COLLAB_CHECK_FAILED: 无法校验协作共享状态，已中止修改（${detail}）`);
  }
  assertContentWriteContext(writeContext);
  if (binding) {
    throw new Error(
      "COLLAB_DOCUMENT_READ_ONLY: 该正文已开启协作共享，AI 暂不能直接覆盖共享正文，请在协作编辑器内手动修改。"
    );
  }
}

const collapseWs = (text: string) => text.replace(/\s+/g, " ").trim().toLowerCase();

function normalizeWithMap(text: string) {
  const chars: string[] = [];
  const map: number[] = [];
  let pendingSpace = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (/\s/.test(ch)) {
      pendingSpace = chars.length > 0;
      continue;
    }
    if (pendingSpace) {
      chars.push(" ");
      map.push(i);
      pendingSpace = false;
    }
    chars.push(ch.toLowerCase());
    map.push(i);
  }
  return { normalized: chars.join(""), map };
}

function findAllIndexes(text: string, query: string): number[] {
  const result: number[] = [];
  if (!query) return result;
  let from = 0;
  while (from <= text.length) {
    const index = text.indexOf(query, from);
    if (index < 0) break;
    result.push(index);
    from = index + Math.max(1, query.length);
  }
  return result;
}

function toBigrams(text: string): Set<string> {
  const normalized = collapseWs(text);
  const grams = new Set<string>();
  if (normalized.length < 2) {
    if (normalized.length === 1) grams.add(normalized);
    return grams;
  }
  for (let i = 0; i < normalized.length - 1; i += 1) {
    grams.add(normalized.slice(i, i + 2));
  }
  return grams;
}

function diceCoefficient(a: string, b: string): number {
  const gramsA = toBigrams(a);
  const gramsB = toBigrams(b);
  if (gramsA.size === 0 || gramsB.size === 0) return 0;
  let hit = 0;
  gramsA.forEach(gram => {
    if (gramsB.has(gram)) hit += 1;
  });
  return (2 * hit) / (gramsA.size + gramsB.size);
}

function lineNumberAt(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i += 1) {
    if (text[i] === "\n") line += 1;
  }
  return line;
}

function offsetAtLineCh(text: string, line: number, ch: number): number {
  const lines = text.split("\n");
  if (
    !Number.isSafeInteger(line) ||
    !Number.isSafeInteger(ch) ||
    line < 0 ||
    line >= lines.length ||
    ch < 0 ||
    ch > lines[line].length
  )
    throw new Error("INVALID_LOCATOR: markdown-range 行号或列号越界，请重读正文");
  let offset = 0;
  for (let i = 0; i < line; i += 1) {
    offset += lines[i].length + 1;
  }
  return offset + ch;
}

/** 清理 Tau Markdown 围栏/指令标签，仅用于展示可读 Diff 与纯文本长度估算 */
export function readableTextFromTau(raw: string): string {
  return raw
    .replace(/^<!--\s*tau-markdown:[^>]*-->\s*/gm, "")
    .replace(/^:::tau[^\n]*$/gm, "")
    .replace(/^:::\s*$/gm, "")
    .replace(/^`{3,}tau-[a-z-]+[^\n]*$/gm, "")
    .replace(/^`{3,}\s*$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function findContentRangesInSnapshot(
  snapshot: ContentSnapshot,
  options: {
    queryText: string;
    matchMode?: ContentMatchMode;
    occurrence?: number;
    beforeHint?: string;
    afterHint?: string;
    maxCandidates?: number;
  }
): ContentRangeCandidate[] {
  const queryText = options.queryText;
  if (!queryText) return [];
  const mode: ContentMatchMode = options.matchMode ?? "exact";
  let rawRanges: Array<{ start: number; end: number; confidence: number }> = [];

  if (mode === "exact") {
    rawRanges = findAllIndexes(snapshot.markdown, queryText).map(start => ({
      start,
      end: start + queryText.length,
      confidence: 1,
    }));
  } else if (mode === "normalized") {
    const source = normalizeWithMap(snapshot.markdown);
    const query = collapseWs(queryText);
    if (query) {
      rawRanges = findAllIndexes(source.normalized, query).map(startNorm => {
        const endNorm = startNorm + query.length;
        const start = source.map[startNorm] ?? 0;
        const end =
          endNorm >= source.map.length ? snapshot.markdown.length : source.map[endNorm - 1] + 1;
        return { start, end, confidence: 0.95 };
      });
    }
  } else {
    const lines = snapshot.markdown.split("\n");
    let offset = 0;
    const queryNorm = collapseWs(queryText);
    const tokens = queryNorm.split(" ").filter(Boolean);
    for (const line of lines) {
      const start = offset;
      const end = offset + line.length;
      offset = end + 1;
      if (!line.trim() || line.startsWith(":::") || line.startsWith("```")) continue;
      const dice = diceCoefficient(queryText, line);
      const lineNorm = collapseWs(line);
      const tokenScore = tokens.length
        ? tokens.filter(token => lineNorm.includes(token)).length / tokens.length
        : 0;
      const score = Math.max(dice, tokenScore * 0.75);
      if (score >= 0.45) rawRanges.push({ start, end, confidence: Number(score.toFixed(2)) });
    }
    rawRanges.sort((a, b) => b.confidence - a.confidence);
  }

  const beforeHint = options.beforeHint ? collapseWs(options.beforeHint) : "";
  const afterHint = options.afterHint ? collapseWs(options.afterHint) : "";
  if (beforeHint || afterHint) {
    rawRanges = rawRanges
      .map(range => {
        let boost = 0;
        if (beforeHint) {
          const prev = collapseWs(
            snapshot.markdown.slice(Math.max(0, range.start - 120), range.start)
          );
          if (prev.includes(beforeHint)) boost += 1;
        }
        if (afterHint) {
          const next = collapseWs(
            snapshot.markdown.slice(range.end, Math.min(snapshot.markdown.length, range.end + 120))
          );
          if (next.includes(afterHint)) boost += 1;
        }
        return {
          ...range,
          hintBoost: boost,
          confidence: Math.min(1, Number((range.confidence + boost * 0.05).toFixed(2))),
        };
      })
      .sort(
        (a, b) => b.hintBoost - a.hintBoost || b.confidence - a.confidence || a.start - b.start
      );
  }

  if (options.occurrence && options.occurrence >= 1) {
    const picked = rawRanges[options.occurrence - 1];
    rawRanges = picked ? [picked] : [];
  }

  const limit = Math.min(Math.max(options.maxCandidates ?? 10, 1), 30);
  return rawRanges.slice(0, limit).map((range, index) => {
    const matchId = `m_${snapshot.id.slice(-6)}_${index + 1}_${range.start}_${range.end}`;
    const candidate: ContentRangeCandidate = {
      matchId,
      start: range.start,
      end: range.end,
      line: lineNumberAt(snapshot.markdown, range.start),
      excerpt: snapshot.markdown.slice(range.start, range.end),
      before: snapshot.markdown.slice(Math.max(0, range.start - 40), range.start),
      after: snapshot.markdown.slice(range.end, Math.min(snapshot.markdown.length, range.end + 40)),
      confidence: range.confidence,
    };
    snapshot.matches.set(matchId, candidate);
    return candidate;
  });
}

function findBlockRangeByCollabId(
  snapshot: ContentSnapshot,
  blockId: string
): { start: number; end: number } | null {
  for (let i = 0; i < snapshot.content.length; i += 1) {
    const node = snapshot.content[i] as Record<string, unknown> | undefined;
    if (node && typeof node.collabId === "string" && node.collabId === blockId) {
      const range = snapshot.blockRanges[i];
      if (range) return range;
    }
  }
  return null;
}

function resolveOperationRange(
  snapshot: ContentSnapshot,
  op: ContentEditOperation
): { start: number; end: number } {
  const { locator } = op;
  if (locator.kind === "full-document") {
    return { start: 0, end: snapshot.markdown.length };
  }
  if (locator.kind === "match-id") {
    const candidate = locator.matchId ? snapshot.matches.get(locator.matchId) : undefined;
    if (!candidate) {
      throw new Error(`MATCH_NOT_FOUND: 未在当前快照中找到 matchId (${locator.matchId ?? ""})`);
    }
    return { start: candidate.start, end: candidate.end };
  }
  if (locator.kind === "block-id") {
    const blockId = locator.blockId?.trim();
    if (!blockId) throw new Error("INVALID_LOCATOR: block-id 必须提供 blockId");
    const range = findBlockRangeByCollabId(snapshot, blockId);
    if (!range) {
      throw new Error(`ANCHOR_CHANGED: 未找到 collabId=${blockId} 对应的正文块，请重读正文`);
    }
    return range;
  }
  if (locator.kind === "markdown-range") {
    if (!locator.start || !locator.end) {
      throw new Error("INVALID_LOCATOR: markdown-range 必须提供 start 和 end");
    }
    const start = offsetAtLineCh(snapshot.markdown, locator.start.line, locator.start.ch);
    const end = offsetAtLineCh(snapshot.markdown, locator.end.line, locator.end.ch);
    if (end < start) throw new Error("INVALID_LOCATOR: markdown-range 结束位置早于开始位置");
    return { start, end };
  }
  throw new Error(
    `INVALID_LOCATOR: 移动端暂不支持定位器类型 (${String((locator as { kind?: unknown }).kind)})`
  );
}

function assertWritable(snapshot: ContentSnapshot): asserts snapshot is ContentSnapshot & {
  contracts: ContentContractDictionary;
  documentId: string;
  revision: string;
  librarySourceId: string;
} {
  if (
    !snapshot.documentId ||
    !snapshot.librarySourceId ||
    !snapshot.revision ||
    !snapshot.contracts
  )
    throw new Error(
      "CONTENT_VERSION_REQUIRED: 缺少正文版本或契约，请在编辑器中打开并保存后重读正文"
    );
}

function conflict(): never {
  throw new Error("BASE_HASH_CONFLICT: 正文或版本已变化，请重新读取正文后再改");
}

// 只在原块完整、唯一且原样保留时重定位，避免把旧坐标应用于用户刚修改的正文。
function rebaseRange(original: ContentSnapshot, latest: ContentSnapshot, op: ContentEditOperation) {
  const range = resolveOperationRange(original, op);
  if (original.markdown === latest.markdown) return range;
  if (op.locator.kind === "full-document" && op.op === "insert")
    return resolveOperationRange(latest, op);
  const block = original.blockRanges.find(b => b.start <= range.start && range.end <= b.end);
  if (!block) return conflict();
  const source = original.markdown.slice(block.start, block.end);
  if (original.markdown.indexOf(source) !== original.markdown.lastIndexOf(source))
    return conflict();
  const matches = latest.blockRanges.filter(b => latest.markdown.slice(b.start, b.end) === source);
  if (matches.length !== 1) return conflict();
  const offset = matches[0].start - block.start;
  return { start: range.start + offset, end: range.end + offset };
}

function buildFullDiffSegments(
  originalMarkdown: string,
  edits: Array<{ start: number; end: number; before: string; after: string }>
): ContentEditDiffSegment[] {
  const sorted = [...edits].sort((a, b) => a.start - b.start);
  const segments: ContentEditDiffSegment[] = [];
  let cursor = 0;
  for (const edit of sorted) {
    if (edit.start > cursor) {
      const same = readableTextFromTau(originalMarkdown.slice(cursor, edit.start));
      if (same) segments.push({ kind: "same", text: same });
    }
    const del = readableTextFromTau(edit.before);
    const add = readableTextFromTau(edit.after);
    if (del) segments.push({ kind: "del", text: del });
    if (add) segments.push({ kind: "add", text: add });
    cursor = Math.max(cursor, edit.end);
  }
  if (cursor < originalMarkdown.length) {
    const tail = readableTextFromTau(originalMarkdown.slice(cursor));
    if (tail) segments.push({ kind: "same", text: tail });
  }
  return segments;
}

export async function planContentEdits(params: {
  databaseName: string;
  target?: { contentId?: number };
  snapshotId?: string;
  baseHash?: string;
  operations: ContentEditOperation[];
}): Promise<ContentEditPlan> {
  if (!Array.isArray(params.operations) || params.operations.length === 0) {
    throw new Error("INVALID_ARGUMENT: operations 不能为空");
  }
  if (params.snapshotId !== undefined && !params.snapshotId.trim())
    throw new Error("SNAPSHOT_EXPIRED: 快照标识为空，请先重新读取正文");
  const captured = params.snapshotId
    ? getContentSnapshot(params.snapshotId, params.databaseName)
    : undefined;
  if (params.snapshotId && !captured) {
    throw new Error("SNAPSHOT_EXPIRED: 快照已失效或不属于当前资料库，请先重新读取正文");
  }
  const contentId = params.target?.contentId ?? captured?.contentId;
  if (!contentId || !Number.isSafeInteger(contentId) || contentId <= 0) {
    throw new Error("INVALID_ARGUMENT: 请提供 target.contentId 或有效的 snapshotId");
  }
  if (captured && captured.contentId !== contentId) {
    throw new Error("SNAPSHOT_EXPIRED: snapshotId 与 target.contentId 不一致，请重读正文");
  }

  const writeContext =
    captured?.writeContext ?? (await captureContentWriteContext(params.databaseName));
  await assertNotCollaborating(contentId, writeContext);
  const snapshot = await readSnapshot(writeContext, contentId);
  assertWritable(snapshot);
  const original = captured ?? snapshot;
  const expectedBase = params.baseHash?.trim() ?? original.hash;
  if (
    expectedBase !== original.hash ||
    original.documentId !== snapshot.documentId ||
    original.librarySourceId !== snapshot.librarySourceId
  )
    conflict();
  const baseHashDrifted =
    original.markdown !== snapshot.markdown || original.revision !== snapshot.revision;

  const resolvedEdits = params.operations.map((op, index) => {
    const range = rebaseRange(original, snapshot, op);
    const full = op.locator.kind === "full-document";
    if (op.op !== "delete" && typeof op.text !== "string")
      throw new Error("INVALID_ARGUMENT: 插入或替换必须提供 text");
    if (op.op !== "insert" && op.position !== undefined)
      throw new Error("INVALID_POSITION: position 仅适用于插入");
    if (
      !full &&
      (!snapshot.blockRanges.some(b => b.start <= range.start && range.start < b.end) ||
        !snapshot.blockRanges.some(b => b.start < range.end && range.end <= b.end))
    )
      throw new Error("INVALID_LOCATOR: 范围必须落在正文块内，不能修改协议头或块间空白");
    const rawSlice = snapshot.markdown.slice(range.start, range.end);
    if (op.expectedText !== undefined && rawSlice !== op.expectedText) {
      throw new Error(`EXPECTED_TEXT_MISMATCH: 第 ${index + 1} 处修改的原文校验不匹配，请重读正文`);
    }
    let start = range.start;
    let end = range.end;
    let replacement = op.text ?? "";
    if (op.op === "delete") {
      replacement = "";
    } else if (op.op === "insert") {
      const pos = op.position ?? (full ? "end" : "after");
      if (full ? pos !== "start" && pos !== "end" : pos !== "before" && pos !== "after")
        throw new Error("INVALID_POSITION: 全文插入使用 start/end，局部插入使用 before/after");
      const before = pos === "before" || pos === "start";
      const point = full
        ? ((before ? snapshot.blockRanges[0]?.start : snapshot.blockRanges.at(-1)?.end) ??
          snapshot.markdown.length)
        : before
          ? start
          : end;
      start = end = point;
      if (full || snapshot.blockRanges.some(b => b.start === point || b.end === point)) {
        replacement = prepareBlockInsertion(replacement);
      }
    } else if (!full && start === end) {
      throw new Error("INVALID_LOCATOR: 删除或替换范围不能为空");
    }
    const before = snapshot.markdown.slice(start, end);
    return {
      index: index + 1,
      op: op.op,
      reason: op.reason?.trim() || undefined,
      start,
      end,
      before,
      after: replacement,
    };
  });

  const sortedAsc = [...resolvedEdits].sort((a, b) => a.start - b.start || a.end - b.end);
  for (let i = 1; i < sortedAsc.length; i += 1) {
    const prev = sortedAsc[i - 1];
    const curr = sortedAsc[i];
    if (curr.start < prev.end) {
      throw new Error("OVERLAPPING_OPERATIONS: 多个编辑操作的定位范围存在重叠");
    }
  }

  let nextMarkdown = snapshot.markdown;
  for (const edit of [...sortedAsc].reverse()) {
    nextMarkdown = nextMarkdown.slice(0, edit.start) + edit.after + nextMarkdown.slice(edit.end);
  }

  const { content: nextContent, contracts: nextContracts } = await prepareEditedDocument(
    nextMarkdown,
    snapshot.content,
    snapshot.contracts
  );
  const hunks: ContentEditHunk[] = sortedAsc.map(edit => ({
    index: edit.index,
    op: edit.op,
    reason: edit.reason,
    before: readableTextFromTau(edit.before),
    after: readableTextFromTau(edit.after),
    start: edit.start,
    end: edit.end,
  }));
  const fullSegments = buildFullDiffSegments(snapshot.markdown, sortedAsc);
  const addedChars = hunks.reduce((sum, hunk) => sum + hunk.after.length, 0);
  const removedChars = hunks.reduce((sum, hunk) => sum + hunk.before.length, 0);
  const basePlainLen = Math.max(1, readableTextFromTau(snapshot.markdown).length);
  const changeRatio = Math.min(1, (addedChars + removedChars) / basePlainLen);
  const entity = await resolveContentOwner(params.databaseName, contentId, snapshot.content);
  assertContentWriteContext(writeContext);

  return {
    contentId,
    entity,
    snapshot,
    baseHash: expectedBase,
    currentHash: snapshot.hash,
    baseHashDrifted,
    nextMarkdown,
    nextContent,
    nextContracts,
    hunks,
    fullSegments,
    addedChars,
    removedChars,
    changeRatio,
  };
}

function invalidateContentOwnerQueries(entity?: ContentOwnerSummary) {
  const qc = getQueryClient();
  void qc.invalidateQueries({ queryKey: ["content"] });
  if (!entity || entity.type === "card") void qc.invalidateQueries({ queryKey: ["cards"] });
  if (!entity || entity.type === "article") void qc.invalidateQueries({ queryKey: ["articles"] });
  if (!entity || entity.type === "project-item") {
    void qc.invalidateQueries({ queryKey: ["projects"] });
    void qc.invalidateQueries({ queryKey: ["projectItems"] });
  }
  if (!entity || entity.type === "diary-moment" || entity.type === "diary-daily") {
    void qc.invalidateQueries({ queryKey: ["diary"] });
  }
}

async function saveDocument(
  snapshot: ContentSnapshot,
  content: Descendant[],
  contracts: ContentContractDictionary
) {
  assertWritable(snapshot);
  assertContentWriteContext(snapshot.writeContext);
  const updated = await tauri.updateContent({
    writeContext: snapshot.writeContext,
    contentId: snapshot.contentId,
    content,
    contracts,
    count: richTextPlainText(content).length,
    expectedRevision: snapshot.revision,
    expectedDocumentId: snapshot.documentId,
    expectedSourceId: snapshot.librarySourceId,
  });
  assertContentWriteContext(snapshot.writeContext);
  if (
    !updated.revision ||
    updated.contentId !== snapshot.contentId ||
    updated.documentId !== snapshot.documentId ||
    updated.librarySourceId !== snapshot.librarySourceId ||
    !tauMarkdownEquals(updated.content, content)
  )
    throw new Error("COMMIT_PENDING: 无法确认保存后的版本，请重读正文核实，勿自动重试");
  return { content: updated.content, revision: updated.revision };
}

export async function commitContentEdits(
  plan: ContentEditPlan,
  signal?: AbortSignal
): Promise<{
  afterHash: string;
  checkpoint: ContentEditCheckpoint;
}> {
  signal?.throwIfAborted();
  const { writeContext } = plan.snapshot;
  await assertNotCollaborating(plan.contentId, writeContext);
  const current = await readSnapshot(writeContext, plan.contentId);
  assertWritable(current);
  if (
    current.documentId !== plan.snapshot.documentId ||
    current.librarySourceId !== plan.snapshot.librarySourceId ||
    current.revision !== plan.snapshot.revision ||
    current.markdown !== plan.snapshot.markdown
  )
    conflict();
  signal?.throwIfAborted();
  const updated = await saveDocument(current, plan.nextContent, plan.nextContracts);
  const afterHash = hashContentText(
    encodeTauMarkdown(updated.content, { processor: mobileMarkdown })
  );
  const token = `undo_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const checkpoint: ContentEditCheckpoint = {
    token,
    contentId: plan.contentId,
    databaseName: plan.snapshot.databaseName,
    entity: plan.entity,
    beforeContent: current.content,
    beforeHash: current.hash,
    writeContext,
    documentId: current.documentId,
    librarySourceId: current.librarySourceId,
    afterRevision: updated.revision,
    afterHash,
    hunks: plan.hunks,
    fullSegments: plan.fullSegments,
    addedChars: plan.addedChars,
    removedChars: plan.removedChars,
    undone: false,
    createdAt: Date.now(),
  };
  checkpoints.set(token, checkpoint);
  while (checkpoints.size > CHECKPOINT_MAX) {
    const oldest = checkpoints.keys().next().value;
    if (!oldest) break;
    checkpoints.delete(oldest);
  }
  invalidateContentOwnerQueries(plan.entity);
  return { afterHash, checkpoint };
}

export async function undoContentEdit(
  token: string,
  force = false
): Promise<{ ok: true } | { ok: false; conflict?: boolean; message: string }> {
  const checkpoint = checkpoints.get(token);
  if (!checkpoint) return { ok: false, message: "撤销记录已过期，请直接打开笔记查看历史版本" };
  if (checkpoint.undone) return { ok: true };
  try {
    const { writeContext } = checkpoint;
    await assertNotCollaborating(checkpoint.contentId, writeContext);
    const current = await readSnapshot(writeContext, checkpoint.contentId);
    assertWritable(current);
    if (
      current.documentId !== checkpoint.documentId ||
      current.librarySourceId !== checkpoint.librarySourceId
    )
      return { ok: false, message: "原正文或资料库已替换，不能撤销" };
    if (current.hash !== checkpoint.afterHash || current.revision !== checkpoint.afterRevision) {
      const seen = checkpoint.confirmedConflict;
      if (!force || seen?.hash !== current.hash || seen.revision !== current.revision) {
        checkpoint.confirmedConflict = { hash: current.hash, revision: current.revision };
        return {
          ok: false,
          conflict: true,
          message: "这篇正文在改写后已有新的编辑，确认要强制还原到 AI 修改前的版本吗？",
        };
      }
    }
    await saveDocument(current, checkpoint.beforeContent, current.contracts);
    checkpoint.undone = true;
    invalidateContentOwnerQueries(checkpoint.entity);
    return { ok: true };
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error);
    return { ok: false, message: raw.replace(/^[A-Z_]+:\s*/, "") };
  }
}

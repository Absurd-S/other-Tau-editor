/**
 * 正文的 AI 元信息（主库 content_ai_meta，KL-053）：按 content_id 存一份，共用正文的投影共用。
 *
 * 只由主进程 content-ai-queue 写入，正文释放后保留，对账时清理正文已不存在的孤儿行。
 * update_time 只随生成结果变化，纯核对回执留在本机索引库。
 */

import type Database from "better-sqlite3";
import { reportStoredJsonFailure } from "../../utils/stored-json";
import { contentBlockLines } from "@/entity/text-digest";

/** 元信息写入后的写事件（经 notifyExternalWrite 补发，进脉络写事件白名单），也是渲染端的广播频道 */
export const CONTENT_AI_META_CHANGED_EVENT = "content-ai-meta:changed";

/** 元信息结构版本：加字段时升版本，低版本的行补齐 */
export const CONTENT_AI_META_SCHEMA_VER = 1;

export interface ContentAiMeta {
  /** 卡片精简标题（≤ 24 字） */
  title: string;
  /** 一句话要点（≤ 60 字） */
  summary: string;
  concepts: string[];
  claims: string[];
}

export interface ContentAiMetaRow {
  contentId: number;
  schemaVer: number;
  textDigest: string;
  meta: ContentAiMeta;
  model: string;
  createTime: number;
  updateTime: number;
}

interface RawRow {
  content_id: number;
  schema_ver: number;
  text_digest: string;
  meta: string;
  model: string;
  create_time: number;
  update_time: number;
}

const strings = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && item.trim() !== "")
    : [];

/** 解析存储的 JSON；字段缺失或类型不对时取空值，不让一行坏数据拖垮列表 */
export function parseContentAiMeta(raw: string | null | undefined): ContentAiMeta | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<Record<keyof ContentAiMeta, unknown>>;
    if (!value || typeof value !== "object") return null;
    return {
      title: typeof value.title === "string" ? value.title.trim() : "",
      summary: typeof value.summary === "string" ? value.summary.trim() : "",
      concepts: strings(value.concepts),
      claims: strings(value.claims),
    };
  } catch (error) {
    reportStoredJsonFailure("content_ai_meta.meta", error);
    return null;
  }
}

const toRow = (row: RawRow): ContentAiMetaRow => ({
  contentId: row.content_id,
  schemaVer: row.schema_ver,
  textDigest: row.text_digest,
  meta: parseContentAiMeta(row.meta) ?? { title: "", summary: "", concepts: [], claims: [] },
  model: row.model,
  createTime: row.create_time,
  updateTime: row.update_time,
});

/** IN 列表每批的正文数，低于 SQLite 变量上限 */
const BATCH = 500;

export default class ContentAiMetaTable {
  static get(db: Database.Database, contentId: number): ContentAiMetaRow | null {
    const row = db.prepare(`SELECT * FROM content_ai_meta WHERE content_id = ?`).get(contentId) as
      | RawRow
      | undefined;
    return row ? toRow(row) : null;
  }

  /** 一批正文的元信息（缺的不在结果里） */
  static getMany(db: Database.Database, contentIds: number[]): Map<number, ContentAiMetaRow> {
    const result = new Map<number, ContentAiMetaRow>();
    const ids = [...new Set(contentIds.filter(id => Number.isSafeInteger(id) && id > 0))];
    for (let start = 0; start < ids.length; start += BATCH) {
      const batch = ids.slice(start, start + BATCH);
      const rows = db
        .prepare(
          `SELECT * FROM content_ai_meta WHERE content_id IN (${batch.map(() => "?").join(",")})`
        )
        .all(...batch) as RawRow[];
      for (const row of rows) result.set(row.content_id, toRow(row));
    }
    return result;
  }

  /** 生成或重算后写入；create_time 只在首次写入时记 */
  static upsert(
    db: Database.Database,
    input: { contentId: number; textDigest: string; meta: ContentAiMeta; model: string },
    now = Date.now()
  ): void {
    db.prepare(
      `INSERT INTO content_ai_meta (content_id, schema_ver, text_digest, meta, model, create_time, update_time)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(content_id) DO UPDATE SET schema_ver = excluded.schema_ver,
         text_digest = excluded.text_digest, meta = excluded.meta, model = excluded.model,
         update_time = excluded.update_time
       WHERE content_ai_meta.schema_ver IS NOT excluded.schema_ver
          OR content_ai_meta.text_digest IS NOT excluded.text_digest
          OR content_ai_meta.meta IS NOT excluded.meta
          OR content_ai_meta.model IS NOT excluded.model`
    ).run(
      input.contentId,
      CONTENT_AI_META_SCHEMA_VER,
      input.textDigest,
      JSON.stringify(input.meta),
      input.model,
      now,
      now
    );
  }

  static orphanPage(db: Database.Database, after?: number) {
    const query = db.prepare(`SELECT content_id AS id,
      NOT EXISTS (SELECT 1 FROM content_snapshots c WHERE c.id=m.content_id) AS orphan
      FROM content_ai_meta m ${after === undefined ? "" : "WHERE content_id>?"}
      ORDER BY content_id LIMIT 128`);
    const rows = (after === undefined ? query.all() : query.all(after)) as {
      id: number;
      orphan: number;
    }[];
    return {
      ids: rows.filter(row => row.orphan).map(row => row.id),
      after: rows.length === 128 ? rows.at(-1)?.id : undefined,
    };
  }

  /** 分页观察和提交之间可能恢复正文，删前重新按键核对。 */
  static removeOrphans(db: Database.Database, ids: number[]): number {
    if (!ids.length) return 0;
    return db
      .prepare(`DELETE FROM content_ai_meta
         WHERE content_id IN (SELECT value FROM json_each(?))
         AND NOT EXISTS (SELECT 1 FROM content_snapshots c WHERE c.id = content_ai_meta.content_id)`)
      .run(JSON.stringify(ids)).changes;
  }
}

const parseJsonOrNull = (raw: string | null): unknown => {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch (error) {
    reportStoredJsonFailure("contents.content", error);
    return null;
  }
};

/**
 * 卡片标题（KL-056）：AI 标题优先，否则正文第一块的前 fallbackLength 字（fallbackLength = 0 时只给 AI 标题）。
 * 按批 LEFT JOIN 取元信息，只有缺 AI 标题的才读正文；没有标题也没有文字的不在结果里。
 */
export function contentTitles(
  db: Database.Database,
  contentIds: number[],
  fallbackLength: number
): Map<number, string> {
  const result = new Map<number, string>();
  const ids = [...new Set(contentIds.filter(id => Number.isSafeInteger(id) && id > 0))];
  const missing: number[] = [];
  const marks = (batch: number[]) => batch.map(() => "?").join(",");
  for (let start = 0; start < ids.length; start += BATCH) {
    const batch = ids.slice(start, start + BATCH);
    const rows = db
      .prepare(
        `SELECT ct.id, m.meta FROM content_snapshots ct LEFT JOIN content_ai_meta m ON m.content_id = ct.id
         WHERE ct.id IN (${marks(batch)})`
      )
      .all(...batch) as Array<{ id: number; meta: string | null }>;
    for (const row of rows) {
      const aiTitle = parseContentAiMeta(row.meta)?.title;
      if (aiTitle) result.set(row.id, aiTitle);
      else missing.push(row.id);
    }
  }
  if (fallbackLength <= 0) return result;
  for (let start = 0; start < missing.length; start += BATCH) {
    const batch = missing.slice(start, start + BATCH);
    const rows = db
      .prepare(`SELECT id, content FROM content_snapshots WHERE id IN (${marks(batch)})`)
      .all(...batch) as Array<{ id: number; content: string | null }>;
    for (const row of rows) {
      const first = contentBlockLines(parseJsonOrNull(row.content))[0];
      if (first) result.set(row.id, first.replace(/\s+/g, " ").slice(0, fallbackLength));
    }
  }
  return result;
}

/** 单份卡片正文的标题，规则同 contentTitles；都没有时为空串 */
export function contentTitle(db: Database.Database, contentId: number, fallbackLength: number) {
  return contentTitles(db, [contentId], fallbackLength).get(contentId) ?? "";
}

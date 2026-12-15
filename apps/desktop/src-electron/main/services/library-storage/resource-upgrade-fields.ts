import { basename } from "node:path";
import * as Y from "yjs";
import { collectWhiteboardDocumentResources } from "@tau/collaboration";
import { mediaSourceLocation, readResourceAliases } from "@tau/collaboration/replication";
import { mapTableResources, storedFieldModels } from "@tau/database/model";
import {
  contractResourceSpecs,
  BUILTIN_CONTENT_RESOURCES,
  contentResourceSlots,
  type ContentResourceDeclarations,
} from "@tau/db-schema/content-resources";
import type { DataContract } from "@tau/db-schema/content-contracts";
import { canonicalJson, sqlValue } from "@tau/db-schema/replication";
import type Database from "better-sqlite3";
import { ContentDocumentTable } from "../../modules/tables/content-document";
import { contentSession } from "../../modules/collaboration/content-sessions";
import { findCollaborationBinding } from "../../modules/collaboration-guard";
import { UpgradeIssue, type UpgradeFiles } from "./resource-upgrade-files";

// 只允许这些业务字段进入转换和补偿写入。派生路径、同步队列与历史状态不在扫描范围内。
export const fields = {
  web_link: ["url"],
  pdfs: ["file_path", "remote_url", "is_local"],
  ebooks: ["file_path", "remote_url", "is_local"],
  contents: ["content"],
  data_tables: ["rows"],
  whiteboard_documents: ["resources"],
  articles: ["banner_bg"],
  audio_note_sources: ["meta_info"],
  video_notes: ["meta_info", "cover_path"],
  transcriptions: ["source_path"],
  diary_entries: ["weather", "mood"],
  project: ["desc"],
  database_item: ["desc"],
  vibe_learning_project: ["desc"],
  pdf_annotations: ["notes", "area_data"],
  ebook_annotations: ["notes"],
  flashcards: ["prompt", "detail", "data"],
  vl_quiz_item: ["prompt", "detail", "data"],
  vibe_learning_resources: ["original_path", "markdown_resource", "thumbnail_resource"],
} as const;
export type UpgradeTable = keyof typeof fields;
export type Row = Record<string, unknown>;
export type Patch = Record<string, string | bigint | null>;
export function contentAvailable(db: Database.Database, id: number) {
  if (!Number.isSafeInteger(id) || contentSession(db, id) || findCollaborationBinding(db, id))
    throw new UpgradeIssue("busy");
}

const builtins: ContentResourceDeclarations = BUILTIN_CONTENT_RESOURCES;
async function document(
  nodes: unknown,
  contracts: Record<string, DataContract> | undefined,
  files: UpgradeFiles
) {
  if (!Array.isArray(nodes)) throw new UpgradeIssue("invalid");
  for (const node of nodes) {
    if (!node || typeof node !== "object") throw new UpgradeIssue("invalid");
    if (typeof node.text === "string") continue;
    const contract = node.tauContract && contracts?.[node.tauContract];
    if (node.tauContract && (!contract || contract.type !== node.type))
      throw new UpgradeIssue("invalid");
    const specs = contract
      ? contractResourceSpecs(contract)
      : Object.hasOwn(builtins, node.type)
        ? builtins[node.type]
        : undefined;
    for (const { spec, owner, field } of contentResourceSlots(node, specs)) {
      for (const key of [field, ...(spec.preview ? [spec.preview] : [])]) {
        const value = owner[key];
        if (typeof value === "string" && value) owner[key] = await files.replace(value);
      }
    }
    if (Array.isArray(node.children)) await document(node.children, contracts, files);
  }
}

export async function prepareFields(
  db: Database.Database,
  table: UpgradeTable,
  row: Row,
  files: UpgradeFiles
) {
  const patch: Patch = {};
  async function file(key: string, expected?: string) {
    const original = row[key];
    if (typeof original !== "string" || !original) return;
    const updated = await files.replace(original, expected);
    if (updated !== original) patch[key] = updated;
  }
  async function json(key: string, visit: (value: unknown) => Promise<void>) {
    const raw = row[key];
    if (typeof raw !== "string" || !raw) return;
    const value: unknown = JSON.parse(raw);
    if (value == null) return;
    const original = JSON.stringify(value);
    await visit(value);
    const next = JSON.stringify(value);
    if (next === original) return;
    if (db.prepare("SELECT json(?)").pluck().get(raw) !== original)
      throw new UpgradeIssue("invalid");
    patch[key] = next;
  }
  const metadata = (key: string) =>
    json(key, async value => {
      const location = mediaSourceLocation(value);
      if (location && location.field !== "url")
        (value as Row)[location.field] = await files.replace(location.reference);
    });
  const inline = (key: string) =>
    json(key, value => document(value, JSON.parse(String(row[key + "_contracts"] || "{}")), files));
  switch (table) {
    case "web_link":
      if (row.source_type === "local") await file("url");
      break;
    case "pdfs":
    case "ebooks": {
      const expected = typeof row.content_hash === "string" ? row.content_hash : undefined;
      if (row.is_local === 1n) await file("file_path", expected);
      // 早期上传曾把本库路径写入远程地址。只有确认原件属于本库后才切换来源。
      else if (row.is_local === 0n && !row.file_path && typeof row.remote_url === "string") {
        const reference = await files.replace(row.remote_url, expected);
        if (reference !== row.remote_url) {
          patch.file_path = reference;
          patch.is_local = 1n;
          patch.remote_url = "";
        }
      }
      break;
    }
    case "articles":
      await file("banner_bg");
      break;
    case "transcriptions":
      await file("source_path");
      break;
    case "audio_note_sources":
    case "video_notes":
      await metadata("meta_info");
      if (table === "video_notes") await file("cover_path");
      break;
    case "diary_entries":
      await metadata("weather");
      await metadata("mood");
      break;
    case "project":
    case "database_item":
    case "vibe_learning_project":
      await inline("desc");
      break;
    case "pdf_annotations":
    case "ebook_annotations":
      await json("notes", async notes => {
        if (!Array.isArray(notes)) throw new UpgradeIssue("invalid");
        for (const entry of notes) await document(entry.note, entry.contracts, files);
      });
      if (table === "pdf_annotations")
        await json("area_data", async value => {
          const area = value as Row;
          if (typeof area.captureUrl === "string")
            area.captureUrl = await files.replace(area.captureUrl);
        });
      break;
    case "flashcards":
    case "vl_quiz_item":
      await inline("prompt");
      await inline("detail");
      await json("data", async value => {
        const data = value as Row;
        for (const field of ["answerRich", "explanationRich"])
          if (data[field])
            await document(
              data[field],
              data[field + "Contracts"] as Record<string, DataContract>,
              files
            );
      });
      break;
    case "vibe_learning_resources":
      if (row.source_type !== "note" && row.source_type !== "material") await file("original_path");
      await file("markdown_resource");
      await file("thumbnail_resource");
      break;
    case "contents": {
      const stored = ContentDocumentTable.read(db, Number(row.id));
      await json("content", nodes => document(nodes, stored?.contracts, files));
      break;
    }
    case "data_tables": {
      const rows = JSON.parse(String(row.rows)),
        columns = JSON.parse(String(row.columns));
      const mapped = await mapTableResources(columns, rows, storedFieldModels, ref =>
        files.replace(ref)
      );
      if (JSON.stringify(mapped) !== JSON.stringify(rows)) {
        if (
          !db
            .prepare("SELECT 1 WHERE json(?)=? AND json(?)=?")
            .get(row.rows, JSON.stringify(rows), row.columns, JSON.stringify(columns))
        )
          throw new UpgradeIssue("invalid");
        patch.rows = JSON.stringify(mapped);
      }
      break;
    }
    case "whiteboard_documents": {
      const aliases = readResourceAliases([sqlValue(String(row.resources))]);
      const doc = new Y.Doc({ gc: false });
      try {
        Y.applyUpdate(doc, row.state as Uint8Array);
        if (doc.store.pendingDs || doc.store.pendingStructs) throw new UpgradeIssue("invalid");
        for (const value of collectWhiteboardDocumentResources(doc)) {
          if (Object.hasOwn(aliases, value)) continue;
          const reference = await files.replace(value);
          if (reference !== value)
            aliases[value] = { reference, name: basename(value), mime: "application/octet-stream" };
        }
        if (files.witnesses.length) patch.resources = canonicalJson(aliases);
      } finally {
        doc.destroy();
      }
      break;
    }
  }
  return patch;
}

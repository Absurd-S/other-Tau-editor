import Database from "better-sqlite3";
import { basename, dirname, join } from "node:path";
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import log from "electron-log";
import {
  Pdf,
  PdfFileIdentity,
  PdfAnnotation,
  PdfBookmark,
  PdfLibraryItem,
  EHighlightColor,
  PdfAnnotationType,
  CreatePdfAnnotation,
} from "@/types";
import Operation from "./operation";
import pdfIndexDBManager from "../pdf-index-db";
import ChatSessionTable from "./chat-session";
import EntityLineageTable from "./entity-lineage";
import type { SqliteRow } from "../../types/table";
import { resolveLibraryResourcePath } from "@tau/shared/resource-path";
import os from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { asynchronousDatabaseCommand } from "../database-command";
import { prepareReplicaFileInput } from "../content-runtime/file-source-input";
import { canonicalJson, sqlValue, RESOURCE_REFERENCE_PREFIX } from "@tau/db-schema/replication";
import { prepareReplicaAnnotationInput } from "../content-runtime/annotation-input";
import type { NativeScalar } from "../database-replication/driver";

const fileIdentity = (row: SqliteRow): PdfFileIdentity => ({
  filePath: typeof row.file_path === "string" ? row.file_path : "",
  isLocal: Boolean(row.is_local),
  remoteUrl: typeof row.remote_url === "string" ? row.remote_url : "",
});

export default class PdfTable {
  static getListenEvents() {
    return {
      "create-pdf": asynchronousDatabaseCommand(
        async (db: Database.Database, input: Omit<Pdf, "id" | "createTime" | "updateTime">) => {
          const pdf = structuredClone(input);
          const filePath = await prepareReplicaFileInput(
            db,
            "pdfs",
            pdf.filePath,
            undefined,
            !pdf.isLocal ? pdf.remoteUrl : ""
          );
          return db.transaction(() => this.createPdf(db, { ...pdf, filePath }))();
        }
      ),
      "get-pdf-by-id": this.getPdfById.bind(this),
      "get-pdf-list": this.getPdfList.bind(this),
      "update-pdf": asynchronousDatabaseCommand(async (db: Database.Database, input: Pdf) => {
        const pdf = structuredClone(input);
        const witness = () => {
          const row = db.prepare("SELECT * FROM pdfs WHERE id=?").safeIntegers(true).get(pdf.id) as
            | Record<string, NativeScalar>
            | undefined;
          if (!row) throw new Error("PDF 已删除，原输入保留");
          return canonicalJson(Object.entries(row).map(([key, value]) => [key, sqlValue(value)]));
        };
        const original = witness();
        const check = () => {
          if (witness() !== original) throw new Error("PDF 已变化，原输入保留，请重新读取后重试");
        };
        const filePath = await prepareReplicaFileInput(
          db,
          "pdfs",
          pdf.filePath,
          check,
          !pdf.isLocal ? pdf.remoteUrl : ""
        );
        check();
        return db.transaction(() => this.updatePdf(db, { ...pdf, filePath }))();
      }),
      "delete-pdf": asynchronousDatabaseCommand(this.removePdf.bind(this)),
      "pdf:library": this.getPdfLibrary.bind(this),
      "pdf:record-open": this.recordOpen.bind(this),
      "pdf:record-page": this.recordPage.bind(this),
      "pdf:save-thumbnail": this.saveThumbnail.bind(this),
      "add-pdf-annotation": asynchronousDatabaseCommand(
        async (db: Database.Database, input: CreatePdfAnnotation) => {
          const prepared = await prepareReplicaAnnotationInput(db, input);
          return db.transaction(() => this.addPdfAnnotation(db, prepared))();
        }
      ),
      "update-pdf-annotation": asynchronousDatabaseCommand(
        async (db: Database.Database, input: PdfAnnotation) => {
          const annotation = structuredClone(input);
          const row = () => {
            const value = db
              .prepare("SELECT * FROM pdf_annotations WHERE id=?")
              .safeIntegers(true)
              .get(annotation.id) as Record<string, NativeScalar> | undefined;
            if (!value) throw new Error("PDF 批注已删除，原输入保留");
            return canonicalJson(
              Object.entries(value).map(([key, value]) => [key, sqlValue(value)])
            );
          };
          const before = row(),
            check = () => {
              if (row() !== before) throw new Error("PDF 批注已变化，原输入保留，请重新读取后重试");
            };
          const prepared = await prepareReplicaAnnotationInput(db, annotation, check);
          check();
          return db.transaction(() => this.updatePdfAnnotation(db, prepared))();
        }
      ),
      "get-pdf-annotations": this.getPdfAnnotations.bind(this),
      "delete-pdf-annotation": this.removePdfAnnotation.bind(this),
      "add-pdf-bookmark": this.addPdfBookmark.bind(this),
      "update-pdf-bookmark": this.updatePdfBookmark.bind(this),
      "get-pdf-bookmarks": this.getPdfBookmarks.bind(this),
      "delete-pdf-bookmark": this.removePdfBookmark.bind(this),
    };
  }

  static parsePdf(pdf: SqliteRow): Pdf {
    return {
      ...pdf,
      tags: JSON.parse((pdf.tags as string) || "[]"),
      isLocal: Boolean(pdf.is_local),
      createTime: pdf.create_time as number,
      updateTime: pdf.update_time as number,
      fileName: pdf.file_name as string,
      filePath: pdf.file_path as string,
      remoteUrl: pdf.remote_url as string,
      pageCount: (pdf.page_count as number | null) ?? null,
      lastOpenTime: (pdf.last_open_time as number | null) ?? null,
      lastPage: (pdf.last_page as number | null) ?? null,
    } as Pdf;
  }

  static parsePdfAnnotation(record: SqliteRow): PdfAnnotation {
    return {
      id: record.id as number,
      annotationKey: (record.annotation_key as string | null) ?? undefined,
      createTime: record.create_time as number,
      updateTime: record.update_time as number,
      pdfId: record.pdf_id as number,
      annotation: JSON.parse(record.annotation_payload as string),
      color: (record.color as EHighlightColor | null) || undefined,
      notes: record.notes ? JSON.parse(record.notes as string) : [],
      type: (record.type as PdfAnnotationType | null) || undefined,
      areaData: record.area_data ? JSON.parse(record.area_data as string) : undefined,
    };
  }

  static parsePdfBookmark(record: SqliteRow): PdfBookmark {
    return {
      id: record.id as number,
      createTime: record.create_time as number,
      updateTime: record.update_time as number,
      pdfId: record.pdf_id as number,
      bookmark: JSON.parse(record.bookmark_payload as string),
    };
  }

  static createPdf(db: Database.Database, pdf: Omit<Pdf, "id" | "createTime" | "updateTime">): Pdf {
    const stmt = db.prepare(`
      INSERT INTO pdfs 
      (tags, is_local, category, file_name, file_path, remote_url, create_time, update_time)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const now = Date.now();
    const res = stmt.run(
      JSON.stringify(pdf.tags),
      Number(pdf.isLocal),
      pdf.category,
      pdf.fileName,
      pdf.filePath,
      pdf.remoteUrl,
      now,
      now
    );

    Operation.insertOperation(db, "pdf", "insert", res.lastInsertRowid, now);

    return this.getPdfById(db, Number(res.lastInsertRowid));
  }

  static updatePdf(db: Database.Database, pdf: Pdf): Pdf {
    const stmt = db.prepare(`
      UPDATE pdfs SET
        tags = ?,
        is_local = ?,
        category = ?,
        file_name = ?,
        file_path = ?,
        remote_url = ?,
        update_time = ?
      WHERE id = ?
    `);
    const now = Date.now();
    stmt.run(
      JSON.stringify(pdf.tags),
      Number(pdf.isLocal),
      pdf.category,
      pdf.fileName,
      pdf.filePath,
      pdf.remoteUrl,
      now,
      pdf.id
    );

    Operation.insertOperation(db, "pdf", "update", pdf.id, now);

    return this.getPdfById(db, pdf.id);
  }

  static getPdfById(db: Database.Database, id: number): Pdf {
    const stmt = db.prepare("SELECT * FROM pdfs WHERE id = ?");
    const pdf = stmt.get(id) as SqliteRow;
    return this.parsePdf(pdf);
  }

  static getPdfList(db: Database.Database): Pdf[] {
    const stmt = db.prepare("SELECT * FROM pdfs ORDER BY create_time DESC");
    const pdfs = stmt.all() as SqliteRow[];
    return pdfs.map(pdf => this.parsePdf(pdf));
  }

  /** 可重建缓存随原件来源分开，替换文件后不沿用旧封面。 */
  static getThumbnailPath(db: Database.Database, id: number, source: PdfFileIdentity): string {
    const dbName = basename(db.name).replace(/\.db$/, "");
    const version = createHash("sha256")
      .update(JSON.stringify([source.filePath ?? "", source.isLocal, source.remoteUrl ?? ""]))
      .digest("hex");
    return join(dirname(db.name), "pdf-thumbnails", dbName, `${id}-${version}.webp`);
  }

  static getPdfLibrary(db: Database.Database): PdfLibraryItem[] {
    const context = { directory: dirname(db.name), home: os.homedir(), locationId: "local" };
    const rows = db
      .prepare(
        `SELECT p.*, f.file_path AS resource_file_path,
           (SELECT COUNT(*) FROM pdf_annotations a WHERE a.pdf_id = p.id) AS annotation_count
         FROM pdfs p LEFT JOIN resource_local_files f
           ON f.blob_id=substr(p.file_path,length(:prefix)+1)
             AND substr(p.file_path,1,length(:prefix))=:prefix
         ORDER BY p.create_time DESC`
      )
      .all({ prefix: RESOURCE_REFERENCE_PREFIX }) as SqliteRow[];
    return rows.map(({ resource_file_path: managedPath, ...row }) => {
      const managed =
        typeof row.file_path === "string" && row.file_path.startsWith(RESOURCE_REFERENCE_PREFIX);
      const filePath = managed ? managedPath : row.file_path;
      const thumbnailPath = this.getThumbnailPath(db, row.id as number, fileIdentity(row));
      const thumbnailVersion = existsSync(thumbnailPath) ? statSync(thumbnailPath).mtimeMs : null;
      return {
        ...this.parsePdf(row),
        annotationCount: Number(row.annotation_count) || 0,
        thumbnailPath: thumbnailVersion === null ? null : thumbnailPath,
        thumbnailVersion,
        fileMissing:
          (managed || Boolean(row.is_local)) &&
          (!filePath || !existsSync(resolveLibraryResourcePath(filePath as string, context))),
      };
    });
  }

  // 阅读状态不是内容修改：不动 update_time（阅读器以 updateTime 作为重载键），也不记 operation
  static recordOpen(db: Database.Database, id: number): void {
    db.prepare("UPDATE pdfs SET last_open_time = ? WHERE id = ?").run(Date.now(), id);
  }

  static recordPage(db: Database.Database, id: number, page: number): void {
    db.prepare("UPDATE pdfs SET last_page = ? WHERE id = ?").run(page, id);
  }

  static saveThumbnail(
    db: Database.Database,
    id: number,
    image: Uint8Array,
    pageCount: number,
    source: PdfFileIdentity
  ): void {
    if (
      !source ||
      typeof source.filePath !== "string" ||
      typeof source.remoteUrl !== "string" ||
      typeof source.isLocal !== "boolean"
    )
      throw new Error("缩略图缺少原件来源，原PDF保留");
    const { changes } = db
      .prepare(
        "UPDATE pdfs SET page_count = ? WHERE id = ? AND COALESCE(file_path,'') = ? AND is_local = ? AND COALESCE(remote_url,'') = ?"
      )
      .run(pageCount, id, source.filePath, Number(source.isLocal), source.remoteUrl);
    if (changes === 0) return;
    const thumbnailPath = this.getThumbnailPath(db, id, source);
    mkdirSync(dirname(thumbnailPath), { recursive: true });
    writeFileSync(thumbnailPath, image);
  }

  static async removePdf(db: Database.Database, id: number): Promise<number> {
    if (db.inTransaction) throw new Error("PDF 删除准备不能持有业务事务");
    const row = () =>
      db.prepare("SELECT * FROM pdfs WHERE id=?").safeIntegers(true).get(id) as
        | Record<string, NativeScalar>
        | undefined;
    const original = row();
    if (!original) return 0;
    const thumbnailPath = this.getThumbnailPath(db, id, fileIdentity(original));
    const fingerprint = (value: Record<string, NativeScalar> | undefined) =>
      value && canonicalJson(Object.entries(value).map(([key, value]) => [key, sqlValue(value)]));
    const before = fingerprint(original);
    const removeAnnotations = db.prepare("DELETE FROM pdf_annotations WHERE pdf_id = ?");
    const removeBookmarks = db.prepare("DELETE FROM pdf_bookmarks WHERE pdf_id = ?");
    const removePdf = db.prepare("DELETE FROM pdfs WHERE id = ?");
    const changes = await ChatSessionTable.removeDomainWithOwner(db, "pdf-chat", String(id), () => {
      if (fingerprint(row()) !== before)
        throw new Error("删除准备期间 PDF 已变化，原资料保留，请重试");
      removeAnnotations.run(id);
      removeBookmarks.run(id);
      const result = removePdf.run(id);
      if (result.changes > 0) {
        EntityLineageTable.removeFromSrc(db, { kind: "pdf", id }, "discussed_in");
        Operation.insertOperation(db, "pdf", "delete", id, Date.now());
      }
      return result.changes;
    });
    if (changes > 0) {
      pdfIndexDBManager.deleteDatabase(basename(db.name), id);
      try {
        rmSync(thumbnailPath, { force: true });
      } catch (error) {
        log.error(`[PdfTable] 删除缩略图失败: id=${id}, ${error}`);
      }
    }
    return changes;
  }

  static getPdfAnnotationById(db: Database.Database, id: number): PdfAnnotation {
    const stmt = db.prepare("SELECT * FROM pdf_annotations WHERE id = ?");
    const record = stmt.get(id) as SqliteRow;
    return this.parsePdfAnnotation(record);
  }

  static addPdfAnnotation(
    db: Database.Database,
    annotation: Omit<PdfAnnotation, "id" | "createTime" | "updateTime"> & { id?: number }
  ): PdfAnnotation {
    // 撤销删除带回原 id：仍空着就沿用，被占用则分配新 id
    const reuseId =
      Number.isSafeInteger(annotation.id) &&
      (annotation.id as number) > 0 &&
      !db.prepare("SELECT 1 FROM pdf_annotations WHERE id = ?").get(annotation.id)
        ? (annotation.id as number)
        : null;
    const stmt = db.prepare(`
      INSERT INTO pdf_annotations
      (id, pdf_id, page_num, annotation_payload, color, notes, type, area_data, create_time, update_time, annotation_key)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const now = Date.now();
    const res = stmt.run(
      reuseId,
      annotation.pdfId,
      annotation.annotation.pageIndex ?? 0,
      JSON.stringify(annotation.annotation),
      annotation.color ?? null,
      JSON.stringify(annotation.notes ?? []),
      annotation.type ?? null,
      annotation.areaData ? JSON.stringify(annotation.areaData) : null,
      now,
      now,
      annotation.annotationKey ?? randomUUID()
    );

    Operation.insertOperation(db, "pdf-annotation", "insert", res.lastInsertRowid, now);

    return this.getPdfAnnotationById(db, Number(res.lastInsertRowid));
  }

  static updatePdfAnnotation(db: Database.Database, annotation: PdfAnnotation): PdfAnnotation {
    const stmt = db.prepare(`
      UPDATE pdf_annotations SET
        pdf_id = ?,
        page_num = ?,
        annotation_payload = ?,
        color = ?,
        notes = ?,
        type = ?,
        area_data = ?,
        update_time = ?
      WHERE id = ?
    `);
    const now = Date.now();
    stmt.run(
      annotation.pdfId,
      annotation.annotation.pageIndex ?? 0,
      JSON.stringify(annotation.annotation),
      annotation.color ?? null,
      JSON.stringify(annotation.notes ?? []),
      annotation.type ?? null,
      annotation.areaData ? JSON.stringify(annotation.areaData) : null,
      now,
      annotation.id
    );

    Operation.insertOperation(db, "pdf-annotation", "update", annotation.id, now);

    return this.getPdfAnnotationById(db, annotation.id);
  }

  static getPdfAnnotations(db: Database.Database, pdfId: number): PdfAnnotation[] {
    const stmt = db.prepare(
      "SELECT * FROM pdf_annotations WHERE pdf_id = ? ORDER BY create_time ASC"
    );
    const annotations = stmt.all(pdfId) as SqliteRow[];
    return annotations.map(record => this.parsePdfAnnotation(record));
  }

  static removePdfAnnotation(db: Database.Database, id: number): number {
    const stmt = db.prepare("DELETE FROM pdf_annotations WHERE id = ?");
    Operation.insertOperation(db, "pdf-annotation", "delete", id, Date.now());
    return stmt.run(id).changes;
  }

  static getPdfBookmarkById(db: Database.Database, id: number): PdfBookmark {
    const stmt = db.prepare("SELECT * FROM pdf_bookmarks WHERE id = ?");
    const record = stmt.get(id) as SqliteRow;
    return this.parsePdfBookmark(record);
  }

  static addPdfBookmark(
    db: Database.Database,
    bookmark: Omit<PdfBookmark, "id" | "createTime" | "updateTime">
  ): PdfBookmark {
    const stmt = db.prepare(`
      INSERT INTO pdf_bookmarks
      (pdf_id, bookmark_payload, create_time, update_time)
      VALUES (?, ?, ?, ?)
    `);
    const now = Date.now();
    const res = stmt.run(bookmark.pdfId, JSON.stringify(bookmark.bookmark), now, now);

    Operation.insertOperation(db, "pdf-bookmark", "insert", res.lastInsertRowid, now);

    return this.getPdfBookmarkById(db, Number(res.lastInsertRowid));
  }

  static updatePdfBookmark(db: Database.Database, bookmark: PdfBookmark): PdfBookmark {
    const stmt = db.prepare(`
      UPDATE pdf_bookmarks SET
        pdf_id = ?,
        bookmark_payload = ?,
        update_time = ?
      WHERE id = ?
    `);
    const now = Date.now();
    stmt.run(bookmark.pdfId, JSON.stringify(bookmark.bookmark), now, bookmark.id);

    Operation.insertOperation(db, "pdf-bookmark", "update", bookmark.id, now);

    return this.getPdfBookmarkById(db, bookmark.id);
  }

  static getPdfBookmarks(db: Database.Database, pdfId: number): PdfBookmark[] {
    const stmt = db.prepare(
      "SELECT * FROM pdf_bookmarks WHERE pdf_id = ? ORDER BY create_time ASC"
    );
    const bookmarks = stmt.all(pdfId) as SqliteRow[];
    return bookmarks.map(record => this.parsePdfBookmark(record));
  }

  static removePdfBookmark(db: Database.Database, id: number): number {
    const stmt = db.prepare("DELETE FROM pdf_bookmarks WHERE id = ?");
    Operation.insertOperation(db, "pdf-bookmark", "delete", id, Date.now());
    return stmt.run(id).changes;
  }
}

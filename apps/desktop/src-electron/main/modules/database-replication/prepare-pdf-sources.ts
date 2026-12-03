import type Database from "better-sqlite3";
import {
  RESOURCE_REFERENCE_PREFIX,
  resourceReferenceId,
  readSqlValue,
} from "@tau/db-schema/replication";
import { RecoveryRowStore } from "./recovery-rows";
import { prepareReplicaFileSource } from "./resource-source";
import { quoteIdentifier } from "@tau/database-replication/catalog";
import pendingBookmarks from "@tau/db-schema/src/replication/pdf-bookmarks-pending.sql?raw";
import annotationPage from "@tau/db-schema/src/replication/pdf-annotations-page.sql?raw";
import sourcePage from "@tau/db-schema/src/replication/pdf-sources-page.sql?raw";
import {
  prepareLegacyPdfAnnotation,
  type LegacyPdfAnnotation,
  type PdfAnnotationPreparation,
} from "@tau/database-replication/main/pdf-annotations";
import { setImmediate } from "node:timers/promises";

function preparationCheck(db: Database.Database, source: string, scope: () => void) {
  return () => {
    scope();
    if (!db.open) throw new Error("PDF 资源所属资料库已关闭");
    const material = db
      .prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name GLOB 'replica_*'")
      .pluck()
      .all() as string[];
    if (
      material.some(table =>
        db
          .prepare(
            `SELECT 1 FROM ${quoteIdentifier(table)}${table === "replica_install_context" ? " WHERE id<>'main' OR active<>0" : ""} LIMIT 1`
          )
          .get()
      )
    )
      throw new Error("已有复制会话需显式迁移，原 PDF 和队列保留");
    if (db.prepare("SELECT source_id FROM library_identity WHERE id=1").pluck().get() !== source)
      throw new Error("PDF 资源来源已变化，原资料保留");
  };
}

export async function prepareLegacyPdfAnnotations(
  db: Database.Database,
  input: { readonly source: string; readonly access: PdfAnnotationPreparation }
): Promise<{ prepared: number; recovered: number }> {
  if (db.inTransaction) throw new Error("PDF 批注准备不能持有业务写锁");
  const check = preparationCheck(db, input.source, input.access.check);
  const archive = new RecoveryRowStore(db, input.source, new Set(["pdf_annotations"]));
  let after: string | null = null,
    prepared = 0,
    recovered = 0;
  while (true) {
    const rows = db.transaction(() => {
      check();
      return (
        db.prepare(annotationPage).all({ after, limit: 16 }) as Omit<
          LegacyPdfAnnotation,
          "fingerprint"
        >[]
      ).map(raw => {
        const row = { ...raw };
        for (const key of ["annotationKey", "annotation", "notes", "areaData"] as const) {
          try {
            row[key] =
              raw[key] === null
                ? null
                : new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
                    raw[key] as unknown as Uint8Array
                  );
          } catch {
            row[key] = null;
            Object.assign(row, { invalid: 1 });
          }
        }
        return {
          ...row,
          fingerprint: archive.fingerprint({ table: "pdf_annotations", key: [BigInt(row.id)] }),
        };
      });
    })();
    if (!rows.length) return { prepared, recovered };
    for (const row of rows) {
      const ref = { table: "pdf_annotations", key: [BigInt(row.id)] };
      const current = () => {
        check();
        if (db.transaction(() => archive.fingerprint(ref))() !== row.fingerprint)
          throw new Error("PDF 批注准备期间原行已变化，请重新读取后重试");
      };
      const result = await prepareLegacyPdfAnnotation(row, input.source, {
        ...input.access,
        check: current,
      });
      current();
      db.transaction(() => {
        current();
        if ("value" in result) {
          const value = result.value;
          if (
            value.annotationKey === row.annotationKey &&
            value.notes === row.notes &&
            value.areaData === row.areaData
          )
            return;
          if (
            !db
              .prepare("SELECT 1 FROM pdf_annotations a JOIN pdfs p ON p.id=a.pdf_id WHERE a.id=?")
              .get(BigInt(row.id))
          )
            throw new Error("PDF 批注拥有者已变化，原行保留");
          archive.capture(ref, "legacy-pdf-annotation", `pdf_annotations:${row.id}`);
          db.prepare(
            "UPDATE pdf_annotations SET annotation_key=?,notes=?,area_data=? WHERE id=?"
          ).run(value.annotationKey, value.notes, value.areaData, BigInt(row.id));
          prepared++;
        } else {
          archive.capture(ref, result.reason, `pdf_annotations:${row.id}`);
          db.prepare("DELETE FROM pdf_annotations WHERE id=?").run(BigInt(row.id));
          recovered++;
        }
        check();
      })();
      after = row.id;
    }
    await setImmediate();
  }
}

/** 失去拥有者或已损坏的旧书签以原 SQL 行参与复制，不用猜测其原 PDF。 */
export function prepareLegacyPdfBookmarks(
  db: Database.Database,
  input: { readonly source: string; readonly check: () => void; readonly limit?: number }
): { recovered: readonly string[]; hasMore: boolean } {
  const limit = input.limit ?? 16;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 64)
    throw new Error("PDF 书签准备分页预算无效");
  if (db.inTransaction) throw new Error("PDF 书签准备不能嵌套业务事务");
  const check = preparationCheck(db, input.source, input.check);
  return db.transaction(() => {
    check();
    const rows = db
      .prepare(pendingBookmarks)
      .safeIntegers(true)
      .all(limit + 1) as { id: bigint; orphan: bigint }[];
    const archive = new RecoveryRowStore(db, input.source, new Set(["pdf_bookmarks"]));
    const recovered = rows.slice(0, limit).map(row => {
      const original = archive.capture(
        { table: "pdf_bookmarks", key: [row.id] },
        row.orphan ? "orphan-pdf-bookmark" : "invalid-pdf-bookmark",
        `pdf_bookmarks:${row.id}`
      );
      db.prepare("DELETE FROM pdf_bookmarks WHERE id=?").run(row.id);
      return original.id;
    });
    check();
    return { recovered, hasMore: rows.length > limit };
  })();
}

/** 每行的原件保全和地址替换同事务提交；资源读取失败只需沿原行重试。 */
export async function prepareLegacyPdfSources(
  db: Database.Database,
  input: Parameters<typeof prepareReplicaFileSource>[1] & {
    readonly source: string;
    readonly limit?: number;
    readonly after?: string;
  }
): Promise<{
  prepared: readonly { id: string; reference: string; original: string }[];
  hasMore: boolean;
  after?: string;
}> {
  const limit = input.limit ?? 16;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 64)
    throw new Error("PDF 资源准备分页预算无效");
  if (input.after !== undefined) readSqlValue({ kind: "integer", value: input.after });
  if (db.inTransaction) throw new Error("PDF 资源准备不能持有业务写锁");
  const check = preparationCheck(db, input.source, input.check);
  check();
  const archive = new RecoveryRowStore(db, input.source, new Set(["pdfs"]));
  const rows = db.transaction(() => {
    check();
    return (
      db.prepare(sourcePage).all({ after: input.after ?? null, limit: limit + 1 }) as {
        id: string;
        reference: Buffer;
        invalid: number;
      }[]
    ).map(row => ({
      ...row,
      fingerprint: archive.fingerprint({ table: "pdfs", key: [BigInt(row.id)] }),
    }));
  })();
  const prepared: { id: string; reference: string; original: string }[] = [];
  for (const row of rows.slice(0, limit)) {
    check();
    let source: string;
    try {
      if (row.invalid) throw new Error("storage class");
      source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(row.reference);
    } catch {
      throw new Error("旧 PDF 来源文本损坏，原行和文件保留");
    }
    if (source.startsWith(RESOURCE_REFERENCE_PREFIX)) {
      if (!db.prepare("SELECT 1 FROM resource_blobs WHERE id=?").get(resourceReferenceId(source)))
        throw new Error("PDF 资源清单缺失，原引用保留");
      continue;
    }
    const ref = { table: "pdfs", key: [BigInt(row.id)] };
    const fingerprint = () => db.transaction(() => archive.fingerprint(ref))();
    const current = () => {
      check();
      if (fingerprint() !== row.fingerprint)
        throw new Error("PDF 资源准备期间原行已变化，请重新读取后重试");
    };
    const reference = await prepareReplicaFileSource(source, { ...input, check: current });
    current();
    const original = db.transaction(() => {
      current();
      const record = archive.capture(ref, "legacy-pdf-source", `pdfs:${row.id}`);
      db.prepare("UPDATE pdfs SET file_path=? WHERE id=?").run(reference, BigInt(row.id));
      return record.id;
    })();
    prepared.push({ id: String(row.id), reference, original });
  }
  const hasMore = rows.length > limit;
  return { prepared, hasMore, ...(hasMore ? { after: rows[limit - 1].id } : {}) };
}

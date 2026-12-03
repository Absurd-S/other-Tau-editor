import type Database from "better-sqlite3";
import { RESOURCE_REFERENCE_PREFIX, resourceReferenceId } from "@tau/db-schema/replication";
import { RecoveryRowStore } from "./recovery-rows";
import { prepareReplicaFileSource } from "./resource-source";
import { quoteIdentifier } from "@tau/database-replication/catalog";
import pendingBookmarks from "@tau/db-schema/src/replication/pdf-bookmarks-pending.sql?raw";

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
  }
): Promise<{
  prepared: readonly { id: string; reference: string; original: string }[];
  hasMore: boolean;
}> {
  const limit = input.limit ?? 16;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 64)
    throw new Error("PDF 资源准备分页预算无效");
  if (db.inTransaction) throw new Error("PDF 资源准备不能持有业务写锁");
  const check = preparationCheck(db, input.source, input.check);
  check();
  const archive = new RecoveryRowStore(db, input.source, new Set(["pdfs"]));
  const rows = db
    .prepare("SELECT id,file_path,remote_url,is_local FROM pdfs ORDER BY id")
    .safeIntegers(true)
    .iterate() as IterableIterator<{
    id: bigint;
    file_path: string | null;
    remote_url: string | null;
    is_local: bigint;
  }>;
  const pending: {
    id: bigint;
    file_path: string | null;
    remote_url: string | null;
    is_local: bigint;
  }[] = [];
  for (const row of rows) {
    if (row.file_path?.startsWith(RESOURCE_REFERENCE_PREFIX)) {
      if (
        !db
          .prepare("SELECT 1 FROM resource_blobs WHERE id=?")
          .get(resourceReferenceId(row.file_path))
      )
        throw new Error("PDF 资源清单缺失，原引用保留");
    } else pending.push(row);
    if (pending.length > limit) break;
  }
  const prepared: { id: string; reference: string; original: string }[] = [];
  for (const row of pending.slice(0, limit)) {
    check();
    const ref = { table: "pdfs", key: [row.id] };
    const fingerprint = () => db.transaction(() => archive.fingerprint(ref))();
    const { before, value } = db.transaction(() => ({
      before: archive.fingerprint(ref),
      value: db
        .prepare("SELECT file_path,remote_url,is_local FROM pdfs WHERE id=?")
        .safeIntegers(true)
        .get(row.id) as typeof row,
    }))();
    const current = () => {
      check();
      if (fingerprint() !== before) throw new Error("PDF 资源准备期间原行已变化，请重新读取后重试");
    };
    const reference = await prepareReplicaFileSource(
      value.file_path || (value.is_local === 0n ? value.remote_url : "") || "",
      { ...input, check: current }
    );
    current();
    const original = db.transaction(() => {
      current();
      const record = archive.capture(ref, "legacy-pdf-source", `pdfs:${row.id}`);
      db.prepare("UPDATE pdfs SET file_path=? WHERE id=?").run(reference, row.id);
      return record.id;
    })();
    prepared.push({ id: String(row.id), reference, original });
  }
  return { prepared, hasMore: pending.length > limit };
}

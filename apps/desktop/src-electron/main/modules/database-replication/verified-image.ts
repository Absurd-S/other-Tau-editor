import type Database from "better-sqlite3";
import type { ReplicaImageEvidence } from "@tau/database-replication/driver";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { App } from "electron";

export type VerificationHost = Pick<App, "getPath">;

// 核验语义或摘要格式与旧回执不兼容时递增。
const VERIFICATION_VERSION = 3;
const chunkSize = 1024 * 1024;

const eventSchemas = new WeakMap<Database.Database, { schema: string; sql: string }>();

function temporarySchema(db: Database.Database): string {
  return JSON.stringify(
    db
      // 提交后回调队列不参与事实写入。只略过完整匹配的私有定义及其自动索引。
      .prepare(`SELECT type,name,tbl_name,sql FROM temp.sqlite_schema WHERE NOT (
        tbl_name='tau_commit_effects' AND (
          (type='table' AND name='tau_commit_effects' AND sql IS 'CREATE TABLE tau_commit_effects(token TEXT PRIMARY KEY NOT NULL)') OR
          (type='index' AND name='sqlite_autoindex_tau_commit_effects_1' AND sql IS NULL)
        )
      ) ORDER BY type,name`)
      .raw()
      .all()
  );
}

// 只认可从空临时库安装的本机事件队列，不能按名称放行同名表或触发器。
export function installEventSchema(db: Database.Database, sql: string): void {
  const empty = temporarySchema(db) === "[]";
  db.exec(sql);
  if (empty) eventSchemas.set(db, { schema: temporarySchema(db), sql });
}

/** 只转交本机安装过且未被替换的声明，不执行从库文件读到的 SQL。 */
export function replicaEventSchema(db: Database.Database) {
  const registered = eventSchemas.get(db);
  if (temporarySchema(db) !== (registered?.schema ?? "[]")) return;
  return registered?.sql ?? "";
}

// 摘要只留在本机应用目录，不能由外来的资料库自行提供核验依据。
export function prepareReplicaImage(
  app: VerificationHost,
  db: Database.Database,
  scope: string,
  context: string,
  operation: "read" | "save",
  evidence?: ReplicaImageEvidence
) {
  const skip = (reason: NonNullable<ReplicaImageEvidence["skipReason"]>) => {
    if (evidence) evidence.skipReason = reason;
    return undefined;
  };
  if (db.memory || !db.name) return skip("receipt-unavailable");
  const schema = temporarySchema(db);
  if (schema !== (eventSchemas.get(db)?.schema ?? "[]")) return skip("receipt-temporary-schema");
  const folder = join(app.getPath("userData"), "replica-verification");
  const file = join(folder, createHash("sha256").update(scope).digest("hex"));
  let previous: unknown;
  if (operation === "read") {
    try {
      previous = JSON.parse(readFileSync(file, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return skip("receipt-miss");
      if (error instanceof SyntaxError) return skip("receipt-rejected");
      throw error;
    }
  }
  if (
    operation === "read" &&
    (!Array.isArray(previous) ||
      ![2, 3, 4].includes(previous.length) ||
      (previous.length > 2 && typeof previous[2] !== "string" && previous[2] !== null) ||
      (previous.length === 4 && !Array.isArray(previous[3])) ||
      typeof previous[0] !== "string" ||
      !previous[0] ||
      typeof previous[1] !== "string")
  )
    return skip("receipt-rejected");
  // 用回执原日期核对摘要，日期本身损坏也不能跳过刷新。
  const savedDay: string = Array.isArray(previous) ? previous[0] : context;
  const tail: string | undefined = Array.isArray(previous)
    ? (previous[2] ?? undefined)
    : evidence?.tail;
  const reads: unknown = Array.isArray(previous) ? previous[3] : evidence?.admissionReads;
  const includeReads =
    Array.isArray(reads) && Buffer.byteLength(JSON.stringify(reads)) <= 256 * 1024;
  if (Array.isArray(previous) && previous.length === 4 && !includeReads)
    return skip("receipt-rejected");
  const pages = Number(db.pragma("main.page_count", { simple: true }));
  const pageSize = Number(db.pragma("main.page_size", { simple: true }));
  if (pages * pageSize < chunkSize) return skip("receipt-small-database");
  let header = JSON.stringify([
    VERIFICATION_VERSION,
    scope,
    savedDay,
    new Date().getTimezoneOffset(),
    schema,
  ]);
  if (tail !== undefined) header += JSON.stringify(["publication-tail", tail]);
  if (includeReads) header += JSON.stringify(["admission-reads", reads]);

  return {
    header,
    pages,
    pageSize,
    finish(digest: string): boolean | "day-changed" {
      if (temporarySchema(db) !== schema) {
        skip("receipt-temporary-schema");
        return false;
      }
      if (Array.isArray(previous)) {
        if (previous[1] !== digest) return false;
        if (evidence) {
          evidence.tail = tail;
          evidence.previousDay = savedDay;
          evidence.admissionReads = reads;
        }
        return savedDay === context ? true : "day-changed";
      }
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      const temp = join(folder, randomUUID());
      try {
        writeFileSync(
          temp,
          JSON.stringify(
            includeReads
              ? [context, digest, tail ?? null, reads]
              : tail === undefined
                ? [context, digest]
                : [context, digest, tail]
          ),
          { flag: "wx", mode: 0o600 }
        );
        renameSync(temp, file);
      } finally {
        rmSync(temp, { force: true });
      }
      return true;
    },
  };
}

export function replicaImageDigest(
  input: { header: string; pages: number; pageSize: number },
  readPages: (buffer: Buffer, firstPage: number) => void
) {
  const { header, pages, pageSize } = input;
  const hash = createHash("sha256").update(header);
  const buffer = Buffer.allocUnsafe(chunkSize);
  const batch = chunkSize / pageSize;
  for (let first = 1; first <= pages; first += batch) {
    const chunk = buffer.subarray(0, Math.min(batch, pages - first + 1) * pageSize);
    readPages(chunk, first);
    hash.update(chunk);
  }
  return hash.digest("hex");
}

export function verifiedReplicaImage(
  app: VerificationHost,
  db: Database.Database,
  scope: string,
  context: string,
  operation: "read" | "save",
  readPages: (buffer: Buffer, firstPage: number) => void,
  evidence?: ReplicaImageEvidence
): boolean | "day-changed" {
  if (db.memory || !db.name) return false;
  if (!db.inTransaction)
    return db.transaction(() =>
      verifiedReplicaImage(app, db, scope, context, operation, readPages, evidence)
    )();
  try {
    const plan = prepareReplicaImage(app, db, scope, context, operation, evidence);
    return plan ? plan.finish(replicaImageDigest(plan, readPages)) : false;
  } catch (error) {
    if (operation === "save") throw error;
    return false;
  }
}

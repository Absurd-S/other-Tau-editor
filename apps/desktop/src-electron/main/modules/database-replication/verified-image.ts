import type Database from "better-sqlite3";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { App } from "electron";

export type VerificationHost = Pick<App, "getPath">;

// 核验语义或摘要格式与旧回执不兼容时递增。
const VERIFICATION_VERSION = 3;

const eventSchemas = new WeakMap<Database.Database, string>();

function temporarySchema(db: Database.Database): string {
  return JSON.stringify(
    db
      .prepare("SELECT type,name,tbl_name,sql FROM temp.sqlite_schema ORDER BY type,name")
      .raw()
      .all()
  );
}

// 只认可从空临时库安装的本机事件队列，不能按名称放行同名表或触发器。
export function installEventSchema(db: Database.Database, sql: string): void {
  const empty = temporarySchema(db) === "[]";
  db.exec(sql);
  if (empty) eventSchemas.set(db, temporarySchema(db));
}

// 摘要只留在本机应用目录，不能由外来的资料库自行提供核验依据。
export function verifiedReplicaImage(
  app: VerificationHost,
  db: Database.Database,
  scope: string,
  context: string,
  operation: "read" | "save",
  readPages: (buffer: Buffer, firstPage: number) => void,
  evidence?: { tail?: string }
): boolean | "day-changed" {
  if (db.memory || !db.name) return false;
  if (!db.inTransaction)
    return db.transaction(() =>
      verifiedReplicaImage(app, db, scope, context, operation, readPages, evidence)
    )();
  try {
    const schema = temporarySchema(db);
    if (schema !== (eventSchemas.get(db) ?? "[]")) return false;
    const folder = join(app.getPath("userData"), "replica-verification");
    const file = join(folder, createHash("sha256").update(scope).digest("hex"));
    const previous: unknown =
      operation === "read" ? JSON.parse(readFileSync(file, "utf8")) : undefined;
    if (
      operation === "read" &&
      (!Array.isArray(previous) ||
        (previous.length !== 2 && (previous.length !== 3 || typeof previous[2] !== "string")) ||
        typeof previous[0] !== "string" ||
        !previous[0] ||
        typeof previous[1] !== "string")
    )
      return false;
    // 用回执原日期核对摘要，日期本身损坏也不能跳过刷新。
    const savedDay: string = Array.isArray(previous) ? previous[0] : context;
    const tail: string | undefined = Array.isArray(previous) ? previous[2] : evidence?.tail;
    const pages = Number(db.pragma("main.page_count", { simple: true }));
    const pageSize = Number(db.pragma("main.page_size", { simple: true }));
    const chunkSize = 1024 * 1024;
    if (pages * pageSize < chunkSize) return false;
    const hash = createHash("sha256").update(
      JSON.stringify([
        VERIFICATION_VERSION,
        scope,
        savedDay,
        new Date().getTimezoneOffset(),
        schema,
      ])
    );
    if (tail !== undefined) hash.update(JSON.stringify(["publication-tail", tail]));
    const buffer = Buffer.allocUnsafe(chunkSize);
    const batch = chunkSize / pageSize;
    for (let first = 1; first <= pages; first += batch) {
      const chunk = buffer.subarray(0, Math.min(batch, pages - first + 1) * pageSize);
      readPages(chunk, first);
      hash.update(chunk);
    }
    const digest = hash.digest("hex");
    if (Array.isArray(previous)) {
      if (previous[1] !== digest) return false;
      if (evidence) evidence.tail = tail;
      return savedDay === context ? true : "day-changed";
    }
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const temp = join(folder, randomUUID());
    try {
      writeFileSync(
        temp,
        JSON.stringify(tail === undefined ? [context, digest] : [context, digest, tail]),
        { flag: "wx", mode: 0o600 }
      );
      renameSync(temp, file);
    } finally {
      rmSync(temp, { force: true });
    }
    return true;
  } catch (error) {
    if (operation === "save") throw error;
    return false;
  }
}

import type Database from "better-sqlite3";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { App } from "electron";

export type VerificationHost = Pick<App, "getPath" | "getVersion">;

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
  readPages: (buffer: Buffer, firstPage: number) => void
): boolean {
  if (db.memory || !db.name) return false;
  if (!db.inTransaction)
    return db.transaction((): boolean =>
      verifiedReplicaImage(app, db, scope, context, operation, readPages)
    )();
  try {
    const schema = temporarySchema(db);
    if (schema !== (eventSchemas.get(db) ?? "[]")) return false;
    const folder = join(app.getPath("userData"), "replica-verification");
    const file = join(folder, createHash("sha256").update(scope).digest("hex"));
    const previous = operation === "read" ? readFileSync(file, "utf8") : undefined;
    const pages = Number(db.pragma("main.page_count", { simple: true }));
    const pageSize = Number(db.pragma("main.page_size", { simple: true }));
    const chunkSize = 1024 * 1024;
    if (pages * pageSize < chunkSize) return false;
    const hash = createHash("sha256").update(
      JSON.stringify([1, app.getVersion(), scope, context, new Date().getTimezoneOffset(), schema])
    );
    const buffer = Buffer.allocUnsafe(chunkSize);
    const batch = chunkSize / pageSize;
    for (let first = 1; first <= pages; first += batch) {
      const chunk = buffer.subarray(0, Math.min(batch, pages - first + 1) * pageSize);
      readPages(chunk, first);
      hash.update(chunk);
    }
    const digest = hash.digest("hex");
    if (operation === "read") return previous === digest;
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const temp = join(folder, randomUUID());
    try {
      writeFileSync(temp, digest, { flag: "wx", mode: 0o600 });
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

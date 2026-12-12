import type Database from "better-sqlite3";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { App } from "electron";

export type VerificationHost = Pick<App, "getPath" | "getVersion">;

// 摘要只留在本机应用目录，不能由外来的资料库自行提供核验依据。
export function verifiedReplicaImage(
  app: VerificationHost,
  db: Database.Database,
  scope: string,
  context: string,
  operation: "read" | "save"
): boolean {
  if (db.memory || !db.name) return false;
  try {
    const folder = join(app.getPath("userData"), "replica-verification");
    const file = join(folder, createHash("sha256").update(scope).digest("hex"));
    const pages = Number(db.pragma("page_count", { simple: true }));
    const size = pages * Number(db.pragma("page_size", { simple: true }));
    if (size > 256 * 1024 * 1024 || size < 1024 * 1024) return false;
    const previous = operation === "read" ? readFileSync(file, "utf8") : undefined;
    const digest = createHash("sha256")
      .update(JSON.stringify([1, app.getVersion(), scope, context, new Date().getTimezoneOffset()]))
      .update(db.serialize())
      .digest("hex");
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

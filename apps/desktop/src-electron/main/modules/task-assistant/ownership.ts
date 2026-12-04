import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { mainReplicaMaterial } from "@tau/database-replication/main/registration";

const key = "assistant_execution_origin";
export function readAssistantOrigin(db: Database.Database): string | undefined {
  return db.prepare("SELECT value FROM schema_meta WHERE key=?").pluck().get(key) as
    | string
    | undefined;
}

export function prepareAssistantOrigin(db: Database.Database, expected?: string): string {
  const origin = expected ?? readAssistantOrigin(db) ?? randomUUID();
  if (
    !origin ||
    origin.startsWith("legacy:") ||
    Array.from(origin).some(character => character.charCodeAt(0) < 32)
  )
    throw new Error("助理执行来源无效");
  if (readAssistantOrigin(db) !== origin)
    db.prepare(
      "INSERT INTO schema_meta(key,value,updated_at)VALUES(?,?,?) ON CONFLICT(key)DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at"
    ).run(key, origin, Date.now());
  if (!mainReplicaMaterial(db))
    db.prepare(
      "UPDATE task_assistant_operation SET execution_origin=? WHERE execution_origin=''"
    ).run(`legacy:${origin}`);
  return origin;
}

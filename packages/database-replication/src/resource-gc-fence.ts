import type Database from "better-sqlite3";
import held from "@tau/db-schema/schema/replica-resource-gc-held.sql?raw";

export const replicaResourceGcHeldSql = held.trim();
export function readReplicaResourceCollectionHeld(
  rows: readonly Record<string, unknown>[]
): boolean {
  const value = rows[0]?.held;
  if (rows.length !== 1 || ![0, 1, 0n, 1n].includes(value as number | bigint))
    throw new Error("REPLICA_RESOURCE_GC_INVALID: 本机参与状态回执无效");
  return value === 1 || value === 1n;
}
export function replicaResourceCollectionHeld(db: Database.Database): boolean {
  return Boolean(db.prepare(replicaResourceGcHeldSql).pluck().get());
}

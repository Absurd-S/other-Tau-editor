import type Database from "better-sqlite3";
import held from "@tau/db-schema/schema/replica-resource-gc-held.sql?raw";
import { decodeReplicaResourceGcMark } from "./resource-gc-lifecycle";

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
export interface ReplicaLocalResourceGcPlan {
  readonly id: string;
  readonly bytes: Uint8Array;
  readonly phase?: "observed" | "held" | "released";
}
export function replicaLocalResourceGcPlanSql(after = ""): string {
  if (after && !/^[a-f0-9]{64}$/.test(after))
    throw new Error("REPLICA_RESOURCE_GC_INVALID: 本机计划游标无效");
  return `SELECT lower(hex(f.plan_hash)) AS id,f.plan AS bytes,COALESCE(r.phase,'held') AS phase FROM replica_resource_gc_fences f LEFT JOIN replica_resource_gc_releases r USING(plan_hash) WHERE f.plan_hash>x'${after}' ORDER BY f.plan_hash LIMIT 1`;
}
export function readReplicaLocalResourceGcPlan(
  rows: readonly Record<string, unknown>[],
  scope: { source: string; epoch: string }
): ReplicaLocalResourceGcPlan | undefined {
  if (!rows.length) return;
  const row = rows[0];
  if (rows.length !== 1 || !row || typeof row.id !== "string" || !(row.bytes instanceof Uint8Array))
    throw new Error("REPLICA_RESOURCE_GC_INVALID: 本机退役见证无效");
  decodeReplicaResourceGcMark(row.bytes, { ...scope, id: row.id });
  if (row.phase !== undefined && !["observed", "held", "released"].includes(row.phase as string))
    throw new Error("REPLICA_RESOURCE_GC_INVALID: 本机阶段见证无效");
  return {
    id: row.id,
    bytes: row.bytes,
    ...(row.phase === undefined ? {} : { phase: row.phase as ReplicaLocalResourceGcPlan["phase"] }),
  };
}
export function* replicaLocalResourceGcPlans(
  db: Database.Database,
  scope: { source: string; epoch: string }
): Generator<ReplicaLocalResourceGcPlan> {
  let after = "";
  for (;;) {
    const value = readReplicaLocalResourceGcPlan(
      db.prepare(replicaLocalResourceGcPlanSql(after)).all() as Record<string, unknown>[],
      scope
    );
    if (!value) return;
    if (value.id <= after) throw new Error("REPLICA_RESOURCE_GC_INVALID: 本机计划游标未前进");
    after = value.id;
    yield value;
  }
}
export async function* replicaLocalResourceGcPlanPages(
  query: (sql: string) => Promise<Record<string, unknown>[]>,
  scope: { source: string; epoch: string }
): AsyncGenerator<ReplicaLocalResourceGcPlan> {
  let after = "";
  for (;;) {
    const value = readReplicaLocalResourceGcPlan(
      await query(replicaLocalResourceGcPlanSql(after)),
      scope
    );
    if (!value) return;
    if (value.id <= after) throw new Error("REPLICA_RESOURCE_GC_INVALID: 本机计划游标未前进");
    after = value.id;
    yield value;
  }
}

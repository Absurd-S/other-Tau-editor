import type Database from "better-sqlite3";
import held from "@tau/db-schema/schema/replica-resource-gc-held.sql?raw";
import { decodeReplicaResourceGcMark } from "./resource-gc-lifecycle";
import { decodeReplicaFactGcMark } from "./fact-gc-mark";
import { isReplicaBytes, Buffer, decodeUtf8 } from "./bytes";
import type { ReplicaStore } from "./store";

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
export function readReplicaLocalCollectionGcPlan(
  rows: readonly Record<string, unknown>[],
  scope: { source: string; epoch: string }
): (ReplicaLocalResourceGcPlan & { readonly kind: "resource" | "fact" }) | undefined {
  if (!rows.length) return;
  const row = rows[0];
  if (
    rows.length !== 1 ||
    !row ||
    typeof row.id !== "string" ||
    !isReplicaBytes(row.bytes) ||
    !row.bytes.length ||
    row.bytes.length > 1024 * 1024
  )
    throw new Error("REPLICA_RESOURCE_GC_INVALID: 本机退役见证无效");
  let format: unknown;
  try {
    format = JSON.parse(decodeUtf8(row.bytes))?.format;
  } catch {
    throw new Error("REPLICA_RESOURCE_GC_INVALID: 本机参与材料编码损坏，原件保留");
  }
  if (format === "tau-replica-fact-gc")
    decodeReplicaFactGcMark(row.bytes, { ...scope, id: row.id });
  else decodeReplicaResourceGcMark(row.bytes, { ...scope, id: row.id });
  if (row.phase !== undefined && !["observed", "held", "released"].includes(row.phase as string))
    throw new Error("REPLICA_RESOURCE_GC_INVALID: 本机阶段见证无效");
  return {
    id: row.id,
    bytes: row.bytes,
    kind: format === "tau-replica-fact-gc" ? ("fact" as const) : ("resource" as const),
    ...(row.phase === undefined ? {} : { phase: row.phase as ReplicaLocalResourceGcPlan["phase"] }),
  };
}
export function* replicaLocalCollectionGcPlans(
  db: Database.Database,
  scope: { source: string; epoch: string }
): Generator<ReplicaLocalResourceGcPlan & { readonly kind: "resource" | "fact" }> {
  let after = "";
  for (;;) {
    const value = readReplicaLocalCollectionGcPlan(
      db.prepare(replicaLocalResourceGcPlanSql(after)).all() as Record<string, unknown>[],
      scope
    );
    if (!value) return;
    if (value.id <= after) throw new Error("REPLICA_RESOURCE_GC_INVALID: 本机计划游标未前进");
    after = value.id;
    yield value;
  }
}
export async function* replicaLocalCollectionGcPlanPages(
  query: (sql: string) => Promise<Record<string, unknown>[]>,
  scope: { source: string; epoch: string }
): AsyncGenerator<ReplicaLocalResourceGcPlan & { readonly kind: "resource" | "fact" }> {
  let after = "";
  for (;;) {
    const value = readReplicaLocalCollectionGcPlan(
      await query(replicaLocalResourceGcPlanSql(after)),
      scope
    );
    if (!value) return;
    if (value.id <= after) throw new Error("REPLICA_RESOURCE_GC_INVALID: 本机计划游标未前进");
    after = value.id;
    yield value;
  }
}

export function* replicaLocalResourceGcPlans(
  db: Database.Database,
  scope: { source: string; epoch: string }
): Generator<ReplicaLocalResourceGcPlan> {
  for (const { kind, ...plan } of replicaLocalCollectionGcPlans(db, scope))
    if (kind === "resource") yield plan;
}

export function replicaCollectionGcPhase(
  store: ReplicaStore,
  id: string
): "absent" | "observed" | "held" | "released" {
  const row = store.driver.db
    .prepare(
      "SELECT f.plan AS bytes,COALESCE(r.phase,'held') AS phase FROM replica_resource_gc_fences f LEFT JOIN replica_resource_gc_releases r USING(plan_hash) WHERE f.plan_hash=?"
    )
    .get(Buffer.from(id, "hex")) as { bytes: Uint8Array; phase: string } | undefined;
  if (!row) return "absent";
  const saved = readReplicaLocalCollectionGcPlan([{ id, ...row }], store.configuration);
  if (!saved?.phase) throw new Error("REPLICA_RESOURCE_GC_INVALID: 本机参与阶段丢失");
  return saved.phase;
}

/** 两类处理器共享耐久参与状态；对象含义与释放前提由各自核验器确定。 */
export function transitionReplicaCollectionGc(
  store: ReplicaStore,
  request: { readonly plan: Uint8Array; readonly action: "remember" | "hold" | "release" },
  inspection: { readonly id: string; readonly phase: "absent" | "observed" | "held" | "released" },
  stamp: string
) {
  const { db } = store.driver,
    key = Buffer.from(inspection.id, "hex");
  return db
    .transaction(() => {
      if (store.driver.stamp() !== stamp) return { applied: false as const };
      if (inspection.phase === "absent") {
        db.prepare("INSERT INTO replica_resource_gc_fences VALUES(?,?)").run(
          key,
          Buffer.from(request.plan)
        );
        if (request.action === "remember")
          db.prepare("INSERT INTO replica_resource_gc_releases VALUES(?,'observed')").run(key);
      } else if (request.action === "hold" && inspection.phase === "observed") {
        db.prepare("DELETE FROM replica_resource_gc_releases WHERE plan_hash=?").run(key);
      } else if (request.action === "release") {
        db.prepare(
          "INSERT INTO replica_resource_gc_releases VALUES(?,'released') ON CONFLICT(plan_hash) DO UPDATE SET phase='released' WHERE phase<>'released'"
        ).run(key);
      }
      const phase = replicaCollectionGcPhase(store, inspection.id);
      if (phase === "absent") throw new Error("REPLICA_RESOURCE_GC_INVALID: 参与状态未保存");
      return { applied: true as const, phase, held: store.resourceCollectionHeld() };
    })
    .immediate();
}
export async function* replicaLocalResourceGcPlanPages(
  query: (sql: string) => Promise<Record<string, unknown>[]>,
  scope: { source: string; epoch: string }
): AsyncGenerator<ReplicaLocalResourceGcPlan> {
  for await (const { kind, ...plan } of replicaLocalCollectionGcPlanPages(query, scope))
    if (kind === "resource") yield plan;
}

export function* replicaLocalFactGcPlans(
  db: Database.Database,
  scope: { source: string; epoch: string }
): Generator<ReplicaLocalResourceGcPlan> {
  for (const { kind, ...plan } of replicaLocalCollectionGcPlans(db, scope))
    if (kind === "fact") yield plan;
}
export async function* replicaLocalFactGcPlanPages(
  query: (sql: string) => Promise<Record<string, unknown>[]>,
  scope: { source: string; epoch: string }
): AsyncGenerator<ReplicaLocalResourceGcPlan> {
  for await (const { kind, ...plan } of replicaLocalCollectionGcPlanPages(query, scope))
    if (kind === "fact") yield plan;
}

import type Database from "better-sqlite3";
import type { ReplicationProfile } from "@tau/db-schema/replication";
import type { ReplicaProjector } from "../projections";

export function tableReplicaProjection(
  db: Database.Database,
  profile: ReplicationProfile
): ReplicaProjector {
  const table = profile.tables.find(table => table.name === "data_table_queries");
  if (!table) throw new Error("表格查询投影缺少查询事实");
  const definition = table.columns.findIndex(column => column.name === "definition"),
    revision = table.columns.findIndex(column => column.name === "revision"),
    key = table.columns.findIndex(column => column.name === "table_id");
  const advance = db.prepare("UPDATE data_table_queries SET revision=revision+1 WHERE table_id=?");
  return {
    localInputs: [],
    tables: [table.name],
    apply(changes) {
      let updated = false;
      for (const row of changes ?? [])
        if (
          row.table === table.name &&
          row.operation === "update" &&
          row.newValues[definition] !== undefined &&
          row.newValues[revision] === undefined
        ) {
          const id = row.newValues[key] ?? row.oldValues[key];
          if (typeof id !== "number" && typeof id !== "bigint")
            throw new Error("查询定义投影缺少本机地址");
          updated = Boolean(advance.run(id).changes) || updated;
        }
      return updated ? [table.name] : [];
    },
  };
}

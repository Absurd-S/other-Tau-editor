import type { TableDefinition } from "@tau/db-schema/replication";
import { canonicalJson, canonicalReplicationTable } from "@tau/db-schema/replication";
import type { ReplicaDriver, NativeScalar } from "../driver";
import { quoteIdentifier, readReplicationCatalog } from "../catalog";
import { replicaMaterialExists } from "../replica-material";
import { RecoveryRowStore } from "../recovery-rows";

/** 首次启用前按当前SQL准备物理结构；旧列只在原行留底后退役。 */
export function prepareLegacySchema(
  driver: ReplicaDriver,
  input: {
    readonly source: string;
    readonly schema: string;
    readonly tables: readonly string[];
    readonly check: () => void;
  }
): Readonly<Record<string, number>> {
  const db = driver.db;
  let cookie = db.pragma("schema_version", { simple: true });
  const check = () => {
    input.check();
    if (db.pragma("schema_version", { simple: true }) !== cookie)
      throw new Error("REPLICA_PROFILE_CHANGED: 准备期间资料库结构已变化，原材料保留");
  };
  const execute = (sql: string) => {
    db.exec(sql);
    cookie = db.pragma("schema_version", { simple: true });
  };
  const expected = driver.fork();
  let catalog: readonly TableDefinition[];
  try {
    expected.db.exec(input.schema);
    catalog = readReplicationCatalog(expected.db);
  } finally {
    expected.close();
  }
  check();
  return db
    .transaction(() => {
      check();
      if (replicaMaterialExists(db))
        throw new Error("REPLICA_LEGACY_SCHEMA_ACTIVE: 已有复制材料须显式迁移，原结构与队列保留");
      const current = readReplicationCatalog(db);
      const scope = new Set(input.tables);
      const names = catalog.map(table => table.name);
      const changes = current.flatMap(table => {
        const target = catalog.find(item => item.name === table.name);
        if (!scope.has(table.name) || !target) return [];
        const before = canonicalReplicationTable(table, names);
        const after = canonicalReplicationTable(target, names);
        const columns = table.columns.filter(
          column => !target.columns.some(item => item.name === column.name)
        );
        const objects = (["indexes", "triggers"] as const).flatMap(kind => {
          const old = before[kind],
            next = after[kind];
          return table[kind]
            .filter(object => {
              const previous = old.find(item => item.name === object.name);
              const desired = next.find(item => item.name === object.name);
              return canonicalJson(previous ?? null) !== canonicalJson(desired ?? null);
            })
            .map(object => ({ kind, name: object.name }));
        });
        const create = (["indexes", "triggers"] as const).flatMap(kind =>
          target[kind]
            .filter(object => {
              const previous = before[kind].find(item => item.name === object.name);
              const desired = after[kind].find(item => item.name === object.name);
              return canonicalJson(previous ?? null) !== canonicalJson(desired ?? null);
            })
            .map(object => ({ kind, ...object }))
        );
        return columns.length || objects.length || create.length
          ? [{ table, columns, objects, create }]
          : [];
      });
      const originals = new RecoveryRowStore(
        db,
        input.source,
        new Set(changes.filter(change => change.columns.length).map(change => change.table.name))
      );
      const preserved: Record<string, number> = {};
      for (const { table, columns } of changes) {
        if (!columns.length) continue;
        const keys = table.columns
          .filter(column => column.primaryKey > 0)
          .sort((a, b) => a.primaryKey - b.primaryKey)
          .map(column => column.name);
        if (!keys.length)
          throw new Error("REPLICA_LEGACY_SCHEMA_KEY: 旧列原行缺少稳定主键，原材料保留");
        if (
          db
            .prepare(
              `SELECT 1 FROM ${quoteIdentifier(table.name)} WHERE ${keys.map(key => `${quoteIdentifier(key)} IS NULL`).join(" OR ")} LIMIT 1`
            )
            .get()
        )
          throw new Error("REPLICA_LEGACY_SCHEMA_KEY: 旧列原行主键为空，原材料保留");
        let after: readonly NativeScalar[] | undefined;
        const selected = keys.map(quoteIdentifier).join(",");
        while (true) {
          const rows = db
            .prepare(
              `SELECT ${selected} FROM ${quoteIdentifier(table.name)} ${after ? `WHERE (${selected})>(${keys.map(() => "?").join(",")})` : ""} ORDER BY ${selected} LIMIT 64`
            )
            .safeIntegers(true)
            .raw()
            .all(...(after ?? [])) as NativeScalar[][];
          for (const key of rows) {
            check();
            const saved = originals.capture(
              { table: table.name, key },
              "legacy-schema-columns",
              table.name
            );
            if (saved.created) preserved[table.name] = (preserved[table.name] ?? 0) + 1;
          }
          if (rows.length < 64) break;
          after = rows.at(-1);
        }
      }
      const remove = new Map(
        changes
          .flatMap(change => change.objects)
          .map(object => [`${object.kind}:${object.name}`, object])
      );
      for (const object of changes.flatMap(change => change.create))
        if (
          db
            .prepare("SELECT 1 FROM sqlite_schema WHERE type=? AND name=?")
            .get(object.kind === "indexes" ? "index" : "trigger", object.name)
        )
          remove.set(`${object.kind}:${object.name}`, object);
      for (const object of remove.values())
        execute(
          `DROP ${object.kind === "indexes" ? "INDEX" : "TRIGGER"} ${quoteIdentifier(object.name)}`
        );
      for (const { table, columns, create } of changes) {
        check();
        for (const column of columns)
          execute(
            `ALTER TABLE ${quoteIdentifier(table.name)} DROP COLUMN ${quoteIdentifier(column.name)}`
          );
        for (const object of create) execute(object.sql);
      }
      check();
      return preserved;
    })
    .immediate();
}

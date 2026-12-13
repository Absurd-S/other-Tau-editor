import {
  canonicalJson,
  sqlValue,
  visitJsonReferences,
  type ReplicationProfile,
} from "@tau/db-schema/replication";
import { quoteIdentifier } from "./catalog";
import type { NativeScalar, ReplicaDriver } from "./driver";
import { RecoveryRowStore } from "./recovery-rows";
import { preserveLegacyMutation } from "./legacy-references";

export interface LegacyCollection {
  readonly table: string;
  readonly column: string;
  readonly cursor?: string;
}

/** 旧根数组按声明弱引用准备；未变化条目和未知属性均原样保留。 */
export function prepareLegacyCollections(
  driver: ReplicaDriver,
  input: {
    readonly source: string;
    readonly profile: ReplicationProfile;
    readonly collections: readonly LegacyCollection[];
    readonly check: () => void;
  }
) {
  const db = driver.db,
    tables = input.profile.tables.map(table => table.name);
  const originals = new RecoveryRowStore(db, input.source, new Set(tables));
  const summary: Record<
    string,
    { preserved: number; removedEntries: number; removedRows: number }
  > = {};
  for (const collection of input.collections) {
    const table = input.profile.tables.find(table => table.name === collection.table);
    const field = table?.fields.find(
      field => field.columns.length === 1 && field.columns[0] === collection.column
    );
    if (
      !table ||
      !field?.jsonReferences?.length ||
      field.jsonReferences.some(ref => ref.required !== false || ref.path[0] !== "*")
    )
      throw new Error("REPLICA_LEGACY_SCOPE: 旧集合需要根数组弱引用声明");
    if (collection.cursor && !table.columns.some(column => column.name === collection.cursor))
      throw new Error("REPLICA_LEGACY_SCOPE: 旧集合游标未声明");
    const keys = table.primaryKey.map(quoteIdentifier),
      quoted = quoteIdentifier(table.name);
    const where = keys.map(key => `${key} IS ?`).join(" AND ");
    const rows = db
      .prepare(`SELECT ${keys.join(",")} FROM ${quoted}`)
      .safeIntegers(true)
      .all() as Record<string, NativeScalar>[];
    for (const row of rows) {
      input.check();
      const result = db
        .transaction(() => {
          input.check();
          const key = table.primaryKey.map(column => row[column]!);
          const current = db
            .prepare(
              `SELECT ${quoteIdentifier(collection.column)} AS items${collection.cursor ? `,${quoteIdentifier(collection.cursor)} AS cursor` : ""} FROM ${quoted} WHERE ${where}`
            )
            .safeIntegers(true)
            .get(...key) as { items: string; cursor?: bigint } | undefined;
          if (!current) return;
          const items: unknown = JSON.parse(current.items);
          if (!Array.isArray(items))
            throw new Error("REPLICA_LEGACY_MATERIAL: 旧集合不是数组，原行保留");
          const cursor = current.cursor === undefined ? 0 : Number(current.cursor);
          if (!Number.isSafeInteger(cursor) || cursor < 0)
            throw new Error("REPLICA_LEGACY_MATERIAL: 旧集合游标无效，原行保留");
          const definitions = field.jsonReferences!.map(ref => ({
            ...ref,
            path: ref.path.slice(1),
          }));
          const kept = items.flatMap((item, index) => {
            let missing = false;
            visitJsonReferences(sqlValue(JSON.stringify(item)), definitions, (id, reference) => {
              const target = input.profile.tables.find(
                table => table.name === reference.targetTable
              );
              if (!target || target.primaryKey.length !== 1)
                throw new Error("REPLICA_LEGACY_SCOPE: 旧集合目标必须是单列事实键");
              if (
                !db
                  .prepare(
                    `SELECT 1 FROM ${quoteIdentifier(target.name)} WHERE ${quoteIdentifier(target.primaryKey[0]!)} IS ?`
                  )
                  .get(id)
              )
                missing = true;
            });
            return missing ? [] : [{ item, index }];
          });
          const removed = items.length - kept.length;
          let preserved = 0;
          const component = canonicalJson([table.name, key.map(sqlValue)]);
          // 业务可写入合法空集合，只有清理失联项或修复越界游标时才需保全原行。
          const removeRow = !kept.length && (removed > 0 || cursor > 0);
          if (removed || removeRow) {
            const writes = preserveLegacyMutation(
              driver,
              {
                tables,
                originals,
                reason: "legacy-missing-reference",
                component,
                check: input.check,
              },
              () => {
                input.check();
                if (removeRow) db.prepare(`DELETE FROM ${quoted} WHERE ${where}`).run(...key);
                else
                  db.prepare(
                    `UPDATE ${quoted} SET ${quoteIdentifier(collection.column)}=?${collection.cursor ? `,${quoteIdentifier(collection.cursor)}=?` : ""} WHERE ${where}`
                  ).run(
                    JSON.stringify(kept.map(({ item }) => item)),
                    ...(collection.cursor
                      ? [kept.filter(({ index }) => index < cursor).length]
                      : []),
                    ...key
                  );
              }
            );
            preserved = writes.reduce((sum, row) => sum + row.preserved, 0);
          }
          input.check();
          return { preserved, removedEntries: removed, removedRows: removeRow ? 1 : 0 };
        })
        .immediate();
      if (result) {
        const counts = (summary[table.name] ??= {
          preserved: 0,
          removedEntries: 0,
          removedRows: 0,
        });
        counts.preserved += result.preserved;
        counts.removedEntries += result.removedEntries;
        counts.removedRows += result.removedRows;
      }
    }
  }
  return { tables: summary };
}

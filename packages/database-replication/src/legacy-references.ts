import type { ReplicaLocalScope } from "@tau/db-schema/replication";
import {
  canonicalJson,
  sqlValue,
  type ReplicationField,
  type ReplicationProfile,
  type ReplicaCodecs,
} from "@tau/db-schema/replication";
import { RecoveryRowStore, type RecoveryRowReference } from "./recovery-rows";
import { bindValue } from "./physical";
import { quoteIdentifier, readReplicationCatalog } from "./catalog";
import type { CapturedRow, NativeScalar, ReplicaDriver } from "./driver";
import { LocalRows } from "./local-rows";

type Reference = NonNullable<ReplicationField["reference"]>;
export interface LegacyReferenceRule {
  readonly table: string;
  readonly columns: readonly string[];
  readonly reference: Reference;
}
export interface LegacyOrphan extends RecoveryRowReference {
  readonly rule: LegacyReferenceRule;
  readonly target: string;
  readonly kind?: string;
  readonly targetValues: readonly NativeScalar[];
}
export interface LegacyReferenceSummary {
  readonly tables: Readonly<
    Record<string, { preserved: number; removed: number; recoverable: number }>
  >;
}

export function preserveLegacyMutation(
  driver: ReplicaDriver,
  input: {
    readonly tables: readonly string[];
    readonly originals: RecoveryRowStore;
    readonly reason: string;
    readonly component: string;
    readonly check: () => void;
  },
  apply: () => void
) {
  const db = driver.db;
  if (!db.inTransaction) throw new Error("旧资料处置必须与原行保全同事务");
  let changes: readonly CapturedRow[];
  driver.start(input.tables);
  db.exec("SAVEPOINT tau_legacy_reference_preview");
  try {
    apply();
    changes = driver.inspect(driver.take());
  } finally {
    db.exec("ROLLBACK TO tau_legacy_reference_preview; RELEASE tau_legacy_reference_preview");
    driver.stop();
  }
  const records = changes.flatMap(row => {
    if (row.operation === "insert") return [];
    input.check();
    const columns = db.prepare(`PRAGMA table_info(${quoteIdentifier(row.table)})`).all() as {
      name: string;
      pk: number | bigint;
    }[];
    if (columns.length !== row.primaryKey.length)
      throw new Error("REPLICA_LEGACY_SCOPE: 原生捕获列与原表不符");
    const key = columns
      .map((column, index) => ({ column, index }))
      .filter(({ column }) => Number(column.pk) > 0)
      .sort((a, b) => Number(a.column.pk) - Number(b.column.pk))
      .map(({ index }) => {
        const value = row.oldValues[index];
        if (!row.primaryKey[index] || value === undefined)
          throw new Error("REPLICA_LEGACY_SCOPE: 原生捕获缺少原主键");
        return value;
      });
    const result = input.originals.capture(
      { table: row.table, key },
      input.reason,
      input.component
    );
    return [
      {
        table: row.table,
        preserved: result.created ? 1 : 0,
        removed: row.operation === "delete" ? 1 : 0,
        recoverable: 0,
      },
    ];
  });
  driver.runVerified(changes, input.tables, apply);
  input.check();
  return records;
}

/** 只用于首次基线前；可恢复目标由存储拥有者准备，不能将其误当作孤儿删除。 */
export function prepareLegacyReferences(
  driver: ReplicaDriver,
  input: {
    readonly source: string;
    readonly profile: ReplicationProfile;
    readonly codecs?: ReplicaCodecs;
    readonly localScope?: ReplicaLocalScope;
    readonly additional?: readonly LegacyReferenceRule[];
    readonly recoverable: (orphan: LegacyOrphan) => boolean;
    readonly check: () => void;
  }
): LegacyReferenceSummary {
  const db = driver.db;
  const local = new LocalRows(db, input.profile, input.codecs ?? {}, undefined, {
    ...input.localScope,
  });
  const catalog = new Map(readReplicationCatalog(db).map(table => [table.name, table]));
  const rules: LegacyReferenceRule[] = input.profile.tables.flatMap(table =>
    table.fields.flatMap(field =>
      field.reference && field.reference.required !== false
        ? [{ table: table.name, columns: field.columns, reference: field.reference }]
        : []
    )
  );
  rules.push(...(input.additional ?? []));
  const tables = new Set([
    ...input.profile.tables.map(table => table.name),
    ...(input.additional ?? []).map(rule => rule.table),
  ]);
  const originals = new RecoveryRowStore(db, input.source, tables);
  const summary: Record<string, { preserved: number; removed: number; recoverable: number }> = {};
  const tableSummary = (name: string) =>
    (summary[name] ??= { preserved: 0, removed: 0, recoverable: 0 });
  const primary = (name: string): readonly string[] => {
    const table = catalog.get(name);
    if (!table) throw new Error("REPLICA_LEGACY_SCOPE: 原行不在已声明事实范围");
    return table.columns
      .filter(column => column.primaryKey > 0)
      .sort((a, b) => a.primaryKey - b.primaryKey)
      .map(column => column.name);
  };
  const rawKey = (name: string, row: Readonly<Record<string, NativeScalar>>) =>
    primary(name).map(column => row[column]!);
  const identity = (ref: RecoveryRowReference) => canonicalJson([ref.table, ref.key.map(sqlValue)]);
  const binding = (values: readonly NativeScalar[]) =>
    values.map(value => bindValue(sqlValue(value)));
  const whereKey = (name: string) =>
    primary(name)
      .map(column => `${quoteIdentifier(column)} IS ?`)
      .join(" AND ");
  const read = (ref: RecoveryRowReference) => {
    const columns = new Set(primary(ref.table));
    for (const rule of rules) {
      if (rule.table === ref.table) rule.columns.forEach(column => columns.add(column));
      if (
        Object.values(rule.reference.variants ?? { default: rule.reference.table }).includes(
          ref.table
        )
      )
        rule.reference.columns.forEach(column => columns.add(column));
    }
    return db
      .prepare(
        `SELECT ${[...columns].map(quoteIdentifier).join(",")} FROM ${quoteIdentifier(ref.table)} WHERE ${whereKey(ref.table)}`
      )
      .safeIntegers(true)
      .get(...binding(ref.key)) as Record<string, NativeScalar> | undefined;
  };
  const present = (rule: LegacyReferenceRule) => {
    const clauses = rule.columns.map(column => `child.${quoteIdentifier(column)} IS NOT NULL`);
    const values: ReturnType<typeof bindValue>[] = [];
    for (const empty of rule.reference.emptyValues ?? []) {
      clauses.push(
        `NOT(${rule.columns
          .map((column, index) => {
            const value = empty[index];
            if (!value) throw new Error("REPLICA_LEGACY_SCOPE: 空引用列数不符");
            values.push(bindValue(value));
            return `child.${quoteIdentifier(column)} IS ?`;
          })
          .join(" AND ")})`
      );
    }
    return { clauses, values };
  };
  const variants = (
    rule: LegacyReferenceRule
  ): readonly (readonly [string | undefined, string])[] =>
    rule.reference.variants
      ? Object.entries(rule.reference.variants).filter(
          (entry): entry is [string, string] => entry[1] !== null
        )
      : [[undefined, rule.reference.table]];
  const missing = (rule: LegacyReferenceRule, target: string, kind?: string) => {
    const { clauses, values } = present(rule);
    if (kind !== undefined && rule.reference.discriminator) {
      clauses.push(`child.${quoteIdentifier(rule.reference.discriminator)} IS ?`);
      values.push(kind);
    }
    const match = rule.reference.columns.map((column, index) => {
      const source = rule.columns[index];
      if (!source) throw new Error("REPLICA_LEGACY_SCOPE: 原行引用列缺失");
      return `parent.${quoteIdentifier(column)} IS child.${quoteIdentifier(source)}`;
    });
    return {
      condition: `${clauses.join(" AND ")} AND NOT EXISTS(SELECT 1 FROM ${quoteIdentifier(target)} parent WHERE ${match.join(" AND ")})`,
      values,
    };
  };
  const guarded = new Set<string>();
  const remove = (seed: LegacyOrphan) =>
    db
      .transaction(() => {
        input.check();
        if (
          db
            .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='replica_state'")
            .get() &&
          db.prepare("SELECT 1 FROM replica_state LIMIT 1").get()
        )
          throw new Error("REPLICA_LEGACY_ACTIVE: 已有复制会话不能重做首次准备");
        const absent = missing(seed.rule, seed.target, seed.kind);
        const selected = (condition: string) =>
          db
            .prepare(
              `SELECT 1 FROM ${quoteIdentifier(seed.table)} child WHERE ${condition} AND ${whereKey(seed.table)}`
            )
            .get(...absent.values, ...binding(seed.key));
        if (!selected(absent.condition)) return [];
        const current = read(seed);
        if (!current) return [];
        const table = input.profile.tables.find(table => table.name === seed.table);
        const localRow =
          table && local.tables.has(table.name) ? local.read(table, seed.key) : undefined;
        if (table && localRow && local.isLocal(table, localRow)) return [];
        if (
          input.recoverable({
            ...seed,
            targetValues: seed.rule.columns.map(column => current[column]!),
          })
        ) {
          const key = identity(seed),
            count = guarded.has(key) ? 0 : 1;
          guarded.add(key);
          return [{ table: seed.table, preserved: 0, removed: 0, recoverable: count }];
        }
        const pending: RecoveryRowReference[] = [seed];
        const planned = new Map<string, RecoveryRowReference>();
        for (let cursor = 0; cursor < pending.length; cursor++) {
          input.check();
          const ref = pending[cursor]!;
          const key = identity(ref);
          if (planned.has(key)) continue;
          const parent = read(ref);
          if (!parent) continue;
          planned.set(key, ref);
          for (const rule of rules) {
            for (const [kind, target] of variants(rule)) {
              if (target !== ref.table) continue;
              const { clauses, values } = present(rule);
              if (kind !== undefined && rule.reference.discriminator) {
                clauses.push(`child.${quoteIdentifier(rule.reference.discriminator)} IS ?`);
                values.push(kind);
              }
              rule.columns.forEach((column, index) => {
                const targetColumn = rule.reference.columns[index];
                if (!targetColumn) throw new Error("REPLICA_LEGACY_SCOPE: 目标引用列缺失");
                clauses.push(`child.${quoteIdentifier(column)} IS ?`);
                values.push(bindValue(sqlValue(parent[targetColumn] ?? null)));
              });
              const children = db
                .prepare(
                  `SELECT child.* FROM ${quoteIdentifier(rule.table)} child WHERE ${clauses.join(" AND ")}`
                )
                .safeIntegers(true)
                .iterate(...values) as Iterable<Record<string, NativeScalar>>;
              for (const child of children)
                pending.push({ table: rule.table, key: rawKey(rule.table, child) });
            }
          }
        }
        db.pragma("defer_foreign_keys=ON");
        const apply = () => {
          for (const ref of [...planned.values()].reverse()) {
            input.check();
            db.prepare(
              `DELETE FROM ${quoteIdentifier(ref.table)} WHERE ${whereKey(ref.table)}`
            ).run(...binding(ref.key));
          }
        };
        return preserveLegacyMutation(
          driver,
          {
            tables: [...tables],
            originals,
            reason: "legacy-missing-reference",
            component: identity(seed),
            check: input.check,
          },
          apply
        );
      })
      .immediate();

  for (const rule of rules) {
    primary(rule.table);
    for (const [kind, target] of variants(rule)) {
      if (!catalog.has(target)) throw new Error("REPLICA_LEGACY_SCOPE: 必需目标未纳入声明");
      const absent = missing(rule, target, kind);
      const selected = [...new Set([...primary(rule.table), ...rule.columns])]
        .map(column => `child.${quoteIdentifier(column)}`)
        .join(",");
      const rows = db
        .prepare(
          `SELECT ${selected} FROM ${quoteIdentifier(rule.table)} child WHERE ${absent.condition}`
        )
        .safeIntegers(true)
        .all(...absent.values) as Record<string, NativeScalar>[];
      for (const row of rows) {
        input.check();
        const orphan: LegacyOrphan = {
          table: rule.table,
          key: rawKey(rule.table, row),
          rule,
          target,
          kind,
          targetValues: rule.columns.map(column => row[column]!),
        };
        if (!read(orphan)) continue;
        for (const result of remove(orphan)) {
          const table = tableSummary(result.table);
          table.preserved += result.preserved;
          table.removed += result.removed;
          table.recoverable += result.recoverable;
        }
      }
    }
  }
  return { tables: summary };
}

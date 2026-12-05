import type Database from "better-sqlite3";
import {
  canonicalJson,
  isEmptyReplicationReference,
  sqlValue,
  type ReplicaCodecs,
  type ReplicationProfile,
  type ReplicationTable,
} from "@tau/db-schema/replication";
import { quoteIdentifier } from "./catalog";
import type { CapturedRow, NativeScalar } from "./driver";
import { bindValue, localKey } from "./physical";
import { RecoveryRowStore } from "./recovery-rows";
import type { ReplicaDriver } from "./driver";

type SqlRow = Readonly<Record<string, NativeScalar>>;

/** 存储类型决定本机原材料边界，必需引用者沿共同目录继承该边界。 */
export class LocalRows {
  readonly tables = new Set<string>();
  readonly #local = new Set<string>();
  constructor(
    private readonly db: Database.Database,
    private readonly profile: ReplicationProfile,
    private readonly codecs: ReplicaCodecs,
    private readonly before?: ReadonlyMap<string, SqlRow | undefined>
  ) {
    for (const table of profile.tables)
      if (table.fields.some(field => field.codec && codecs[field.codec]?.localSql))
        this.tables.add(table.name);
    let previous: number;
    do {
      previous = this.tables.size;
      for (const table of profile.tables)
        if (
          table.fields.some(
            field =>
              field.reference?.required !== false &&
              field.reference &&
              [field.reference.table, ...Object.values(field.reference.variants ?? {})].some(
                target => target !== null && this.tables.has(target)
              )
          )
        )
          this.tables.add(table.name);
    } while (previous !== this.tables.size);
  }
  row(table: ReplicationTable, values: readonly NativeScalar[]): SqlRow {
    return Object.fromEntries(table.columns.map((column, index) => [column.name, values[index]!]));
  }
  read(table: ReplicationTable, key: readonly NativeScalar[]): SqlRow | undefined {
    const id = localKey(table.name, key.map(sqlValue));
    if (this.before?.has(id)) return this.before.get(id);
    return this.db
      .prepare(
        `SELECT * FROM ${quoteIdentifier(table.name)} WHERE ${table.primaryKey.map(column => `${quoteIdentifier(column)} IS ?`).join(" AND ")}`
      )
      .safeIntegers(true)
      .get(...key) as SqlRow | undefined;
  }
  isLocal(table: ReplicationTable, row: SqlRow, visiting = new Set<string>()): boolean {
    if (!this.tables.has(table.name)) return false;
    const key = localKey(
      table.name,
      table.primaryKey.map(column => sqlValue(row[column]!))
    );
    if (this.#local.has(key)) return true;
    if (visiting.has(key)) return false;
    const path = new Set(visiting).add(key);
    const values = Object.fromEntries(
      Object.entries(row).map(([column, value]) => [column, sqlValue(value)])
    );
    for (const field of table.fields) {
      if (
        field.codec &&
        this.codecs[field.codec]?.localSql?.(
          field.columns.map(column => values[column]!),
          values
        )
      ) {
        this.#local.add(key);
        return true;
      }
      const reference = field.reference;
      if (!reference || reference.required === false) continue;
      const columns = field.columns.map(column => values[column]!);
      if (isEmptyReplicationReference(field, columns)) continue;
      let targetName: string | null = reference.table;
      if (reference.discriminator) {
        const discriminator = values[reference.discriminator];
        if (discriminator?.kind !== "text") continue;
        targetName = reference.variants?.[discriminator.value] ?? null;
      }
      const target = this.profile.tables.find(item => item.name === targetName);
      if (!target || !this.tables.has(target.name)) continue;
      const found = this.db
        .prepare(
          `SELECT * FROM ${quoteIdentifier(target.name)} WHERE ${reference.columns.map(column => `${quoteIdentifier(column)} IS ?`).join(" AND ")}`
        )
        .safeIntegers(true)
        .get(...columns.map(bindValue)) as SqlRow | undefined;
      const original = found
        ? this.read(
            target,
            target.primaryKey.map(column => found[column]!)
          )
        : canonicalJson(reference.columns) === canonicalJson(target.primaryKey)
          ? this.read(target, columns.map(bindValue))
          : undefined;
      if (original && this.isLocal(target, original, path)) {
        this.#local.add(key);
        return true;
      }
    }
    return false;
  }
}

export function preserveLocalRows(
  driver: ReplicaDriver,
  input: {
    readonly source: string;
    readonly profile: ReplicationProfile;
    readonly codecs: ReplicaCodecs;
    readonly check: () => void;
  }
): Readonly<Record<string, number>> {
  const db = driver.db;
  return db
    .transaction(() => {
      if (
        db
          .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='replica_state'")
          .get() &&
        db.prepare("SELECT 1 FROM replica_state LIMIT 1").get()
      )
        throw new Error("REPLICA_LOCAL_SCOPE: 本机原材料须在首次基线前确认");
      const scope = new LocalRows(db, input.profile, input.codecs);
      const originals = new RecoveryRowStore(db, input.source, scope.tables, "local");
      const preserved: Record<string, number> = {};
      for (const table of input.profile.tables) {
        if (!scope.tables.has(table.name)) continue;
        let after: readonly NativeScalar[] | undefined;
        const keys = table.primaryKey.map(quoteIdentifier).join(",");
        while (true) {
          const page = db
            .prepare(
              `SELECT * FROM ${quoteIdentifier(table.name)} ${after ? `WHERE (${keys})>(${table.primaryKey.map(() => "?").join(",")})` : ""} ORDER BY ${keys} LIMIT 64`
            )
            .safeIntegers(true)
            .all(...(after ?? [])) as SqlRow[];
          for (const row of page) {
            input.check();
            if (!scope.isLocal(table, row)) continue;
            const packet = originals.capture(
              { table: table.name, key: table.primaryKey.map(column => row[column]!) },
              "local-storage-undeclared",
              table.name
            );
            if (packet.created) preserved[table.name] = (preserved[table.name] ?? 0) + 1;
          }
          if (page.length < 64) break;
          after = table.primaryKey.map(column => page[page.length - 1]![column]!);
        }
      }
      input.check();
      return preserved;
    })
    .immediate();
}

export function scopeCapturedRows(
  db: Database.Database,
  profile: ReplicationProfile,
  codecs: ReplicaCodecs,
  changes: readonly CapturedRow[],
  bound: (table: string, key: readonly NativeScalar[]) => boolean
): readonly CapturedRow[] {
  const after = new LocalRows(db, profile, codecs);
  if (!after.tables.size) return changes;
  const originals = new Map<string, SqlRow | undefined>();
  for (const change of changes) {
    if (!after.tables.has(change.table)) continue;
    const table = profile.tables.find(table => table.name === change.table)!;
    const key = table.primaryKey.map(column => {
      const index = table.columns.findIndex(item => item.name === column);
      return (change.operation === "insert" ? change.newValues[index] : change.oldValues[index])!;
    });
    const current = after.read(table, key);
    originals.set(
      localKey(table.name, key.map(sqlValue)),
      change.operation === "insert"
        ? undefined
        : Object.fromEntries(
            table.columns.map((column, index) => [
              column.name,
              change.oldValues[index] === undefined
                ? (current?.[column.name] ?? null)
                : change.oldValues[index]!,
            ])
          )
    );
  }
  const before = new LocalRows(db, profile, codecs, originals);
  const included = new Set<string>();
  const result: CapturedRow[] = [];
  let promoted = false;
  const insert = (table: ReplicationTable, row: SqlRow): CapturedRow => ({
    table: table.name,
    operation: "insert",
    indirect: false,
    primaryKey: table.columns.map(column => column.primaryKey > 0),
    oldValues: table.columns.map(() => undefined),
    newValues: table.columns.map(column => row[column.name]!),
  });
  for (const change of changes) {
    if (!after.tables.has(change.table)) {
      result.push(change);
      continue;
    }
    const table = profile.tables.find(table => table.name === change.table)!;
    const key = table.primaryKey.map(column => {
      const index = table.columns.findIndex(item => item.name === column);
      return (change.operation === "insert" ? change.newValues[index] : change.oldValues[index])!;
    });
    const id = localKey(table.name, key.map(sqlValue));
    const old = originals.get(id),
      current = after.read(table, key);
    const wasLocal = old !== undefined && before.isLocal(table, old);
    const local = current !== undefined && after.isLocal(table, current);
    if (local || (change.operation === "delete" && wasLocal)) {
      if (bound(table.name, key))
        throw new Error("REPLICA_LOCAL_SCOPE: 既有事实不能退回未声明的本机材料");
      continue;
    }
    included.add(id);
    if (wasLocal && current) {
      if (bound(table.name, key)) throw new Error("REPLICA_LOCAL_SCOPE: 本机材料已有事实映射");
      result.push(insert(table, current));
      promoted = true;
    } else result.push(change);
  }
  if (promoted)
    for (const table of profile.tables) {
      if (!after.tables.has(table.name)) continue;
      for (const row of db
        .prepare(`SELECT * FROM ${quoteIdentifier(table.name)}`)
        .safeIntegers(true)
        .iterate() as Iterable<SqlRow>) {
        const key = table.primaryKey.map(column => row[column]!);
        const id = localKey(table.name, key.map(sqlValue));
        if (included.has(id) || bound(table.name, key) || after.isLocal(table, row)) continue;
        const original = before.read(table, key);
        if (original && before.isLocal(table, original)) result.push(insert(table, row));
      }
    }
  return result;
}

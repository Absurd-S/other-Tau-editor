import type Database from "better-sqlite3";
import {
  canonicalJson,
  isEmptyReplicationReference,
  sqlValue,
  selectSqlReferenceTarget,
  visitJsonReferences,
  referenceKey,
  type ReplicaCodecs,
  type ReplicationProfile,
  type ReplicationTable,
} from "@tau/db-schema/replication";
import { quoteIdentifier } from "./catalog";
import type { CapturedRow, NativeScalar } from "./driver";
import { bindValue, localKey } from "./physical";
import { RecoveryRowStore } from "./recovery-rows";
import { storedKeyCandidates } from "./stored-values";
import type { ReplicaDriver } from "./driver";

type SqlRow = Readonly<Record<string, NativeScalar>>;
export interface LocalRowsOptions {
  readonly ownedTables?: readonly string[];
  readonly adoptedDatabase?: Database.Database;
  readonly global?: (table: string, key: readonly NativeScalar[]) => boolean;
}

/** 存储类型决定本机原材料边界，引用者不能暴露尚未发布的目标身份。 */
export class LocalRows {
  readonly tables = new Set<string>();
  readonly #local = new Set<string>();
  readonly #localTables = new Set<string>();
  readonly #directTables = new Set<string>();
  readonly #global = new Set<string>();
  readonly #owned: ReadonlySet<string>;
  readonly #adopted:
    | { readonly identity: Database.Statement; readonly row: Database.Statement }
    | undefined;
  constructor(
    private readonly db: Database.Database,
    private readonly profile: ReplicationProfile,
    private readonly codecs: ReplicaCodecs,
    private readonly before?: ReadonlyMap<string, SqlRow | undefined>,
    private readonly options: LocalRowsOptions = {}
  ) {
    this.#owned = new Set(options.ownedTables ?? []);
    const adopted = options.adoptedDatabase ?? db;
    this.#adopted = adopted
      .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='replica_identity'")
      .get()
      ? {
          identity: adopted.prepare(
            "SELECT global_key,birth FROM replica_identity WHERE table_name=? AND local_key=?"
          ),
          row: adopted.prepare("SELECT 1 FROM replica_rows WHERE row_key=?"),
        }
      : undefined;
    for (const table of profile.tables)
      if (table.fields.some(field => field.codec && codecs[field.codec]?.localSql)) {
        this.tables.add(table.name);
        this.#directTables.add(table.name);
      }
    if (this.tables.size) for (const name of this.#owned) this.tables.add(name);
    let previous: number;
    do {
      previous = this.tables.size;
      for (const table of profile.tables)
        if (
          table.fields.some(field =>
            [
              ...(field.reference
                ? [field.reference.table, ...Object.values(field.reference.variants ?? {})]
                : []),
              ...(field.jsonReferences ?? []).flatMap(ref => [
                ref.targetTable,
                ...Object.values(ref.variants ?? {}),
              ]),
            ].some(target => target !== null && this.tables.has(target))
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
  isKnownLocal(table: ReplicationTable, values: readonly NativeScalar[]): boolean {
    return (
      this.#localTables.has(table.name) &&
      this.#local.has(
        localKey(
          table.name,
          table.primaryKey.map(column =>
            sqlValue(values[table.columns.findIndex(item => item.name === column)]!)
          )
        )
      )
    );
  }
  private matching(
    table: ReplicationTable,
    columns: readonly string[],
    values: readonly NativeScalar[]
  ): SqlRow[] {
    const result = new Map<string, SqlRow>();
    const add = (row: SqlRow | undefined) => {
      if (
        !row ||
        canonicalJson(columns.map(column => sqlValue(row[column]!))) !==
          canonicalJson(values.map(sqlValue))
      )
        return;
      result.set(
        localKey(
          table.name,
          table.primaryKey.map(column => sqlValue(row[column]!))
        ),
        row
      );
    };
    for (const row of this.db
      .prepare(
        `SELECT * FROM ${quoteIdentifier(table.name)} WHERE ${columns.map(column => `${quoteIdentifier(column)} IS ?`).join(" AND ")}`
      )
      .safeIntegers(true)
      .iterate(...values) as Iterable<SqlRow>)
      add(
        this.read(
          table,
          table.primaryKey.map(column => row[column]!)
        )
      );
    for (const [key, row] of this.before ?? [])
      if (key.startsWith(`[${JSON.stringify(table.name)},`)) add(row);
    return [...result.values()];
  }
  private adopted(table: ReplicationTable, row: SqlRow): boolean {
    const key = table.primaryKey.map(column => row[column]!);
    if (this.options.global?.(table.name, key)) return true;
    const adopted = this.#adopted;
    return Boolean(
      adopted &&
      storedKeyCandidates(key.map(sqlValue)).some(value => {
        const identity = adopted.identity.get(table.name, value) as
          | { global_key: string; birth: string }
          | undefined;
        return (
          identity &&
          adopted.row.get(
            referenceKey({ table: table.name, key: identity.global_key, birth: identity.birth })
          )
        );
      })
    );
  }
  private exclusivelyLocal(table: ReplicationTable, row: SqlRow, path: Set<string>): boolean {
    let local = false;
    for (const owner of this.profile.tables)
      for (const field of owner.fields) {
        const ref = field.reference;
        if (
          !ref?.retains ||
          ![ref.table, ...Object.values(ref.variants ?? {})].includes(table.name)
        )
          continue;
        for (const candidate of this.matching(
          owner,
          field.columns,
          ref.columns.map(column => row[column]!)
        )) {
          if (
            ref.discriminator &&
            selectSqlReferenceTarget(ref, sqlValue(candidate[ref.discriminator]!)) !== table.name
          )
            continue;
          if (!this.isLocal(owner, candidate, path)) return false;
          local = true;
        }
      }
    return local;
  }
  isLocal(
    table: ReplicationTable,
    row: SqlRow,
    visiting = new Set<string>(),
    global = false
  ): boolean {
    if (!this.tables.has(table.name) || (global && !this.#directTables.has(table.name)))
      return false;
    const key = localKey(
      table.name,
      table.primaryKey.map(column => sqlValue(row[column]!))
    );
    if (this.#local.has(key)) return true;
    if (this.#global.has(key) || visiting.has(key)) return false;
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
        this.#localTables.add(table.name);
        this.#local.add(key);
        return true;
      }
    }
    if (global || this.adopted(table, row)) {
      this.#global.add(key);
      if (this.#global.size > 4096) this.#global.delete(this.#global.values().next().value!);
      return false;
    }
    if (this.#owned.has(table.name)) {
      if (!this.exclusivelyLocal(table, row, path)) return false;
      this.#localTables.add(table.name);
      this.#local.add(key);
      return true;
    }
    for (const field of table.fields) {
      const reference = field.reference;
      if (!reference) continue;
      const columns = field.columns.map(column => values[column]!);
      if (isEmptyReplicationReference(field, columns)) continue;
      let targetName: string | null = reference.table;
      if (reference.discriminator) {
        const discriminator = values[reference.discriminator];
        targetName = selectSqlReferenceTarget(reference, discriminator) ?? null;
      }
      if (reference.retains && targetName && this.#owned.has(targetName)) continue;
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
        this.#localTables.add(table.name);
        this.#local.add(key);
        return true;
      }
    }
    for (const field of table.fields) {
      if (!field.jsonReferences) continue;
      let local = false;
      visitJsonReferences(values[field.columns[0]!]!, field.jsonReferences, (raw, ref) => {
        const target = this.profile.tables.find(item => item.name === ref.targetTable);
        if (!target || !this.tables.has(target.name) || target.primaryKey.length !== 1) return;
        const original = this.read(target, [raw]);
        if (original && this.isLocal(target, original, path)) local = true;
      });
      if (local) {
        this.#localTables.add(table.name);
        this.#local.add(key);
        return true;
      }
    }
    return false;
  }
  sharesLocalMaterial(before: LocalRows, changes: readonly CapturedRow[]): boolean {
    return changes.some(change => {
      if (change.operation === "delete") return false;
      const table = this.profile.tables.find(table => table.name === change.table);
      if (!table) return false;
      const key = table.primaryKey.map(column => {
        const index = table.columns.findIndex(item => item.name === column);
        return (change.operation === "insert" ? change.newValues[index] : change.oldValues[index])!;
      });
      const row = this.read(table, key);
      if (!row) return false;
      return table.fields.some(field => {
        const ref = field.reference;
        if (
          !ref?.retains ||
          (change.operation === "update" &&
            !field.columns.some(column => {
              const at = table.columns.findIndex(item => item.name === column);
              return change.oldValues[at] !== undefined || change.newValues[at] !== undefined;
            }))
        )
          return false;
        const name = ref.discriminator
          ? selectSqlReferenceTarget(ref, sqlValue(row[ref.discriminator]!))
          : ref.table;
        const target = this.profile.tables.find(table => table.name === name);
        if (!target || !this.#owned.has(target.name)) return false;
        return before
          .matching(
            target,
            ref.columns,
            field.columns.map(column => row[column]!)
          )
          .some(original => before.isLocal(target, original) && !this.isLocal(target, original));
      });
    });
  }
}

export function preserveLocalRows(
  driver: ReplicaDriver,
  input: {
    readonly source: string;
    readonly profile: ReplicationProfile;
    readonly codecs: ReplicaCodecs;
    readonly check: () => void;
    readonly ownedTables?: readonly string[];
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
      const scope = new LocalRows(db, input.profile, input.codecs, undefined, {
        ownedTables: input.ownedTables,
      });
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
  bound: (table: string, key: readonly NativeScalar[]) => boolean,
  ownedTables?: readonly string[]
): readonly CapturedRow[] {
  const after = new LocalRows(db, profile, codecs, undefined, { ownedTables, global: bound });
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
  const before = new LocalRows(db, profile, codecs, originals, { ownedTables, global: bound });
  const included = new Set<string>();
  const result: CapturedRow[] = [];
  // 新的同步拥有者也能提升没有发生 SQL 改写的既有正文及其历史。
  let promoted = after.sharesLocalMaterial(before, changes);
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

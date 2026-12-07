import { Buffer } from "./bytes";
import {
  canonicalJson,
  referenceKey,
  replicationTable,
  sqlValue,
  type LogicalRow,
  type ReplicaCodecs,
  type ReplicaEvent,
  type ReplicaLocalScope,
  type ReplicationProfile,
  type RowReference,
} from "@tau/db-schema/replication";
import { LocalRows } from "./local-rows";
import {
  bindValue,
  localKey,
  PhysicalRows,
  type IdentityBinding,
  type PhysicalLookup,
} from "./physical";
import { quoteIdentifier } from "./catalog";
import type { ReplicaDriver, NativeScalar } from "./driver";
import { storedKeyCandidates } from "./stored-values";
import { retainedRowAddress } from "./retained-identity";

export interface LocalAdoption {
  readonly bindings: readonly IdentityBinding[];
  readonly rows: readonly {
    readonly table: string;
    readonly values: readonly NativeScalar[];
    readonly textBytes: readonly boolean[];
  }[];
}

export function stageLocalOriginals(
  driver: ReplicaDriver,
  profile: ReplicationProfile,
  rows: LocalAdoption["rows"]
): void {
  for (const row of rows) {
    const table = replicationTable(profile, row.table);
    driver.db
      .prepare(
        `INSERT INTO ${quoteIdentifier(table.name)}(${table.columns.map(column => quoteIdentifier(column.name)).join(",")}) VALUES(${table.columns.map((_, index) => (row.textBytes[index] ? "CAST(? AS TEXT)" : "?")).join(",")})`
      )
      .run(...row.values.map(value => (value instanceof Uint8Array ? Buffer.from(value) : value)));
  }
}

/** 只以自然身份及声明的活动别名／出生见证接管原行，不按同号或业务内容猜测。 */
export function findLocalAdoption(
  source: ReplicaDriver,
  profile: ReplicationProfile,
  rows: readonly LogicalRow[],
  incoming: ReadonlySet<string>,
  lookup: PhysicalLookup,
  codecs: ReplicaCodecs,
  scope: ReplicaLocalScope,
  origin: Pick<ReplicaEvent, "source" | "epoch" | "actor">
): LocalAdoption | undefined {
  const local = new LocalRows(source.db, profile, codecs, undefined, scope),
    candidates = new Map(
      rows
        .filter(
          row =>
            !row.deleted && incoming.has(referenceKey(row.ref)) && local.tables.has(row.ref.table)
        )
        .map(row => [referenceKey(row.ref), row])
    ),
    adopted = new Map<string, IdentityBinding>(),
    addresses = new Map<string, string>();
  const known = (ref: RowReference) => adopted.get(referenceKey(ref)) ?? lookup.binding(ref);
  const logical = (ref: RowReference) => candidates.get(referenceKey(ref)) ?? lookup.row(ref);
  const resolvable = (ref: RowReference, path = new Set<string>()): boolean => {
    if (known(ref)) return true;
    const key = referenceKey(ref),
      table = replicationTable(profile, ref.table),
      row = logical(ref);
    if (path.has(key) || table.identity !== "natural" || !row) return false;
    return table.keyFields.every(id => {
      const value = row.fields[id]?.value;
      return (
        value?.kind === "values" ||
        (value?.kind === "reference" && resolvable(value.target, new Set(path).add(key)))
      );
    });
  };
  const physical = new PhysicalRows(profile, [], [], source.db, codecs, {
    existingOnly: true,
    row: logical,
    binding: known,
  });
  const read = (binding: IdentityBinding) => {
    const table = replicationTable(profile, binding.ref.table);
    return source.db
      .prepare(
        `SELECT * FROM ${quoteIdentifier(table.name)} WHERE ${table.primaryKey.map(column => `${quoteIdentifier(column)} IS ?`).join(" AND ")}`
      )
      .get(...binding.local.map(bindValue)) as Record<string, NativeScalar> | undefined;
  };
  const add = (binding: IdentityBinding) => {
    const key = referenceKey(binding.ref),
      address = localKey(binding.ref.table, binding.local),
      previous = addresses.get(address);
    if (previous && previous !== key) throw new Error("本机原行接管的身份见证不唯一，原材料保留");
    const stored = source.db
      .prepare(
        "SELECT global_key,birth FROM replica_identity WHERE table_name=? AND local_key IN (?,?,?)"
      )
      .get(binding.ref.table, ...storedKeyCandidates(binding.local));
    if (stored) throw new Error("本机原行已有其他复制身份，原材料保留");
    addresses.set(address, key);
    adopted.set(key, binding);
  };
  for (const row of candidates.values()) {
    if (lookup.binding(row.ref)) continue;
    const table = replicationTable(profile, row.ref.table),
      key = retainedRowAddress(origin, table, row.ref);
    if (!key) continue;
    const binding = { ref: row.ref, local: key },
      original = read(binding);
    if (original && local.isLocal(table, original)) add(binding);
  }
  for (const row of candidates.values()) {
    if (lookup.binding(row.ref) || !scope.aliases?.[row.ref.table]?.length) continue;
    const table = replicationTable(profile, row.ref.table);
    for (const rule of scope.aliases[table.name] ?? []) {
      let original: Record<string, NativeScalar> | undefined;
      if (rule.identity) {
        const columns = rule.identity;
        const indexes = source.db.pragma(`index_list(${quoteIdentifier(table.name)})`) as {
          name: string;
          unique: bigint;
          partial: bigint;
        }[];
        if (
          !columns.length ||
          columns.some(
            column =>
              !table.columns.some(item => item.name === column && item.notNull) ||
              table.fields.some(
                field => field.columns.includes(column) && (field.reference || field.codec)
              )
          ) ||
          !indexes.some(
            index =>
              index.unique === 1n &&
              index.partial === 0n &&
              canonicalJson(
                (
                  source.db.pragma(`index_info(${quoteIdentifier(index.name)})`) as {
                    name: string;
                  }[]
                ).map(item => item.name)
              ) === canonicalJson(columns)
          )
        )
          throw new Error("本机别名接管须声明非空SQL唯一身份");
        original = source.db
          .prepare(
            `SELECT * FROM ${quoteIdentifier(table.name)} WHERE ${columns.map(column => `${quoteIdentifier(column)} IS ?`).join(" AND ")}`
          )
          .get(...columns.map(column => bindValue(physical.column(row.ref, column)))) as
          | Record<string, NativeScalar>
          | undefined;
      } else if (resolvable(row.ref)) original = read(physical.binding(row.ref));
      if (!original || !local.isLocal(table, original)) continue;
      if (
        Object.entries(rule.when ?? {}).some(
          ([column, value]) =>
            canonicalJson(sqlValue(original[column]!)) !== canonicalJson(value) ||
            canonicalJson(physical.column(row.ref, column)) !== canonicalJson(value)
        )
      )
        continue;
      const field = table.fields.find(field => field.columns.includes(rule.column)),
        value = field && row.fields[field.id]?.value;
      if (
        !field?.reference ||
        value?.kind !== "reference" ||
        known(value.target) ||
        !scope.ownedTables?.includes(value.target.table)
      )
        continue;
      const target = replicationTable(profile, value.target.table),
        related = source.db
          .prepare(
            `SELECT * FROM ${quoteIdentifier(target.name)} WHERE ${field.reference.columns.map(column => `${quoteIdentifier(column)} IS ?`).join(" AND ")}`
          )
          .get(...field.columns.map(column => original[column]!)) as
          | Record<string, NativeScalar>
          | undefined;
      if (
        !related ||
        !local.isLocal(target, related) ||
        Object.entries(rule.matches ?? {}).some(
          ([column, targetColumn]) =>
            canonicalJson(sqlValue(original[column]!)) !==
              canonicalJson(sqlValue(related[targetColumn]!)) ||
            canonicalJson(physical.column(row.ref, column)) !==
              canonicalJson(sqlValue(related[targetColumn]!))
        )
      )
        continue;
      add({
        ref: value.target,
        local: target.primaryKey.map(column => sqlValue(related[column]!)),
      });
    }
  }
  for (const row of candidates.values()) {
    if (known(row.ref) || !resolvable(row.ref)) continue;
    const binding = physical.binding(row.ref),
      original = read(binding),
      table = replicationTable(profile, row.ref.table);
    if (original && local.isLocal(table, original)) add(binding);
  }
  if (!adopted.size) return;
  const encoding = source.db.pragma("encoding", { simple: true });
  const originals = [...local.knownAddresses()].map(({ table, key }) => {
    const original = source.db
      .prepare(
        `SELECT * FROM ${quoteIdentifier(table.name)} WHERE ${table.primaryKey.map(column => `${quoteIdentifier(column)} IS ?`).join(" AND ")}`
      )
      .get(...key) as Record<string, NativeScalar> | undefined;
    if (!original) throw new Error("本机原行接管的原件缺失");
    const textBytes = table.columns.map(() => false);
    for (const column of table.columns) {
      const value = original[column.name];
      if (typeof value !== "string") continue;
      sqlValue(value);
      const bytes = Buffer.from(value, encoding === "UTF-8" ? "utf8" : "utf16le");
      if (encoding === "UTF-16be") bytes.swap16();
      const raw = source.db
        .prepare(
          `SELECT CAST(${quoteIdentifier(column.name)} AS BLOB) FROM ${quoteIdentifier(table.name)} WHERE ${table.primaryKey.map(column => `${quoteIdentifier(column)} IS ?`).join(" AND ")}`
        )
        .pluck()
        .get(...key);
      if (!(raw instanceof Uint8Array)) throw new Error("本机原行文本原字节缺失");
      if (!bytes.equals(Buffer.from(raw))) {
        if (encoding !== "UTF-8") throw new Error("本机原行文本不能无损接管，原始字节保留");
        textBytes[table.columns.indexOf(column)] = true;
        original[column.name] = raw;
      }
    }
    return {
      table: table.name,
      values: table.columns.map(column => original[column.name]!),
      textBytes,
    };
  });
  return { bindings: [...adopted.values()], rows: originals };
}

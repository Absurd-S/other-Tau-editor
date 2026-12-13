import { isReplicaBytes, Buffer } from "./bytes";
import type Database from "better-sqlite3";
import { LocalRows, type LocalRowsOptions } from "./local-rows";
import {
  canonicalJson,
  nativeValue,
  sqlValue,
  type ReplicaCodecs,
  type ReplicaSqlRow,
  type ReplicationProfile,
  type SqlValue,
} from "@tau/db-schema/replication";
import type { CapturedRow, NativeScalar } from "./driver";
import { quoteIdentifier as q } from "./catalog";
import {
  CodecAdmissionMemo,
  admissionRowSignature,
  type AdmissionRead,
} from "./codec-admission-memo";

export interface ReplicaRowAddress {
  readonly table: string;
  readonly key: readonly SqlValue[];
}
export type ReplicaAdmissionRead = (input: {
  readonly owner: ReplicaRowAddress;
  readonly target: ReplicaRowAddress;
  readonly row: ReplicaSqlRow | undefined;
}) => ReplicaSqlRow | undefined;
const addressKey = (address: ReplicaRowAddress) => canonicalJson([address.table, address.key]);
const bound = (value: SqlValue) => {
  const native = nativeValue(value);
  return isReplicaBytes(native) ? Buffer.from(native) : native;
};

export function codecAdmissionChanges(
  profile: ReplicationProfile,
  changes: readonly CapturedRow[]
): ReplicaRowAddress[] {
  return changes.flatMap(change => {
    const table = profile.tables.find(table => table.name === change.table);
    if (!table) return [];
    return [change.oldValues, change.newValues].flatMap(values => {
      const key = table.primaryKey.map(
        column => values[table.columns.findIndex(item => item.name === column)]
      );
      return key.some(value => value === undefined)
        ? []
        : [{ table: table.name, key: key.map(value => sqlValue(value as NativeScalar)) }];
    });
  });
}

/** 提交后登记读取依赖；纯校验只按输入与实际读取摘要复用，祖先改变仍重验引用者。 */
export class CodecRowAdmissions {
  readonly readOwners: ReadonlyMap<string, ReadonlySet<string>>;
  private readonly checks = new Map<string, { address: ReplicaRowAddress; reads: Set<string> }>();
  private readonly dependents = new Map<string, Set<string>>();
  private initialized = false;
  private shared?: { current: ReturnType<CodecRowAdmissions["snapshot"]> };
  private readonly unindexed = new Set<string>();
  private readonly validators: Map<string, NonNullable<ReplicaCodecs[string]["rowValidation"]>[]>;
  private readonly readStatements = new Map<string, Database.Statement>();
  constructor(
    private readonly db: Database.Database,
    private readonly profile: ReplicationProfile,
    private readonly codecs: ReplicaCodecs,
    private readonly localScope: LocalRowsOptions = {},
    private readonly readRow?: ReplicaAdmissionRead
  ) {
    this.validators = new Map(
      profile.tables.flatMap(table => {
        const rules = [
          ...new Set(
            table.fields.flatMap(field => {
              const rule = field.codec ? codecs[field.codec]?.rowValidation : undefined;
              return rule ? [rule] : [];
            })
          ),
        ];
        for (const rule of rules)
          if (
            !rule ||
            new Set(rule.reads).size !== rule.reads.length ||
            rule.reads.some(name => !profile.tables.some(table => table.name === name))
          )
            throw new Error("存储类型校验缺少已声明的事实表");
        return rules.length ? [[table.name, rules] as const] : [];
      })
    );
    this.readOwners = new Map(
      [...this.validators].map(([owner, rules]) => [
        owner,
        new Set(rules.flatMap(rule => rule.reads)),
      ])
    );
  }
  ownerKeys(
    owner: string,
    targets?: ReadonlySet<string>,
    match?: { column: string; value: SqlValue }
  ) {
    const table = this.profile.tables.find(table => table.name === owner);
    if (!table) throw new Error("存储类型校验表缺失");
    const rules = this.validators.get(owner);
    const variants = rules?.length === 1 && rules[0]?.readVariants;
    if (!targets || !variants) return;
    if (table.identity !== "natural" || table.primaryKey[0] !== variants.column) return;
    const kinds = Object.entries(variants.targets)
      .filter(([, target]) => targets.has(target))
      .map(([kind]) => kind);
    if (!kinds.length) return;
    const columns = table.primaryKey.map(q);
    return this.db
      .prepare(
        `SELECT ${columns.join(",")} FROM ${q(owner)} WHERE ${columns[0]} IN (${kinds.map(() => "?").join(",")})${match ? ` AND ${q(match.column)} IS ?` : ""}`
      )
      .safeIntegers(true)
      .raw()
      .all(...kinds, ...(match ? [bound(match.value)] : [])) as NativeScalar[][];
  }
  private read(address: ReplicaRowAddress) {
    const table = this.profile.tables.find(table => table.name === address.table);
    if (!table || address.key.length !== table.primaryKey.length)
      throw new Error("存储类型校验读取地址无效");
    let statement = this.readStatements.get(table.name);
    if (!statement) {
      statement = this.db
        .prepare(
          `SELECT * FROM ${q(table.name)} WHERE ${table.primaryKey.map(column => `${q(column)} IS ?`).join(" AND ")}`
        )
        .safeIntegers(true);
      this.readStatements.set(table.name, statement);
    }
    const original = statement.get(...address.key.map(bound)) as
      | Record<string, NativeScalar>
      | undefined;
    const columns = table.columns
      .filter(column => !table.columnScopes[column.name])
      .map(column => column.name);
    const row =
      original &&
      Object.fromEntries(
        columns.map(column => {
          const value = original[column] ?? null;
          return [column, isReplicaBytes(value) ? new Uint8Array(value) : value];
        })
      );
    let sql: ReplicaSqlRow | undefined, signature: string | undefined;
    return {
      native: row,
      exists: row !== undefined,
      bytes: columns.reduce((size, column) => {
        const value = row?.[column];
        return (
          size +
          column.length * 2 +
          64 +
          (isReplicaBytes(value)
            ? value.byteLength * 5
            : typeof value === "string"
              ? value.length * 2
              : 16)
        );
      }, 64),
      sql() {
        if (!row) return;
        return (sql ??= Object.fromEntries(
          columns.map(column => [column, sqlValue(row[column] ?? null)])
        ));
      },
      signature() {
        return (signature ??= admissionRowSignature(row, columns));
      },
    };
  }
  get reusable() {
    return [...this.validators.values()].every(rules => rules.every(rule => rule.cacheable));
  }
  // 已核验的整库映像不携带内存依赖。首次改动被读取的表时，先补齐对应读取方的索引。
  restoreVerifiedImage(): void {
    this.invalidate();
    if (!this.reusable) return;
    for (const [owner, reads] of this.readOwners) if (reads.size) this.unindexed.add(owner);
    this.initialized = true;
  }
  snapshot() {
    return this.initialized && this.reusable
      ? { checks: this.checks, dependents: this.dependents, unindexed: this.unindexed }
      : undefined;
  }
  // 同一资料库的另一观察只在接手续用时复制索引。当前观察修改索引前撤销借用。
  share() {
    return (this.shared ??= { current: this.snapshot() });
  }
  private revoke() {
    if (this.shared) this.shared.current = undefined;
    this.shared = undefined;
  }
  // 候选保存点可以回滚，不能让它修改原连接的已提交依赖。
  restore(snapshot: ReturnType<CodecRowAdmissions["snapshot"]>): void {
    if (snapshot?.checks === this.checks) return;
    this.invalidate();
    if (!snapshot) return;
    for (const owner of snapshot.unindexed) this.unindexed.add(owner);
    for (const [key, check] of snapshot.checks) this.checks.set(key, check);
    for (const [key, owners] of snapshot.dependents) this.dependents.set(key, new Set(owners));
    this.initialized = true;
  }
  invalidate(): void {
    this.revoke();
    this.initialized = false;
    this.unindexed.clear();
    this.checks.clear();
    this.dependents.clear();
  }
  prepare(changes?: readonly ReplicaRowAddress[], snapshot?: LocalRows): () => void {
    if (!this.validators.size) return () => undefined;
    // 校验只读同一事务快照；下一次 prepare 重新读取，不能沿用旧祖先。
    const memo = CodecAdmissionMemo.for(this.profile);
    let local = snapshot;
    const cache = new Map<string, { row: ReturnType<CodecRowAdmissions["read"]>; bytes: number }>();
    let cachedBytes = 0;
    const load = (address: ReplicaRowAddress) => {
      const key = addressKey(address),
        known = cache.get(key);
      if (known) {
        cache.delete(key);
        cache.set(key, known);
        return known.row;
      }
      const row = this.read(address),
        bytes = key.length * 2 + row.bytes;
      if (bytes <= 8 * 1024 * 1024) {
        cache.set(key, { row, bytes });
        cachedBytes += bytes;
        while (cachedBytes > 8 * 1024 * 1024) {
          const first = cache.entries().next().value;
          if (!first) break;
          cache.delete(first[0]);
          cachedBytes -= first[1].bytes;
        }
      }
      return row;
    };
    const affected = new Map<string, ReplicaRowAddress>(),
      full = !this.initialized || changes === undefined;
    const scan = full
      ? [...this.validators.keys()]
      : [...this.unindexed].filter(owner =>
          changes.some(change => this.readOwners.get(owner)?.has(change.table))
        );
    const indexed: string[] = [];
    const targets = full ? undefined : new Set(changes.map(change => change.table));
    for (const name of scan) {
      const table = this.profile.tables.find(table => table.name === name);
      if (!table) throw new Error("存储类型校验表缺失");
      const subset = this.ownerKeys(name, targets);
      if (!subset) indexed.push(name);
      const keys =
        subset ??
        (this.db
          .prepare(`SELECT ${table.primaryKey.map(q).join(",")} FROM ${q(name)}`)
          .safeIntegers(true)
          .raw()
          .iterate() as Iterable<NativeScalar[]>);
      for (const row of keys) {
        const address = { table: name, key: row.map(value => sqlValue(value)) };
        affected.set(addressKey(address), address);
      }
    }
    if (!full)
      for (const address of changes) {
        const key = addressKey(address);
        if (this.validators.has(address.table)) affected.set(key, address);
        for (const dependent of this.dependents.get(key) ?? []) {
          const check = this.checks.get(dependent);
          if (check) affected.set(dependent, check.address);
        }
      }
    const staged = new Map<
      string,
      { address: ReplicaRowAddress; reads: Set<string> } | undefined
    >();
    for (const [key, address] of affected) {
      const original = load(address);
      const table = this.profile.tables.find(table => table.name === address.table)!;
      local ??= new LocalRows(this.db, this.profile, this.codecs, undefined, this.localScope);
      if (!original.exists || (original.native && local.isLocal(table, original.native))) {
        staged.set(key, undefined);
        continue;
      }
      const reads = new Set<string>();
      for (const rule of this.validators.get(address.table) ?? []) {
        const key = rule.cacheable ? memo.key(rule, address, original.signature()) : undefined,
          known = key ? memo.get(key) : undefined;
        if (known && known.reads.every(read => load(read.address).signature() === read.signature)) {
          for (const read of known.reads) reads.add(addressKey(read.address));
          continue;
        }
        const recorded = new Map<string, AdmissionRead>();
        const result: unknown = rule.validate(original.sql() ?? {}, (table, key) => {
          if (!rule.reads.includes(table)) throw new Error("存储类型校验越出声明的读取范围");
          const target = { table, key };
          reads.add(addressKey(target));
          const value = load(target);
          if (rule.cacheable)
            recorded.set(addressKey(target), {
              address: { table, key: key.map(value => ({ ...value })) },
              signature: value.signature(),
            });
          const row = value.sql();
          return this.readRow ? this.readRow({ owner: address, target, row }) : row;
        });
        if (
          result &&
          (typeof result === "object" || typeof result === "function") &&
          "then" in result
        ) {
          // 当前调用已同步失败，消费异步尾部，避免进程出现未处理拒绝。
          void Promise.resolve(result).catch(() => undefined);
          throw new Error("存储类型校验必须同步完成");
        }
        if (key) memo.set(key, [...recorded.values()]);
      }
      staged.set(key, { address, reads });
    }
    return () => {
      this.revoke();
      for (const owner of indexed) this.unindexed.delete(owner);
      if (full) {
        this.checks.clear();
        this.dependents.clear();
      }
      for (const [key, next] of staged) {
        for (const dependency of this.checks.get(key)?.reads ?? []) {
          const owners = this.dependents.get(dependency);
          owners?.delete(key);
          if (!owners?.size) this.dependents.delete(dependency);
        }
        this.checks.delete(key);
        if (!next) continue;
        this.checks.set(key, next);
        for (const dependency of next.reads) {
          const owners = this.dependents.get(dependency) ?? new Set<string>();
          owners.add(key);
          this.dependents.set(dependency, owners);
        }
      }
      this.initialized = true;
    };
  }
}

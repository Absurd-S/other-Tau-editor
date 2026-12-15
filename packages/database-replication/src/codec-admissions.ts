import { isReplicaBytes, Buffer } from "./bytes";
import type Database from "better-sqlite3";
import { LocalRows, type LocalRowsOptions } from "./local-rows";
import {
  canonicalJson,
  nativeValue,
  readSqlValue,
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

const updatedColumns = Symbol("replica-updated-columns");
export interface ReplicaRowAddress {
  readonly table: string;
  readonly key: readonly SqlValue[];
  readonly [updatedColumns]?: ReadonlySet<string>;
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
    const updated =
      change.operation === "update" &&
      !change.retained &&
      change.newValues.length === table.columns.length &&
      change.oldValues.length === table.columns.length &&
      table.columns.every(
        (column, index) =>
          !column.primaryKey ||
          (change.oldValues[index] !== undefined && change.newValues[index] === undefined)
      )
        ? new Set(
            table.columns.flatMap((column, index) =>
              change.newValues[index] === undefined ? [] : [column.name]
            )
          )
        : undefined;
    return [change.oldValues, change.newValues].flatMap(values => {
      const key = table.primaryKey.map(
        column => values[table.columns.findIndex(item => item.name === column)]
      );
      return key.some(value => value === undefined)
        ? []
        : [
            {
              table: table.name,
              key: key.map(value => sqlValue(value as NativeScalar)),
              ...(updated ? { [updatedColumns]: updated } : {}),
            },
          ];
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
  private readonly priorReads = new Map<string, ReadonlySet<string>>();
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
  // 冷开没有内存反向索引。只在校验器能精确描述全部读取方时缩小扫描。
  private affectedOwners(owner: string, changes: readonly ReplicaRowAddress[]) {
    const rules = this.validators.get(owner);
    if (rules?.length !== 1 || !rules[0].cacheable) return;
    const { reads, readVariants, readChain } = rules[0];
    const changed = changes.filter(change => reads.includes(change.table));
    if (changed.some(row => row.key.length !== 1)) return;
    const table = this.profile.tables.find(t => t.name === owner)!;
    const columns = table.primaryKey.map(q).join(",");
    if (readVariants?.lookup) {
      if (changed.length > 64) return;
      const { key, inactive } = readVariants.lookup;
      const statement = this.db
        .prepare(
          `SELECT ${columns} FROM ${q(owner)} WHERE ${q(readVariants.column)}=? AND ${q(key)} IS ? AND ${q(inactive)} IS NULL`
        )
        .safeIntegers(true)
        .raw();
      return changed.flatMap(change =>
        Object.entries(readVariants.targets).flatMap(([kind, target]) =>
          target === change.table
            ? (statement.all(kind, bound(change.key[0])) as NativeScalar[][])
            : []
        )
      );
    }
    if (!readChain || reads.length !== 1 || table.primaryKey.length !== 1) return;
    const target = this.profile.tables.find(t => t.name === reads[0]);
    if (!target || target.primaryKey.length !== 1) return;
    const name = q(target.name),
      key = q(target.primaryKey[0]);
    const partition = q(readChain.partition),
      previous = q(readChain.previous);
    if (
      !target.columns.some(c => c.name === readChain.partition) ||
      !target.columns.some(c => c.name === readChain.previous)
    )
      return;
    const group = this.db
      .prepare(`SELECT ${partition} FROM ${name} WHERE ${key}=?`)
      .safeIntegers(true)
      .pluck();
    const roots = new Map<NativeScalar, NativeScalar[]>();
    for (const row of changed) {
      const value = bound(row.key[0]);
      const id = group.get(value) as NativeScalar | undefined;
      // 删除或无法解析的旧键可能还有读取方，必须退回完整依赖核验。
      if (id == null) return;
      const keys = roots.get(id) ?? [];
      keys.push(value);
      roots.set(id, keys);
    }
    // 同一历史链的多个祖先共用后继遍历，参数分批不能截断跨批依赖。
    const result: NativeScalar[][] = [];
    for (const [id, keys] of roots) {
      for (let start = 0; start < keys.length; start += 64) {
        const batch = keys.slice(start, start + 64);
        const descendants = this.db
          .prepare(`
          WITH RECURSIVE affected(id) AS (
            VALUES ${batch.map(() => "(?)").join(",")}
            UNION SELECT v.${key} FROM ${name} v JOIN affected a ON v.${previous}=a.id WHERE v.${partition}=?
          )
          SELECT ${columns} FROM ${q(owner)} WHERE ${columns} IN (SELECT id FROM affected)
        `)
          .safeIntegers(true)
          .raw();
        for (const address of descendants.iterate(...batch, id))
          result.push(address as NativeScalar[]);
      }
    }
    return result;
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
    return this.validationRow(table, original);
  }
  private validationRow(
    table: ReplicationProfile["tables"][number],
    original?: Record<string, NativeScalar>
  ) {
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
  private exactKey(address: ReplicaRowAddress) {
    const table = this.profile.tables.find(t => t.name === address.table);
    if (!table || table.primaryKey.length !== address.key.length || /\bCOLLATE\b/i.test(table.sql))
      return false;
    return table.primaryKey.every((name, i) => {
      const type = table.columns.find(c => c.name === name)?.type.toUpperCase();
      return (
        (type === "INTEGER" && address.key[i].kind === "integer") ||
        (type === "TEXT" && address.key[i].kind === "text")
      );
    });
  }
  // 已核验的整库映像不携带内存依赖。首次改动被读取的表时，先补齐对应读取方的索引。
  restoreVerifiedImage(coverage?: unknown): void {
    this.invalidate();
    if (!this.reusable) return;
    for (const [owner, reads] of this.readOwners) if (reads.size) this.unindexed.add(owner);
    this.initialized = true;
    if (!Array.isArray(coverage)) return;
    // 仅从已核对完整映像及摘要的收据恢复。只证明哪些目标没被读过，命中仍须重建依赖。
    try {
      for (const pair of coverage) {
        if (!Array.isArray(pair) || pair.length !== 2) throw new Error();
        const [owner, targets] = pair;
        if (!this.unindexed.has(owner) || this.priorReads.has(owner) || !Array.isArray(targets))
          throw new Error();
        const keys = new Set<string>();
        for (const target of targets) {
          if (typeof target !== "string") throw new Error();
          const [table, values] = JSON.parse(target);
          if (
            !this.readOwners.get(owner)?.has(table) ||
            !Array.isArray(values) ||
            !this.exactKey({ table, key: values.map(readSqlValue) }) ||
            addressKey({ table, key: values.map(readSqlValue) }) !== target
          )
            throw new Error();
          keys.add(target);
        }
        this.priorReads.set(owner, keys);
      }
    } catch {
      this.priorReads.clear();
    }
  }
  coverage(index: ReturnType<CodecRowAdmissions["snapshot"]>) {
    if (!index || index.checks.size > 32768) return;
    const reads = new Map<string, Set<string>>();
    for (const [owner, rules] of this.validators) {
      if (
        !this.readOwners.get(owner)?.size ||
        (rules.length === 1 && (rules[0]?.readVariants?.lookup || rules[0]?.readChain))
      )
        continue;
      if (!index.unindexed.has(owner) || index.priorReads.has(owner))
        reads.set(owner, new Set(index.priorReads.get(owner)));
    }
    if (!reads.size) return;
    // 重开后未重建的读取集合仍保留旧键；新增和改写的读取方由本次事务的完整记录补齐。
    let budget = 128 * 1024;
    for (const { address, reads: keys } of index.checks.values()) {
      const targets = reads.get(address.table);
      if (!targets) continue;
      for (const key of keys) {
        if (targets.has(key)) continue;
        const [table, values] = JSON.parse(key);
        if (!this.exactKey({ table, key: values })) {
          reads.delete(address.table);
          break;
        }
        budget -= key.length + 4;
        if (budget < 0) return;
        targets.add(key);
      }
    }
    return [...reads].map(([owner, keys]) => [owner, [...keys]]);
  }
  snapshot() {
    return this.initialized && this.reusable
      ? {
          checks: this.checks,
          dependents: this.dependents,
          unindexed: this.unindexed,
          priorReads: this.priorReads,
        }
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
    for (const [owner, targets] of snapshot.priorReads) this.priorReads.set(owner, targets);
    for (const [key, check] of snapshot.checks) this.checks.set(key, check);
    for (const [key, owners] of snapshot.dependents) this.dependents.set(key, new Set(owners));
    this.initialized = true;
  }
  invalidate(): void {
    this.revoke();
    this.initialized = false;
    this.unindexed.clear();
    this.priorReads.clear();
    this.checks.clear();
    this.dependents.clear();
  }
  prepare(
    changes?: readonly ReplicaRowAddress[],
    snapshot?: LocalRows,
    preserved?: ReadonlyMap<string, ReadonlySet<string>>,
    verifiedExclusions?: ReadonlyMap<string, ReplicaRowAddress>,
    progress?: (completed: number) => void
  ): () => void {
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
          changes.some(change => {
            if (!this.readOwners.get(owner)?.has(change.table)) return false;
            const prior = this.priorReads.get(owner);
            if (prior && this.exactKey(change) && !prior.has(addressKey(change))) return false;
            const updated = change[updatedColumns];
            const stable = preserved?.get(change.table);
            if (!updated && !stable) return true;
            return this.validators
              .get(owner)!
              .some(
                rule =>
                  rule.reads.includes(change.table) &&
                  (!rule.cacheable ||
                    !rule.readColumns ||
                    rule.readColumns.some(name =>
                      updated ? updated.has(name) : !stable?.has(name)
                    ))
              );
          })
        );
    const staged = new Map<
      string,
      { address: ReplicaRowAddress; reads: Set<string> } | undefined
    >();
    const check = (
      address: ReplicaRowAddress,
      original: ReturnType<CodecRowAdmissions["read"]>,
      unchangedOwner = false
    ) => {
      const key = addressKey(address);
      const table = this.profile.tables.find(table => table.name === address.table)!;
      local ??= new LocalRows(this.db, this.profile, this.codecs, undefined, this.localScope);
      // 已核验分页镜像精确列出了未接管的本机行。仅在整张读取方表未改时复用其余行的归属，
      // 直接本机规则、原件值与实际依赖仍在当前事务逐项检查。
      const global = unchangedOwner && !!verifiedExclusions && !verifiedExclusions.has(key);
      if (
        !original.exists ||
        (original.native && local.isLocal(table, original.native, undefined, global))
      ) {
        staged.set(key, undefined);
        return;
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
          const originalRow = value.sql();
          const row =
            originalRow && rule.readColumns
              ? Object.fromEntries(rule.readColumns.map(name => [name, originalRow[name]]))
              : originalRow;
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
    };
    const indexed: string[] = [];
    const targets = full ? undefined : new Set(changes.map(change => change.table));
    for (const name of scan) {
      const table = this.profile.tables.find(table => table.name === name);
      if (!table) throw new Error("存储类型校验表缺失");
      const subset =
        (full ? undefined : this.affectedOwners(name, changes)) ?? this.ownerKeys(name, targets);
      if (!subset) {
        indexed.push(name);
        // 重开后没有持久依赖证据时，顺序读出完整行，避免每个主键再随机回表。
        if (
          !full &&
          table.primaryKey.every(name => table.columns.find(c => c.name === name)?.notNull)
        ) {
          const rows = this.db.prepare(`SELECT * FROM ${q(name)}`).safeIntegers(true);
          for (const row of rows.iterate() as Iterable<Record<string, NativeScalar>>) {
            const key = table.primaryKey.map(column => sqlValue(row[column]));
            check(
              { table: name, key },
              this.validationRow(table, row),
              !!targets && !targets.has(name)
            );
          }
          continue;
        }
      }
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
    for (const [key, address] of affected) {
      if (staged.has(key)) continue;
      check(address, load(address));
      progress?.(staged.size);
    }
    return () => {
      this.revoke();
      for (const owner of indexed) {
        this.unindexed.delete(owner);
        this.priorReads.delete(owner);
      }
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

import { Buffer } from "./bytes";
import type Database from "better-sqlite3";
import {
  canonicalJson,
  sqlValue,
  type ReplicationProfile,
  type TablePolicy,
  type ReplicaCodecs,
  type ReplicaLocalScope,
} from "@tau/db-schema/replication";
import { LocalRows } from "./local-rows";
import type { CapturedRow, ReplicaDriver, NativeScalar } from "./driver";
import { quoteIdentifier } from "./catalog";
import { replicaDataChanges } from "./install-scope";

export type ReplicaProjectionSource = "capture" | "materialization";
export interface ReplicaProjector {
  readonly tables: readonly string[];
  /** 本机表读取依赖；未声明时保守重建。 */
  readonly localInputs?: readonly string[];
  readonly refreshDay?: () => readonly string[];
  /** 捕获具有完整SQL改写集合；物化还可能只改变逻辑历史。 */
  apply(
    changedFacts: readonly CapturedRow[] | undefined,
    source?: ReplicaProjectionSource,
    logicalTables?: ReadonlySet<string>
  ): readonly string[];
}
export interface ReplicaProjectionScope {
  isLocal(table: string, key: readonly NativeScalar[]): boolean;
}
export type ReplicaProjectorFactory = (
  db: Database.Database,
  profile: ReplicationProfile,
  scope?: ReplicaProjectionScope
) => ReplicaProjector;

/** 派生表只在事实提交的原事务内重建，不成为另一份可竞争的用户事实。 */
export class ReplicaProjections {
  static readonly captureLimit = 16 * 1024 * 1024;
  readonly tables: readonly string[];
  readonly #projector: ReplicaProjector | undefined;
  #pending: boolean | "day";
  #captured: CapturedRow[] = [];
  #capturedBytes = 0;
  #local: LocalRows | undefined;
  changeset: Buffer | undefined;
  constructor(
    private readonly driver: ReplicaDriver,
    private readonly profile: ReplicationProfile,
    policies: Readonly<Record<string, TablePolicy>>,
    create: ReplicaProjectorFactory | undefined,
    private readonly codecs: ReplicaCodecs = {},
    localScope: ReplicaLocalScope = {}
  ) {
    this.#projector = create?.(driver.db, profile, {
      isLocal: (name, key) => {
        const table = profile.tables.find(table => table.name === name);
        if (!table) return false;
        this.#local ??= new LocalRows(driver.db, profile, codecs, undefined, localScope);
        const row = this.#local.read(table, key);
        return row !== undefined && this.#local.isLocal(table, row);
      },
    });
    this.#pending = Boolean(this.#projector);
    const tables = this.#projector?.tables ?? [];
    if (
      !Array.isArray(tables) ||
      new Set(tables).size !== tables.length ||
      (this.#projector && !tables.length)
    )
      throw new Error("复制派生表集合无效");
    for (const table of tables) {
      if (
        typeof table !== "string" ||
        (policies[table]?.scope !== "projection" &&
          !Object.values(policies[table]?.columnScopes ?? {}).includes("projection") &&
          !profile.tables
            .find(item => item.name === table)
            ?.fields.some(field => field.codec && codecs[field.codec]?.projectedSql))
      )
        throw new Error(`复制派生端口只能更新已声明的投影表或投影列: ${table}`);
      const columns = driver.db.prepare(`PRAGMA table_info(${quoteIdentifier(table)})`).all() as {
        pk: bigint;
      }[];
      if (!columns.some(column => column.pk > 0n)) throw new Error("复制派生表不存在或缺少主键");
    }
    this.tables = Object.freeze([...tables]);
  }
  get pending() {
    return Boolean(this.#pending) || this.#captured.length > 0;
  }
  get fullRefreshPending() {
    return Boolean(this.#pending);
  }
  queueDayRefresh() {
    if (this.#pending && this.#projector?.refreshDay) this.#pending = "day";
  }
  capturedScope() {
    if (this.#pending || !this.#captured.length) return;
    return { changes: this.#captured.slice(), bytes: this.#capturedBytes };
  }
  complete() {
    this.#pending = false;
    this.#captured = [];
    this.#capturedBytes = 0;
  }
  observesLocalTables(changedTables: readonly string[]): boolean {
    const inputs = this.#projector?.localInputs;
    return Boolean(
      this.#projector &&
      (inputs === undefined || changedTables.some(table => inputs.includes(table)))
    );
  }
  invalidate(changedTables?: readonly string[]) {
    if (changedTables && !this.observesLocalTables(changedTables)) return;
    this.complete();
    this.#pending = Boolean(this.#projector);
  }
  queueCaptured(changes: readonly CapturedRow[], bytes: number) {
    if (this.#pending === "day" && changes.length) this.#pending = true;
    if (!this.#projector || this.#pending) return;
    if (
      this.#capturedBytes + bytes > ReplicaProjections.captureLimit ||
      this.observesLocalTables(changes.map(change => change.table))
    )
      return this.invalidate();
    this.#capturedBytes += bytes;
    for (const change of changes) this.#captured.push(change);
  }
  private facts(bytes: Uint8Array): string {
    return this.factVersions(this.driver.inspect(bytes));
  }
  preservesFacts(changes: readonly CapturedRow[]): boolean {
    return changes.every(row => {
      const table = this.profile.tables.find(table => table.name === row.table);
      if (!table || row.operation !== "update") return false;
      const projected = row.newValues.every((value, index) => {
        if (value === undefined || row.primaryKey[index]) return true;
        const column = table.columns[index]?.name;
        if (!column) return false;
        if (table.columnScopes[column] === "projection") return true;
        const field = table.fields.find(field => field.columns.includes(column));
        return Boolean(field?.codec && this.codecs[field.codec]?.projectedSql);
      });
      return projected && this.factVersions([row]) === "[]";
    });
  }
  private factVersions(changes: readonly CapturedRow[]): string {
    return canonicalJson(
      changes
        .flatMap(row => {
          const table = this.profile.tables.find(table => table.name === row.table);
          const dynamic = new Set<string>();
          const fields =
            table?.fields.filter(field => field.codec && this.codecs[field.codec]?.projectedSql) ??
            [];
          if (table && fields.length) {
            const key = table.primaryKey.map(column => {
              const index = table.columns.findIndex(item => item.name === column);
              return row.newValues[index] ?? row.oldValues[index];
            });
            const current = this.driver.db
              .prepare(
                `SELECT * FROM ${quoteIdentifier(table.name)} WHERE ${table.primaryKey.map(column => `${quoteIdentifier(column)} IS ?`).join(" AND ")}`
              )
              .get(...key) as Record<string, import("./driver").NativeScalar> | undefined;
            const complete = (items: CapturedRow["oldValues"]) =>
              Object.fromEntries(
                table.columns.map((column, index) => {
                  const value = items[index] === undefined ? current?.[column.name] : items[index];
                  return [column.name, value === undefined ? sqlValue(null) : sqlValue(value)];
                })
              );
            const before = complete(row.oldValues),
              after = complete(row.newValues);
            for (const field of fields) {
              const projected = this.codecs[field.codec!]!.projectedSql!;
              if (
                (row.operation === "insert" || projected(before)) &&
                (row.operation === "delete" || projected(after))
              )
                for (const column of field.columns) dynamic.add(column);
            }
          }
          const ignored = (index: number) =>
            table?.columnScopes[table.columns[index]?.name ?? ""] === "projection" ||
            dynamic.has(table?.columns[index]?.name ?? "");
          if (
            row.operation === "update" &&
            !row.newValues.some(
              (value, index) => !row.primaryKey[index] && !ignored(index) && value !== undefined
            )
          )
            return [];
          const values = (items: CapturedRow["oldValues"]) =>
            items.map((value, index) =>
              ignored(index) ? ["projection"] : value === undefined ? ["missing"] : sqlValue(value)
            );
          return [
            canonicalJson([
              row.table,
              row.operation,
              row.primaryKey,
              values(row.oldValues),
              values(row.newValues),
            ]),
          ];
        })
        .sort()
    );
  }
  refreshDay(): readonly string[] {
    const refresh = this.#projector?.refreshDay;
    if (!refresh) throw new Error("当前派生端口不支持跨日刷新");
    return this.applyChecked(refresh);
  }
  apply(
    changedFacts: readonly CapturedRow[] | undefined,
    before?: Uint8Array,
    logicalTables?: ReadonlySet<string>
  ): readonly string[] {
    const projector = this.#projector;
    if (this.#pending === "day" && changedFacts?.length === 0 && before === undefined)
      return this.refreshDay();
    if (!projector || (!this.pending && changedFacts?.length === 0)) {
      this.changeset = undefined;
      return [];
    }
    // 直到原事务成功才清空，失败重试必须再次覆盖已接续的本机修改。
    const inputs =
      this.#pending || !changedFacts
        ? undefined
        : this.#captured.length
          ? [...this.#captured, ...changedFacts]
          : changedFacts;
    return this.applyChecked(
      () =>
        projector.apply(
          inputs,
          before === undefined ? "materialization" : "capture",
          this.pending ? undefined : logicalTables
        ),
      before
    );
  }
  private applyChecked(project: () => readonly string[], before?: Uint8Array): readonly string[] {
    if (!this.driver.db.inTransaction) throw new Error("复制派生更新必须在原事务内执行");
    this.changeset = undefined;
    this.#local = undefined;
    let tables: readonly string[] = [];
    let missingReceipt = false;
    let changed = false;
    const schema = this.driver.db.pragma("schema_version", { simple: true });
    const changes = replicaDataChanges(this.driver.db);
    const apply = () => {
      const result = project();
      if (!Array.isArray(result) || result.some(table => !this.tables.includes(table)))
        throw new Error("复制派生更新未返回声明内的变更表");
      if (this.driver.db.pragma("schema_version", { simple: true }) !== schema)
        throw new Error("复制派生更新不能改变结构");
      changed = replicaDataChanges(this.driver.db) !== changes;
      missingReceipt = changed && !result.length;
      // 原业务可能已经写好投影，仍须保留其读取失效回执。
      tables = [...new Set(result)].sort();
    };
    if (before !== undefined) {
      apply();
      const after = this.driver.take();
      if (!after.equals(before) && this.facts(before) !== this.facts(after))
        throw new Error("复制派生更新意外修改事实，原事务已拒绝");
    } else {
      this.driver.start(this.profile.tables.map(table => table.name));
      try {
        apply();
        const changeset = this.driver.take();
        if (this.facts(changeset) !== "[]")
          throw new Error("复制派生更新意外修改事实，原事务已拒绝");
        this.changeset = changeset;
      } finally {
        this.driver.stop();
      }
    }
    if (missingReceipt) throw new Error("复制派生更新遗漏变更表回执");
    return before === undefined && !changed ? [] : tables;
  }
}

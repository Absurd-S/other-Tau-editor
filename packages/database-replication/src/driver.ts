import type Database from "better-sqlite3";
import { isReplicaBytes, Buffer } from "./bytes";
import { canonicalJson, sqlValue } from "@tau/db-schema/replication";
import { diagnoseReplicaDatabase } from "./diagnostics";
import { encodeStoredKey } from "./stored-values";
import { withReplicaInstallScope } from "./install-scope";

export class ReplicaApplyError extends Error {
  constructor(readonly status: number) {
    super(`同步原生回放失败: ${status}`);
  }
}

export type NativeScalar = null | bigint | number | string | Uint8Array;
export type ReplicaChangesetRead = (capacity: number) => Uint8Array;
export const REPLICA_STREAM_CHUNK_BYTES = 512 * 1024;
export interface CapturedRow {
  readonly retained?: true;
  readonly table: string;
  readonly operation: "insert" | "update" | "delete";
  readonly indirect: boolean;
  readonly primaryKey: readonly boolean[];
  readonly oldValues: readonly (NativeScalar | undefined)[];
  readonly newValues: readonly (NativeScalar | undefined)[];
}
export interface StreamedCapturedRow extends CapturedRow {
  readonly textBytes: {
    readonly oldValues: readonly (Uint8Array | undefined)[];
    readonly newValues: readonly (Uint8Array | undefined)[];
  };
}
export interface ReplicaDriverRuntime {
  readonly database: Database.Database;
  readonly copyFactTable?: (mirror: Database.Database, name: string) => void;
  readonly verifiedImage?: (
    scope: string,
    context: string,
    operation: "read" | "save",
    evidence?: { tail?: string }
  ) => boolean | "day-changed";
  command(name: string, input?: unknown): unknown;
  fork(input?: string | Uint8Array): ReplicaDriver;
  scratch?(): ReplicaDriver;
  readonly pages?: {
    /** 共享同一原生页租约的私有分支使用相同身份，提交水位仍须另行核验。 */
    readonly lease?: object;
    fork(): ReplicaDriver;
    valid(): boolean;
    failure?(): Error | undefined;
  };
  stamp(): string;
  readTables<T>(body: () => T): { value: T; tables: readonly string[] };
}

/** SQL复制端口；宿主负责实际SQLite连接和原生调用。 */
export class ReplicaDriver {
  /** 水位只作等值比较，宿主可给诊断提供不含水位原值的失效原因。 */
  readonly stampChange?: (
    before: string,
    after: string
  ) => "schema-changed" | "external-commit" | "connection-changes";
  readonly db: Database.Database;
  mode = 1;
  constructor(private readonly runtime: ReplicaDriverRuntime) {
    this.db = runtime.database;
    this.db.defaultSafeIntegers();
    this.db.pragma("foreign_keys=ON");
    this.db.function("tau_replica_mode", () => this.mode);
    if (runtime.copyFactTable)
      this.db.function(
        "tau_replica_integer_key",
        { directOnly: true, deterministic: true, safeIntegers: true },
        (id: unknown) => (typeof id === "bigint" ? encodeStoredKey([sqlValue(id)]) : null)
      );
  }
  fork(input?: string | Uint8Array): ReplicaDriver {
    return this.runtime.fork(input);
  }
  get pages() {
    return this.runtime.pages;
  }
  scratch(): ReplicaDriver {
    return this.runtime.scratch?.() ?? this.fork();
  }
  private command(name: string, input?: unknown): unknown {
    return this.runtime.command(name, input);
  }
  start(tables: readonly string[]): void {
    this.command("start", tables);
  }
  stop(): void {
    this.command("stop");
  }
  take(): Buffer {
    const bytes = this.command("take");
    if (!Buffer.isBuffer(bytes)) throw new Error("同步捕获载荷无效");
    return bytes;
  }
  startDelta(tables: readonly string[]): void {
    this.command("startDelta", tables);
  }
  takeDelta(): Buffer {
    const bytes = this.command("takeDelta");
    if (!Buffer.isBuffer(bytes)) throw new Error("设备事务增量载荷无效");
    return bytes;
  }
  stopDelta(): void {
    this.command("stopDelta");
  }
  writeChanges(write: (bytes: Uint8Array) => void): void {
    this.command("writeChanges", this.streamWrite(write));
  }
  writeDelta(write: (bytes: Uint8Array) => void): void {
    this.command("writeDelta", this.streamWrite(write));
  }
  private streamWrite(write: (bytes: Uint8Array) => void): (bytes: Uint8Array) => void {
    return bytes => {
      if (!isReplicaBytes(bytes) || !bytes.length || bytes.length > REPLICA_STREAM_CHUNK_BYTES)
        throw new Error("变化流输出超出预算或返回无效字节");
      assertSynchronous(write(bytes));
    };
  }
  private streamRead(read: ReplicaChangesetRead): ReplicaChangesetRead {
    return capacity => {
      const limit = Math.min(capacity, REPLICA_STREAM_CHUNK_BYTES);
      if (!Number.isSafeInteger(limit) || limit <= 0) throw new Error("变化流读取预算无效");
      const bytes = read(limit);
      if (!isReplicaBytes(bytes) || bytes.length > limit)
        throw new Error("变化流读取超出预算或返回无效字节");
      return Buffer.from(bytes);
    };
  }
  visitChanges(read: ReplicaChangesetRead, visit: (row: StreamedCapturedRow) => void): void {
    this.command("visitChanges", {
      read: this.streamRead(read),
      visit: (row: StreamedCapturedRow) => {
        validateCapturedRow(row);
        for (const values of ["oldValues", "newValues"] as const) {
          const bytes = row.textBytes?.[values];
          if (
            !Array.isArray(bytes) ||
            bytes.length !== row[values].length ||
            row[values].some((value, index) =>
              typeof value === "string" ? !isReplicaBytes(bytes[index]) : bytes[index] !== undefined
            )
          )
            throw new Error("变化流缺少原始SQLite文本字节");
        }
        assertSynchronous(visit(row));
      },
    });
  }
  applyChanges(read: ReplicaChangesetRead): void {
    withReplicaInstallScope(this.db, () => {
      const value = this.command("applyChanges", this.streamRead(read));
      if (!value || typeof value !== "object" || Reflect.get(value, "status") !== 0)
        throw new Error("同步原生变化流回放失败");
    });
  }
  inspect(bytes: Uint8Array): readonly CapturedRow[] {
    const rows = this.command("inspect", Buffer.from(bytes));
    if (!Array.isArray(rows)) throw new Error("同步捕获行无效");
    for (const row of rows) validateCapturedRow(row);
    return rows as CapturedRow[];
  }
  diff(before: Uint8Array, tables: readonly string[]): Buffer {
    const result = this.command("diff", { before: Buffer.from(before), tables });
    if (!Buffer.isBuffer(result)) throw new Error("同步差量无效");
    return result;
  }
  writeDifference(
    before: Uint8Array,
    tables: readonly string[],
    write: (bytes: Uint8Array) => void
  ): void {
    this.command("writeDifference", {
      before: Buffer.from(before),
      tables,
      write: this.streamWrite(write),
    });
  }
  apply(bytes: Uint8Array): void {
    withReplicaInstallScope(this.db, () => {
      const value = this.command("apply", Buffer.from(bytes));
      if (!value || typeof value !== "object" || !Object.hasOwn(value, "status"))
        throw new Error("同步回放回执无效");
      const status: unknown = Reflect.get(value, "status");
      if (status !== 0) {
        const conflicts: unknown = Reflect.get(value, "conflicts");
        const first: unknown = Array.isArray(conflicts) ? conflicts[0] : undefined;
        const conflict = first && typeof first === "object" ? first : undefined;
        diagnoseReplicaDatabase(this.db, "commit", "rollback", {
          sqliteCode: typeof status === "number" ? status : undefined,
          conflicts: Array.isArray(conflicts) ? conflicts.length : undefined,
          table: conflict && Reflect.get(conflict, "table"),
          conflictType: conflict && Reflect.get(conflict, "type"),
        });
        if (typeof status !== "number") throw new Error("同步回放回执无效");
        throw new ReplicaApplyError(status);
      }
    });
  }
  /** 本机原始捕获已包含来源触发器结果；仅在隔离规划观察中还原。 */
  applyCaptured(bytes: Uint8Array, inverse = false): void {
    withReplicaInstallScope(this.db, () => {
      const value = this.command(
        inverse ? "applyInverseCaptured" : "applyCaptured",
        Buffer.from(bytes)
      );
      if (!value || typeof value !== "object" || Reflect.get(value, "status") !== 0)
        throw new Error("本机捕获还原失败，原批次保留");
    });
  }
  get copyFactTable() {
    return this.runtime.copyFactTable;
  }
  get verifiedImage() {
    return this.runtime.verifiedImage;
  }
  stamp(): string {
    return this.runtime.stamp();
  }
  applyVerified(bytes: Uint8Array, tables: readonly string[]): void {
    this.runVerified(this.inspect(bytes), tables, () => this.apply(bytes));
  }
  runVerified(
    expectedRows: readonly CapturedRow[],
    tables: readonly string[],
    body: () => void
  ): void {
    const normalized = (rows: readonly CapturedRow[]) =>
      rows
        .map(row =>
          canonicalJson([
            row.table,
            row.operation,
            row.primaryKey,
            row.oldValues.map(value => (value === undefined ? ["missing"] : sqlValue(value))),
            row.newValues.map(value => (value === undefined ? ["missing"] : sqlValue(value))),
          ])
        )
        .sort();
    const expected = normalized(expectedRows);
    this.start(tables);
    try {
      body();
      if (canonicalJson(normalized(this.inspect(this.take()))) !== canonicalJson(expected))
        throw new Error("复制安装产生未计划的事实副作用，保留原输入并回滚");
    } finally {
      this.stop();
    }
  }
  readTables<T>(body: () => T): { value: T; tables: readonly string[] } {
    return this.runtime.readTables(body);
  }
  close(): void {
    this.db.close();
  }
}

function validateCapturedRow(row: CapturedRow): void {
  if (
    !row ||
    typeof row !== "object" ||
    typeof row.table !== "string" ||
    !["insert", "update", "delete"].includes(row.operation) ||
    !Array.isArray(row.primaryKey) ||
    !row.primaryKey.every((key: unknown) => typeof key === "boolean") ||
    !Array.isArray(row.oldValues) ||
    !Array.isArray(row.newValues)
  )
    throw new Error("同步原生行格式无效");
  if (
    row.oldValues.length !== row.primaryKey.length ||
    row.newValues.length !== row.primaryKey.length
  )
    throw new Error("同步原生行列数无效");
  for (const value of [...row.oldValues, ...row.newValues])
    if (
      value !== undefined &&
      value !== null &&
      typeof value !== "bigint" &&
      typeof value !== "number" &&
      typeof value !== "string" &&
      !isReplicaBytes(value) &&
      !Buffer.isBuffer(value)
    )
      throw new Error("同步原生值无效");
}

function assertSynchronous(value: unknown): void {
  if (value && typeof value === "object" && typeof Reflect.get(value, "then") === "function")
    throw new Error("变化流回调不能等待异步工作");
}

import { Buffer, encodeUtf8, decodeUtf8 } from "./bytes";
import type Database from "better-sqlite3";
import {
  canonicalJson,
  compareText,
  readLogicalRows,
  referenceKey,
  valueReferences,
} from "@tau/db-schema/replication";
import type {
  LogicalRow,
  ReplicaEvent,
  ReplicationProfile,
  RowReference,
  SqlValue,
} from "@tau/db-schema/replication";
import type { IdentityBinding } from "./physical";
import { decodeStoredKey, storedKeyCandidates } from "./stored-values";
import { decodeStoredRow, encodeStoredRow, type StoredReplicaRow } from "./row-encoding";
import { storedPayloadSizeSql } from "./stored-payload";
import { readReplicaRowWitness, replicaRowWitnesses } from "./row-witness";

export const LEGACY_ROW_STORAGE_FORMAT = Buffer.from("replica-rows-v1");
export const PACKED_ROW_STORAGE_FORMAT = Buffer.from("replica-rows-v2");
export const ROW_STORAGE_FORMAT = Buffer.from("replica-rows-v3");
const rowColumns = "row_key,table_name,global_key,birth";
const textLiteral = (value: string) =>
  `json_extract('${JSON.stringify(value).replaceAll("'", "''")}','$')`;
export function replicaRowsRange(table: string, key?: string): readonly [string, string] {
  const prefix = JSON.stringify(key === undefined ? [table] : [table, key]).slice(0, -1);
  return [prefix + ",", prefix + "-"];
}

/** 先读取长度再取载荷，行数相同的大历史页不能突破原生传输预算。 */
export function replicaRowsPageSql(
  projection: "baseline" | "COALESCE(materialized,baseline)" | "materialized",
  size: number,
  after?: string,
  range?: readonly [string, string]
): string {
  if (
    !["baseline", "COALESCE(materialized,baseline)", "materialized"].includes(projection) ||
    !Number.isSafeInteger(size) ||
    size < 1 ||
    size > 1000 ||
    (after !== undefined && typeof after !== "string")
  )
    throw new Error("复制分页参数无效");
  const bytes = storedPayloadSizeSql(projection),
    cursor = after === undefined ? "" : `AND row_key>${textLiteral(after)}`;
  const scope = range
    ? `AND row_key>=${textLiteral(range[0])} AND row_key<${textLiteral(range[1])}`
    : "";
  return `WITH candidates AS MATERIALIZED (
    SELECT row_key,${bytes} AS bytes FROM replica_rows WHERE ${projection} IS NOT NULL ${cursor} ${scope} ORDER BY row_key LIMIT ${size}
  ), bounded AS (
    SELECT row_key,SUM(bytes+1) OVER(ORDER BY row_key) AS bytes FROM candidates
  ) SELECT ${rowColumns},${projection} AS payload FROM replica_rows WHERE row_key IN (
    SELECT row_key FROM bounded WHERE bytes<=${4 * 1024 * 1024 - 1} OR row_key=(SELECT MIN(row_key) FROM candidates)
  ) ORDER BY row_key`;
}

/** 逻辑版本按行耐久保存，普通写入不重写全库状态大对象。 */
export class ReplicaRows {
  private dictionaryId: string | undefined;
  private dictionaryBytes: Buffer | undefined;
  private readonly statements = new Map<string, Database.Statement>();
  constructor(
    readonly db: Database.Database,
    readonly profile: ReplicationProfile,
    private readonly readRows?: (input: unknown, kind: "baseline" | "current") => LogicalRow[],
    private readonly checkpointIdentity?: () => string
  ) {}
  private statement(sql: string): Database.Statement {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = this.db.prepare(sql);
      this.statements.set(sql, statement);
    }
    return statement;
  }
  private dictionary = (): Buffer | undefined => {
    let id = this.checkpointIdentity?.();
    if (id === undefined) {
      if (this.dictionaryId !== undefined) return this.dictionaryBytes;
      const bytes = this.db
        .prepare("SELECT checkpoint FROM replica_state WHERE id='main'")
        .pluck()
        .get();
      if (bytes === undefined) return;
      if (!(bytes instanceof Uint8Array || Buffer.isBuffer(bytes)))
        throw new Error("复制检查点头部损坏");
      const value: unknown = JSON.parse(decodeUtf8(bytes));
      if (!value || typeof value !== "object" || typeof Reflect.get(value, "id") !== "string")
        throw new Error("复制检查点身份缺失");
      id = Reflect.get(value, "id") as string;
    }
    if (id !== this.dictionaryId) {
      this.dictionaryId = id;
      this.dictionaryBytes = encodeUtf8(id);
    }
    return this.dictionaryBytes;
  };
  private decode(record: StoredReplicaRow, kind: "baseline" | "current" = "current"): LogicalRow {
    const input = [this.decodeRaw(record)];
    const row = (
      this.readRows ? this.readRows(input, kind) : readLogicalRows(input, this.profile)
    )[0];
    if (!row) throw new Error("复制行状态丢失");
    return row;
  }
  private decodeRaw(record: StoredReplicaRow): unknown {
    return decodeStoredRow(
      record,
      this.dictionary,
      0xffffffff,
      replicaRowWitnesses(this.db)?.restore
    );
  }
  private encode(row: LogicalRow, kind: "baseline" | "current"): Buffer {
    return (
      replicaRowWitnesses(this.db)?.encode(row, kind) ?? encodeStoredRow(row, this.dictionary())
    );
  }
  current(ref: RowReference): LogicalRow | undefined {
    const record = this.statement(
      `SELECT ${rowColumns},COALESCE(materialized,baseline) AS payload FROM replica_rows WHERE row_key=?`
    ).get(referenceKey(ref)) as StoredReplicaRow | undefined;
    return record && this.decode(record);
  }
  baseline(ref: RowReference): LogicalRow | undefined {
    const record = this.statement(
      `SELECT ${rowColumns},baseline AS payload FROM replica_rows WHERE row_key=? AND baseline IS NOT NULL`
    ).get(referenceKey(ref)) as StoredReplicaRow | undefined;
    return record && this.decode(record, "baseline");
  }
  retainFullSnapshot(ref: RowReference): void {
    if (!this.db.inTransaction) throw new Error("未知状态的逻辑原件保全需要外层事务");
    const record = this.statement(
      `SELECT ${rowColumns},baseline,materialized FROM replica_rows WHERE row_key=?`
    ).get(referenceKey(ref)) as
      | (Omit<StoredReplicaRow, "payload"> & {
          baseline: Buffer | null;
          materialized: Buffer | null;
        })
      | undefined;
    if (!record) return;
    const expand = (payload: Buffer | null) =>
      payload && readReplicaRowWitness(payload)
        ? encodeStoredRow(this.decodeRaw({ ...record, payload }) as LogicalRow, this.dictionary())
        : payload;
    const baseline = expand(record.baseline),
      materialized = expand(record.materialized);
    if (baseline !== record.baseline || materialized !== record.materialized)
      this.statement("UPDATE replica_rows SET baseline=?,materialized=? WHERE row_key=?").run(
        baseline,
        materialized,
        record.row_key
      );
  }
  currentCount(): number {
    const count = Number(this.db.prepare("SELECT count(*) FROM replica_rows").pluck().get());
    if (!Number.isSafeInteger(count)) throw new Error("复制当前行数超出范围");
    return count;
  }
  byReference(ref: RowReference): IdentityBinding | undefined {
    const local = this.statement(
      "SELECT local_key FROM replica_identity WHERE table_name=? AND global_key=? AND birth=?"
    )
      .pluck()
      .get(ref.table, ref.key, ref.birth);
    if (local === undefined) return undefined;
    return { ref, local: decodeStoredKey(local) };
  }
  baselineCount(): number {
    const count = Number(
      this.db.prepare("SELECT count(*) FROM replica_rows WHERE baseline IS NOT NULL").pluck().get()
    );
    if (!Number.isSafeInteger(count)) throw new Error("复制基线行数超出范围");
    return count;
  }
  *baselinePages(size = 500): Generator<LogicalRow[]> {
    yield* this.pages("baseline", size);
  }
  *currentPages(size = 500, table?: string): Generator<LogicalRow[]> {
    yield* this.pages(
      "COALESCE(materialized,baseline)",
      size,
      table === undefined ? undefined : replicaRowsRange(table)
    );
  }
  /** 全范围只读核验不依赖引用排序，连续读取避免每页重新查询逻辑索引。 */
  *scanCurrentPages(size = 500): Generator<LogicalRow[]> {
    if (!Number.isSafeInteger(size) || size < 1 || size > 1000) throw new Error("复制分页大小无效");
    const projection = "COALESCE(materialized,baseline)",
      records = this.statement(
        `SELECT ${rowColumns},${projection} AS payload,${storedPayloadSizeSql(projection)} AS bytes FROM replica_rows WHERE ${projection} IS NOT NULL`
      ).iterate() as Iterable<StoredReplicaRow & { bytes: bigint }>;
    let page: LogicalRow[] = [],
      bytes = 0;
    for (const record of records) {
      const length = Number(record.bytes);
      if (!Number.isSafeInteger(length) || length < 1) throw new Error("复制行长度无效");
      if (page.length && (page.length === size || bytes + length + 1 > 4 * 1024 * 1024 - 1)) {
        yield page;
        page = [];
        bytes = 0;
      }
      page.push(this.decode(record));
      bytes += length + 1;
    }
    if (page.length) yield page;
  }
  *modifiedRows(): Generator<LogicalRow> {
    for (const page of this.pages("materialized", 64)) yield* page;
  }
  *inTable(table: string): Generator<LogicalRow> {
    for (const page of this.pages("COALESCE(materialized,baseline)", 500, replicaRowsRange(table)))
      yield* page;
  }
  private *pages(
    projection: "baseline" | "COALESCE(materialized,baseline)" | "materialized",
    size: number,
    range?: readonly [string, string]
  ): Generator<LogicalRow[]> {
    if (!Number.isSafeInteger(size) || size < 1 || size > 1000) throw new Error("复制分页大小无效");
    let after: string | undefined;
    for (;;) {
      const page = this.db
        .prepare(replicaRowsPageSql(projection, size, after, range))
        .all() as StoredReplicaRow[];
      if (!page.length) return;
      after = page.at(-1)?.row_key;
      yield page.map(row => this.decode(row, projection === "baseline" ? "baseline" : "current"));
    }
  }
  stage(rows: readonly LogicalRow[]): number {
    const find = this.db.prepare(
      `SELECT ${rowColumns},baseline AS payload FROM replica_rows WHERE row_key=? AND baseline IS NOT NULL`
    );
    const insert = this.db.prepare(
      "INSERT INTO replica_rows(row_key,table_name,global_key,birth,baseline) VALUES(?,?,?,?,?)"
    );
    let count = 0;
    for (const row of rows) {
      const key = referenceKey(row.ref),
        bytes = this.encode(row, "baseline");
      const known = find.get(key) as StoredReplicaRow | undefined;
      if (known) {
        if (canonicalJson(this.decodeRaw(known)) !== canonicalJson(row))
          throw new Error("重复的检查点行内容不同，保留已接纳数据");
      } else {
        insert.run(key, row.ref.table, row.ref.key, row.ref.birth, bytes);
        count++;
      }
    }
    return count;
  }
  all(kind: "baseline" | "current"): LogicalRow[] {
    const projection = kind === "baseline" ? "baseline" : "COALESCE(materialized,baseline)";
    const values = this.statement(
      `SELECT ${rowColumns},${projection} AS payload FROM replica_rows WHERE ${projection} IS NOT NULL ORDER BY row_key`
    ).all() as StoredReplicaRow[];
    return values.map(row => this.decode(row, kind));
  }
  lifetimes(ref: RowReference): LogicalRow[] {
    const values = this.db
      .prepare(
        `SELECT ${rowColumns},COALESCE(materialized,baseline) AS payload FROM replica_rows WHERE row_key>=? AND row_key<? AND COALESCE(materialized,baseline) IS NOT NULL`
      )
      .all(...replicaRowsRange(ref.table, ref.key)) as StoredReplicaRow[];
    return values.map(row => this.decode(row));
  }
  binding(table: string, key: readonly SqlValue[]): IdentityBinding | undefined {
    const find = this.statement(
      "SELECT global_key,birth FROM replica_identity WHERE table_name=? AND local_key=?"
    );
    let value: { global_key: string; birth: string } | undefined;
    for (const candidate of storedKeyCandidates(key)) {
      const match = find.get(table, candidate) as typeof value;
      if (!match) continue;
      if (value && (value.global_key !== match.global_key || value.birth !== match.birth))
        throw new Error("REPLICA_IDENTITY_CONFLICT: 复制本机身份映射冲突，原材料保留");
      value = match;
    }
    return value && { ref: { table, key: value.global_key, birth: value.birth }, local: key };
  }
  referrers(ref: RowReference): LogicalRow[] {
    const owners = this.profile.tables.filter(table =>
      table.fields.some(field =>
        field.codecReferences?.some(
          reference => reference.targetTable === ref.table && reference.required
        )
      )
    );
    const found: LogicalRow[] = [];
    for (const table of owners) {
      for (const row of this.inTable(table.name)) {
        if (row.deleted) continue;
        if (
          table.fields.some(
            field =>
              field.codecReferences &&
              valueReferences(row.fields[field.id]?.value ?? { kind: "values", values: [] }).some(
                reference =>
                  reference.required && referenceKey(reference.target) === referenceKey(ref)
              )
          )
        )
          found.push(row);
      }
    }
    return found;
  }
  relevant(
    events: readonly ReplicaEvent[],
    previousRows: Iterable<LogicalRow> = [],
    validationReads: ReadonlyMap<string, ReadonlySet<string>> = new Map()
  ): {
    baseline: LogicalRow[];
    current: LogicalRow[];
    bindings: IdentityBinding[];
  } {
    let validationBacklinks: Map<string, LogicalRow[]> | undefined;
    const validationOwners = (ref: RowReference) => {
      if (![...validationReads.values()].some(reads => reads.has(ref.table))) return [];
      if (!validationBacklinks) {
        validationBacklinks = new Map();
        const owners = this.profile.tables.filter(table => validationReads.has(table.name));
        for (const table of owners)
          for (const row of this.inTable(table.name)) {
            if (row.deleted) continue;
            const targets = new Set<string>();
            for (const field of Object.values(row.fields))
              for (const reference of valueReferences(field.value))
                if (
                  reference.required &&
                  validationReads.get(table.name)?.has(reference.target.table)
                )
                  targets.add(referenceKey(reference.target));
            for (const key of targets) {
              const list = validationBacklinks.get(key) ?? [];
              list.push(row);
              validationBacklinks.set(key, list);
            }
          }
      }
      return validationBacklinks.get(referenceKey(ref)) ?? [];
    };
    const queue: RowReference[] = [];
    for (const row of previousRows) {
      queue.push(row.ref);
      for (const field of Object.values(row.fields))
        for (const reference of valueReferences(field.value)) queue.push(reference.target);
    }
    for (const event of events)
      for (const mutation of event.mutations) {
        queue.push(mutation.row);
        if (mutation.kind === "delete")
          for (const owner of this.referrers(mutation.row)) queue.push(owner.ref);
        if (mutation.kind === "restore" && mutation.previous) queue.push(mutation.previous);
        if (mutation.kind !== "delete")
          for (const value of Object.values(mutation.fields))
            for (const reference of valueReferences(value)) queue.push(reference.target);
      }
    const seen = new Set<string>(),
      baseline = new Map<string, LogicalRow>(),
      current = new Map<string, LogicalRow>(),
      bindings = new Map<string, IdentityBinding>();
    const related = this.db.prepare(
      `SELECT ${rowColumns},baseline,COALESCE(materialized,baseline) AS payload FROM replica_rows WHERE row_key>=? AND row_key<?`
    );
    const identity = this.db
      .prepare(
        "SELECT local_key FROM replica_identity WHERE table_name=? AND global_key=? AND birth=?"
      )
      .pluck();
    for (let index = 0; index < queue.length; index++) {
      const ref = queue[index];
      if (!ref || seen.has(referenceKey(ref))) continue;
      seen.add(referenceKey(ref));
      for (const owner of validationOwners(ref)) queue.push(owner.ref);
      const local = identity.get(ref.table, ref.key, ref.birth);
      if (local !== undefined) {
        bindings.set(referenceKey(ref), { ref, local: decodeStoredKey(local) });
      }
      for (const value of related.all(
        ...replicaRowsRange(ref.table, ref.key)
      ) as (StoredReplicaRow & {
        baseline: Buffer | null;
      })[]) {
        for (const [kind, bytes] of [
          ["baseline", value.baseline],
          ["current", value.payload],
        ] as const) {
          if (!bytes) continue;
          const row = this.decode({ ...value, payload: bytes }, kind),
            key = referenceKey(row.ref);
          (kind === "baseline" ? baseline : current).set(key, row);
          queue.push(row.ref);
          for (const field of Object.values(row.fields))
            for (const reference of valueReferences(field.value)) queue.push(reference.target);
        }
      }
    }
    const sorted = (rows: Iterable<LogicalRow>) =>
      [...rows].sort((left, right) => compareText(referenceKey(left.ref), referenceKey(right.ref)));
    return {
      baseline: sorted(baseline.values()),
      current: sorted(current.values()),
      bindings: [...bindings.values()],
    };
  }
  seed(rows: readonly LogicalRow[]): void {
    const insert = this.db.prepare(
      "INSERT INTO replica_rows(row_key,table_name,global_key,birth,baseline) VALUES(?,?,?,?,?)"
    );
    for (const row of rows)
      insert.run(
        referenceKey(row.ref),
        row.ref.table,
        row.ref.key,
        row.ref.birth,
        this.encode(row, "baseline")
      );
  }
  save(rows: readonly LogicalRow[]): void {
    const find = this.db.prepare(
      `SELECT ${rowColumns},baseline,COALESCE(materialized,baseline) AS payload FROM replica_rows WHERE row_key=?`
    );
    const insert = this.db.prepare(
      "INSERT INTO replica_rows(row_key,table_name,global_key,birth,materialized) VALUES(?,?,?,?,?)"
    );
    const update = this.db.prepare("UPDATE replica_rows SET materialized=? WHERE row_key=?");
    for (const row of rows) {
      const key = referenceKey(row.ref),
        canonical = canonicalJson(row);
      const known = find.get(key) as (StoredReplicaRow & { baseline: Buffer | null }) | undefined;
      if (known && canonicalJson(this.decodeRaw(known)) === canonical) continue;
      const baseline =
        known?.baseline !== undefined && known.baseline !== null
          ? canonicalJson(this.decodeRaw({ ...known, payload: known.baseline })) === canonical
          : false;
      const bytes = baseline ? null : this.encode(row, "current");
      if (known) update.run(bytes, key);
      else insert.run(key, row.ref.table, row.ref.key, row.ref.birth, bytes);
    }
  }
  replace(rows: readonly LogicalRow[], scope?: ReadonlySet<string>): void {
    const keep = new Set(rows.map(row => referenceKey(row.ref)));
    const created = scope
      ? [...scope].map(row_key => ({ row_key }))
      : (this.db.prepare("SELECT row_key FROM replica_rows WHERE baseline IS NULL").all() as {
          row_key: string;
        }[]);
    const remove = this.db.prepare("DELETE FROM replica_rows WHERE row_key=? AND baseline IS NULL");
    for (const row of created) if (!keep.has(row.row_key)) remove.run(row.row_key);
    this.save(rows);
  }
}

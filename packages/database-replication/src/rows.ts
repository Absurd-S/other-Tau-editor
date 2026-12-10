import { isReplicaBytes, Buffer, encodeUtf8, decodeUtf8 } from "./bytes";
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
import { ReplicaRowRecords } from "./row-records";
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
  range?: readonly [string, string],
  integer = false
): string {
  if (
    !["baseline", "COALESCE(materialized,baseline)", "materialized"].includes(projection) ||
    !Number.isSafeInteger(size) ||
    size < 1 ||
    size > 1000 ||
    (after !== undefined && typeof after !== "string")
  )
    throw new Error("复制分页参数无效");
  if (integer) {
    if (
      projection !== "baseline" ||
      range ||
      (after !== undefined && !/^(0|[1-9]\d*)$/.test(after))
    )
      throw new Error("复制基线分页参数无效");
    if (after !== undefined && BigInt(after) > 9223372036854775807n)
      throw new Error("复制基线分页游标超出范围");
    const cursor = after === undefined ? "" : `AND baseline_order>CAST('${after}'AS INTEGER)`;
    return `WITH candidates AS MATERIALIZED (
      SELECT id,baseline_order,${storedPayloadSizeSql("baseline")} AS bytes FROM replica_rows
      WHERE baseline IS NOT NULL AND baseline_order IS NOT NULL ${cursor} ORDER BY baseline_order LIMIT ${size}
    ),bounded AS(SELECT id,SUM(bytes+1)OVER(ORDER BY baseline_order)AS bytes FROM candidates)
    SELECT i.row_key AS encoded,i.table_name,r.baseline AS payload,CAST(r.baseline_order AS TEXT)AS cursor
    FROM replica_rows r JOIN replica_identity i ON i.id=r.id WHERE r.id IN(
      SELECT id FROM bounded WHERE bytes<=${4 * 1024 * 1024 - 1} OR id=(SELECT id FROM candidates ORDER BY baseline_order LIMIT 1)
    )ORDER BY r.baseline_order`;
  }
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
  private readonly records: ReplicaRowRecords;
  constructor(
    readonly db: Database.Database,
    readonly profile: ReplicationProfile,
    private readonly readRows?: (input: unknown, kind: "baseline" | "current") => LogicalRow[],
    private readonly checkpointIdentity?: () => string
  ) {
    this.records = new ReplicaRowRecords(db);
  }
  private dictionary = (): Buffer | undefined => {
    let id = this.checkpointIdentity?.();
    if (id === undefined) {
      if (this.dictionaryId !== undefined) return this.dictionaryBytes;
      let bytes = this.db
        .prepare("SELECT checkpoint FROM replica_state WHERE id='main'")
        .pluck()
        .get();
      if (bytes === undefined) {
        const staged = this.db
          .prepare(
            "SELECT encoding_id,payload FROM replica_inbox WHERE encoding_id GLOB 'bootstrap:*' AND status='received' LIMIT 2"
          )
          .all() as { encoding_id: string; payload: Uint8Array }[];
        if (staged.length > 1) throw new Error("复制检查点接纳头部不唯一，原材料保留");
        const pending = staged[0];
        if (pending) {
          const receipt: unknown = JSON.parse(decodeUtf8(pending.payload));
          const header: unknown =
            receipt && typeof receipt === "object" ? Reflect.get(receipt, "header") : undefined;
          if (
            !header ||
            typeof header !== "object" ||
            typeof Reflect.get(header, "id") !== "string" ||
            pending.encoding_id !== `bootstrap:${Reflect.get(header, "id")}`
          )
            throw new Error("复制检查点接纳头部无效，原材料保留");
          bytes = encodeUtf8(canonicalJson(header));
        }
      }
      if (bytes === undefined) return;
      if (!(isReplicaBytes(bytes) || Buffer.isBuffer(bytes))) throw new Error("复制检查点头部损坏");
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
    const row = this.records.get(ref, "COALESCE(materialized,baseline)");
    return row && this.decode(row);
  }
  baseline(ref: RowReference): LogicalRow | undefined {
    const row = this.records.get(ref, "baseline");
    return row && this.decode(row, "baseline");
  }
  baselineRecord(ref: RowReference, maxBytes: number): StoredReplicaRow | undefined {
    const bytes = this.records.size(ref, "baseline");
    if (bytes === undefined) return;
    if (bytes < 1n || bytes > BigInt(maxBytes)) throw new Error("复制原基线载荷超过读取预算");
    return this.records.get(ref, "baseline");
  }
  retainFullSnapshot(ref: RowReference): void {
    if (!this.db.inTransaction) throw new Error("未知状态的逻辑原件保全需要外层事务");
    const record = this.records.pair(ref);
    if (!record) return;
    const expand = (payload: Buffer | null) =>
      payload && readReplicaRowWitness(payload)
        ? encodeStoredRow(this.decodeRaw({ ...record, payload }) as LogicalRow, this.dictionary())
        : payload;
    const baseline = expand(record.baseline),
      materialized = expand(record.materialized);
    if (baseline !== record.baseline || materialized !== record.materialized)
      this.records.update(ref, baseline, materialized);
  }
  currentCount(): number {
    return this.records.count("current");
  }
  byReference(ref: RowReference): IdentityBinding | undefined {
    return this.records.identities.byReference(ref);
  }
  byReferences(refs: readonly RowReference[]): IdentityBinding[] {
    return this.records.identities.byReferences(refs);
  }
  baselineCount(): number {
    return this.records.count("baseline");
  }
  *baselinePages(size = 500, table?: string): Generator<LogicalRow[]> {
    yield* this.pages("baseline", size, table);
  }
  *currentPages(size = 500, table?: string): Generator<LogicalRow[]> {
    yield* this.pages("COALESCE(materialized,baseline)", size, table);
  }
  /** 全范围只读核验不依赖引用排序，连续读取避免每页重新查询逻辑索引。 */
  *scanCurrentPages(size = 500): Generator<LogicalRow[]> {
    if (!Number.isSafeInteger(size) || size < 1 || size > 1000) throw new Error("复制分页大小无效");
    const projection = "COALESCE(materialized,baseline)",
      records = this.records.scan(projection) as Iterable<StoredReplicaRow & { bytes: bigint }>;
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
    for (const page of this.pages("COALESCE(materialized,baseline)", 500, table)) yield* page;
  }
  private *pages(
    projection: "baseline" | "COALESCE(materialized,baseline)" | "materialized",
    size: number,
    table?: string,
    key?: string
  ): Generator<LogicalRow[]> {
    for (const page of this.records.pages(projection, size, table, key))
      yield page.map(row => this.decode(row, projection === "baseline" ? "baseline" : "current"));
  }
  stage(rows: readonly LogicalRow[]): number {
    let count = 0,
      ordinal = this.records.nextBaseline();
    for (const row of rows) {
      const known = this.records.get(row.ref, "baseline");
      if (known) {
        if (canonicalJson(this.decodeRaw(known)) !== canonicalJson(row))
          throw new Error("重复的检查点行内容不同，保留已接纳数据");
      } else {
        this.records.write(row.ref, "baseline", this.encode(row, "baseline"), ordinal++);
        count++;
      }
    }
    return count;
  }
  all(kind: "baseline" | "current"): LogicalRow[] {
    if (kind === "baseline") return [...this.baselinePages()].flat();
    return [...this.records.scan("COALESCE(materialized,baseline)")]
      .map(row => this.decode(row, kind))
      .sort((a, b) => compareText(referenceKey(a.ref), referenceKey(b.ref)));
  }
  lifetimes(ref: RowReference): LogicalRow[] {
    return [...this.records.scan("COALESCE(materialized,baseline)", ref.table, ref.key)].map(row =>
      this.decode(row)
    );
  }
  binding(table: string, key: readonly SqlValue[]): IdentityBinding | undefined {
    return this.records.identities.binding(table, key);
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
    for (let index = 0; index < queue.length; index++) {
      const ref = queue[index];
      if (!ref || seen.has(referenceKey(ref))) continue;
      seen.add(referenceKey(ref));
      for (const owner of validationOwners(ref)) queue.push(owner.ref);
      const local = this.byReference(ref);
      if (local) bindings.set(referenceKey(ref), local);
      for (const value of this.records.scan(
        "COALESCE(materialized,baseline)",
        ref.table,
        ref.key,
        true
      ) as Iterable<StoredReplicaRow & { baseline: Buffer | null }>) {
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
    let ordinal = this.records.nextBaseline();
    for (const row of rows)
      this.records.write(row.ref, "baseline", this.encode(row, "baseline"), ordinal++);
  }
  save(rows: readonly LogicalRow[]): void {
    for (const row of rows) {
      const canonical = canonicalJson(row),
        known = this.records.pair(row.ref);
      if (known && canonicalJson(this.decodeRaw(known)) === canonical) continue;
      const baseline =
        known?.baseline != null &&
        canonicalJson(this.decodeRaw({ ...known, payload: known.baseline })) === canonical;
      this.records.write(row.ref, "materialized", baseline ? null : this.encode(row, "current"));
    }
  }
  replace(rows: readonly LogicalRow[], scope?: ReadonlySet<string>): void {
    const keep = new Set(rows.map(row => referenceKey(row.ref)));
    const created = scope
      ? [...scope].map(key => {
          const [table, key_, birth] = JSON.parse(key) as [string, string, string];
          return { table, key: key_, birth };
        })
      : this.records.created();
    for (const ref of created) if (!keep.has(referenceKey(ref))) this.records.removeDerived(ref);
    this.save(rows);
  }
}

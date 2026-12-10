import type Database from "better-sqlite3";
import {
  canonicalJson,
  referenceKey,
  type RowReference,
  type SqlValue,
} from "@tau/db-schema/replication";
import type { IdentityBinding } from "./physical";
import { isReplicaBytes, Buffer, encodeUtf8, decodeUtf8 } from "./bytes";
import { createHash } from "./crypto";
import {
  damagedReplicaStorage,
  decodeStoredKey,
  encodeStoredKey,
  decodeStoredReference,
  encodeStoredReference,
  storedKeyCandidates,
  type StoredReferenceBasis,
  storedReferenceRange,
} from "./stored-values";

const layouts = new WeakMap<Database.Database, boolean>();
export function invalidateReplicaReferenceLayout(db: Database.Database): void {
  layouts.delete(db);
}
export function usesIntegerReplicaRows(db: Database.Database): boolean {
  const cached = layouts.get(db);
  if (cached !== undefined) return cached;
  const value = Boolean(
    db
      .prepare(
        "SELECT 1 FROM pragma_table_info('replica_rows')WHERE name='id' AND EXISTS(SELECT 1 FROM pragma_table_info('replica_identity')WHERE name='row_key')"
      )
      .get()
  );
  if (!db.inTransaction) layouts.set(db, value);
  return value;
}

export function decodeReplicaReferenceBasis(bytes: unknown): StoredReferenceBasis {
  if (!isReplicaBytes(bytes)) throw damagedReplicaStorage();
  const value: unknown = JSON.parse(decodeUtf8(bytes));
  if (!value || typeof value !== "object") throw damagedReplicaStorage();
  const basis = Reflect.get(value, "basis"),
    hash = Reflect.get(value, "sha256");
  if (
    Reflect.get(value, "version") !== 2 ||
    !basis ||
    typeof basis !== "object" ||
    typeof Reflect.get(basis, "sharedBirth") !== "string" ||
    hash !== createHash("sha256").update(canonicalJson(basis)).digest("hex")
  )
    throw damagedReplicaStorage();
  const tables: unknown = Reflect.get(basis, "tables");
  if (
    tables !== undefined &&
    (!Array.isArray(tables) ||
      tables.some(name => typeof name !== "string") ||
      new Set(tables).size !== tables.length)
  )
    throw damagedReplicaStorage();
  return Object.freeze({
    sharedBirth: Reflect.get(basis, "sharedBirth") as string,
    ...(tables === undefined ? {} : { tables: Object.freeze([...(tables as string[])]) }),
  });
}

export async function queryReplicaReferenceBasis(
  query: (sql: string) => Promise<readonly Record<string, unknown>[]>
): Promise<StoredReferenceBasis | undefined> {
  if (
    !(
      await query(
        "SELECT name FROM sqlite_schema WHERE name='replica_reference_basis' AND type='table'"
      )
    ).length
  )
    return;
  const bytes = (await query("SELECT material FROM replica_reference_basis WHERE id='main'"))[0]
    ?.material;
  return bytes === undefined ? undefined : decodeReplicaReferenceBasis(bytes);
}

export function writeReplicaReferenceBasis(
  db: Database.Database,
  basis: StoredReferenceBasis
): void {
  if (!db.inTransaction) throw new Error("复制引用基准需要外层事务");
  invalidateReplicaReferenceLayout(db);
  const material = encodeUtf8(
    canonicalJson({
      version: 2,
      basis,
      sha256: createHash("sha256").update(canonicalJson(basis)).digest("hex"),
    })
  );
  db.prepare("INSERT INTO replica_reference_basis(id,material)VALUES('main',?)").run(material);
}

function referenceMaterial(db: Database.Database): Record<string, unknown> {
  const bytes = db
    .prepare("SELECT material FROM replica_reference_basis WHERE id='main'")
    .pluck()
    .get();
  decodeReplicaReferenceBasis(bytes);
  const material: Record<string, unknown> = JSON.parse(decodeUtf8(bytes as Uint8Array));
  if (material.completed !== undefined && material.completed !== 2) throw damagedReplicaStorage();
  return material;
}

export function replicaReferenceStorageCompleted(db: Database.Database): boolean {
  return usesIntegerReplicaRows(db) && referenceMaterial(db).completed === 2;
}

export function completeReplicaReferenceStorage(db: Database.Database): void {
  if (!db.inTransaction || !usesIntegerReplicaRows(db))
    throw new Error("复制引用完成标记需要已迁移布局及外层事务");
  const material = referenceMaterial(db);
  if (material.completed === 2) return;
  db.prepare("UPDATE replica_reference_basis SET material=? WHERE id='main'").run(
    encodeUtf8(canonicalJson({ ...material, completed: 2 }))
  );
}

/** 原捕获队列与旧库按原布局读取，合并行为共用同一引擎。 */
export class ReplicaIdentities {
  readonly integerRows: boolean;
  private readonly basis: StoredReferenceBasis | undefined;
  private readonly statements = new Map<string, Database.Statement>();
  // 只复用编码，不缓存SQL行、身份归属或存在性。
  private readonly encoded = new Map<
    string,
    { table: string; birth: string; bytes: Buffer; cost: number }
  >();
  private encodedBytes = 0;
  constructor(readonly db: Database.Database) {
    this.integerRows = usesIntegerReplicaRows(db);
    if (this.integerRows)
      this.basis = decodeReplicaReferenceBasis(
        db.prepare("SELECT material FROM replica_reference_basis WHERE id='main'").pluck().get()
      );
  }
  statement(sql: string): Database.Statement {
    let value = this.statements.get(sql);
    if (!value) {
      value = this.db.prepare(sql);
      this.statements.set(sql, value);
    }
    return value;
  }
  key(ref: RowReference): Buffer {
    if (!this.basis) throw damagedReplicaStorage();
    const known = this.encoded.get(ref.key);
    if (known && known.table === ref.table && known.birth === ref.birth) {
      this.encoded.delete(ref.key);
      this.encoded.set(ref.key, known);
      return known.bytes;
    }
    const bytes = encodeStoredReference(ref, this.basis),
      cost = bytes.length + 2 * (ref.table.length + ref.key.length + ref.birth.length) + 256;
    const budget = 4 * 1024 * 1024;
    if (cost <= budget) {
      if (known) {
        this.encoded.delete(ref.key);
        this.encodedBytes -= known.cost;
      }
      while (this.encodedBytes + cost > budget) {
        const key = this.encoded.keys().next().value;
        if (key === undefined) break;
        this.encodedBytes -= this.encoded.get(key)!.cost;
        this.encoded.delete(key);
      }
      this.encoded.set(ref.key, { table: ref.table, birth: ref.birth, bytes, cost });
      this.encodedBytes += cost;
    }
    return bytes;
  }
  range(table: string, key?: string): readonly [Buffer, Buffer] {
    if (!this.basis) throw damagedReplicaStorage();
    return storedReferenceRange(table, key, this.basis);
  }
  reference(key: Uint8Array, table?: string): RowReference {
    if (!this.basis) throw damagedReplicaStorage();
    const ref = decodeStoredReference(key, this.basis);
    if (table !== undefined && ref.table !== table) throw damagedReplicaStorage();
    return ref;
  }
  address(ref: RowReference, create = false): bigint | string | undefined {
    if (!this.integerRows) return referenceKey(ref);
    const key = this.key(ref);
    const known = this.statement("SELECT id FROM replica_identity WHERE row_key=?")
      .safeIntegers()
      .pluck()
      .get(key);
    if (known !== undefined) return known as bigint;
    if (!create) return;
    if (!this.db.inTransaction) throw new Error("复制身份分配需要外层事务");
    const id = this.statement("INSERT INTO replica_rows DEFAULT VALUES")
      .safeIntegers()
      .run().lastInsertRowid;
    this.statement("INSERT INTO replica_identity(row_key,id,table_name)VALUES(?,?,?)").run(
      key,
      id,
      ref.table
    );
    return BigInt(id);
  }
  byReference(ref: RowReference): IdentityBinding | undefined {
    const local = this.integerRows
      ? this.statement("SELECT local_key FROM replica_identity WHERE row_key=?")
          .pluck()
          .get(this.key(ref))
      : this.statement(
          "SELECT local_key FROM replica_identity WHERE table_name=? AND global_key=? AND birth=?"
        )
          .pluck()
          .get(ref.table, ref.key, ref.birth);
    return local == null ? undefined : { ref, local: decodeStoredKey(local) };
  }
  byReferences(refs: readonly RowReference[]): IdentityBinding[] {
    if (!this.integerRows)
      return refs.flatMap(ref => {
        const binding = this.byReference(ref);
        return binding ? [binding] : [];
      });
    const requested = new Map(refs.map(ref => [this.key(ref).toString("hex"), ref]));
    const keys = [...requested.keys()],
      result: IdentityBinding[] = [];
    for (let start = 0; start < keys.length; start += 128) {
      const page = keys.slice(start, start + 128);
      const rows = this.statement(
        `SELECT row_key,table_name,local_key FROM replica_identity WHERE row_key IN(${page.map(() => "?").join(",")})`
      ).all(...page.map(key => Buffer.from(key, "hex"))) as {
        row_key: Uint8Array;
        table_name: string;
        local_key: Uint8Array | null;
      }[];
      for (const row of rows) {
        const ref = requested.get(Buffer.from(row.row_key).toString("hex"));
        if (!ref || row.table_name !== ref.table) throw damagedReplicaStorage();
        if (row.local_key !== null) result.push({ ref, local: decodeStoredKey(row.local_key) });
      }
    }
    return result;
  }
  binding(table: string, local: readonly SqlValue[]): IdentityBinding | undefined {
    const find = this.statement(
      this.integerRows
        ? "SELECT row_key FROM replica_identity WHERE table_name=? AND local_key=?"
        : "SELECT global_key,birth FROM replica_identity WHERE table_name=? AND local_key=?"
    );
    let result: RowReference | undefined;
    for (const candidate of this.integerRows
      ? [encodeStoredKey(local)]
      : storedKeyCandidates(local)) {
      const row = find.get(table, candidate) as
        | { row_key: Uint8Array; global_key: string; birth: string }
        | undefined;
      if (!row) continue;
      const ref = this.integerRows
        ? this.reference(row.row_key, table)
        : { table, key: row.global_key, birth: row.birth };
      if (result && referenceKey(ref) !== referenceKey(result))
        throw new Error("REPLICA_IDENTITY_CONFLICT: 复制本机身份映射冲突，原材料保留");
      result = ref;
    }
    return result && { ref: result, local };
  }
  persist(bindings: readonly IdentityBinding[]): void {
    for (const binding of bindings) {
      const known = this.binding(binding.ref.table, binding.local);
      if (known && referenceKey(known.ref) !== referenceKey(binding.ref))
        throw new Error("REPLICA_IDENTITY_CONFLICT: 复制本机身份映射冲突，原材料保留");
      const local = encodeStoredKey(binding.local);
      if (this.integerRows) {
        this.address(binding.ref, true);
        this.statement("UPDATE replica_identity SET local_key=? WHERE row_key=?").run(
          local,
          this.key(binding.ref)
        );
      } else
        this.statement(
          "INSERT INTO replica_identity(table_name,global_key,birth,local_key)VALUES(?,?,?,?) ON CONFLICT(table_name,global_key,birth)DO UPDATE SET local_key=excluded.local_key"
        ).run(binding.ref.table, binding.ref.key, binding.ref.birth, local);
    }
  }
  compactKeys(): void {
    type Record = {
      row_key: Uint8Array;
      table_name: string;
      global_key: string;
      birth: string;
      local_key: string | Uint8Array;
    };
    const select = this.integerRows
      ? "SELECT row_key,local_key FROM replica_identity WHERE local_key IS NOT NULL"
      : "SELECT table_name,global_key,birth,local_key FROM replica_identity WHERE 1";
    const order = this.integerRows ? "row_key" : "table_name,global_key,birth";
    const next = this.statement(
      `${select} AND ${this.integerRows ? "row_key>?" : "(table_name,global_key,birth)>(?,?,?)"} ORDER BY ${order} LIMIT 64`
    );
    const update = this.statement(
      this.integerRows
        ? "UPDATE replica_identity SET local_key=? WHERE row_key=?"
        : "UPDATE replica_identity SET local_key=? WHERE table_name=? AND global_key=? AND birth=?"
    );
    let page = this.statement(`${select} ORDER BY ${order} LIMIT 64`).all() as Record[];
    while (page.length) {
      for (const row of page) {
        const encoded = encodeStoredKey(decodeStoredKey(row.local_key));
        if (typeof row.local_key === "string" || !Buffer.from(row.local_key).equals(encoded))
          update.run(
            encoded,
            ...(this.integerRows ? [row.row_key] : [row.table_name, row.global_key, row.birth])
          );
      }
      const last = page.at(-1)!;
      page = next.all(
        ...(this.integerRows ? [last.row_key] : [last.table_name, last.global_key, last.birth])
      ) as Record[];
    }
  }
  all(): IdentityBinding[] {
    if (!this.integerRows)
      return (
        this.statement(
          "SELECT table_name,global_key,birth,local_key FROM replica_identity"
        ).all() as {
          table_name: string;
          global_key: string;
          birth: string;
          local_key: Uint8Array;
        }[]
      ).map(row => ({
        ref: { table: row.table_name, key: row.global_key, birth: row.birth },
        local: decodeStoredKey(row.local_key),
      }));
    return (
      this.statement(
        "SELECT row_key,table_name,local_key FROM replica_identity WHERE local_key IS NOT NULL"
      ).all() as {
        row_key: Uint8Array;
        table_name: string;
        local_key: Uint8Array;
      }[]
    ).map(row => ({
      ref: this.reference(row.row_key, row.table_name),
      local: decodeStoredKey(row.local_key),
    }));
  }
}

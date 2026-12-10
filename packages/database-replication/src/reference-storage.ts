import {
  canonicalJson,
  referenceKey,
  type RowReference,
  type SqlValue,
} from "@tau/db-schema/replication";
import type Database from "better-sqlite3";
import { Buffer, decodeUtf8, encodeUtf8, isReplicaBytes } from "./bytes";
import { createHash } from "./crypto";
import type { IdentityBinding } from "./physical";
import {
  damagedReplicaStorage,
  decodeStoredKey,
  decodeStoredReference,
  encodeStoredKey,
  encodeStoredReference,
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
  if (!usesIntegerReplicaRows(db)) return false;
  const exists = db.prepare("SELECT 1 FROM replica_reference_basis WHERE id='main'").get();
  if (!exists) {
    if (
      db.prepare("SELECT 1 FROM replica_identity LIMIT 1").get() ||
      db.prepare("SELECT 1 FROM replica_rows LIMIT 1").get()
    )
      throw damagedReplicaStorage();
    return false;
  }
  return referenceMaterial(db).completed === 2;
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
/** 紧凑身份映射与逻辑引用之间的唯一编解码边界。 */
export class ReplicaIdentities {
  private basisValue: StoredReferenceBasis | undefined;
  private readonly statements = new Map<string, Database.Statement>();
  // 只复用编码，不缓存SQL行、身份归属或存在性。
  private readonly encoded = new Map<
    string,
    {
      table: string;
      birth: string;
      bytes: Buffer;
      cost: number;
    }
  >();
  private encodedBytes = 0;
  constructor(readonly db: Database.Database) {}
  get initialized(): boolean {
    if (this.basisValue) return true;
    const bytes = this.db
      .prepare("SELECT material FROM replica_reference_basis WHERE id='main'")
      .pluck()
      .get();
    if (bytes !== undefined) {
      this.basisValue = decodeReplicaReferenceBasis(bytes);
      return true;
    }
    if (this.db.prepare("SELECT 1 FROM replica_identity LIMIT 1").get())
      throw damagedReplicaStorage();
    return false;
  }
  private get basis(): StoredReferenceBasis {
    if (!this.initialized) throw damagedReplicaStorage();
    return this.basisValue!;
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
    return storedReferenceRange(table, key, this.basis);
  }
  reference(key: Uint8Array, table?: string): RowReference {
    const ref = decodeStoredReference(key, this.basis);
    if (table !== undefined && ref.table !== table) throw damagedReplicaStorage();
    return ref;
  }
  address(ref: RowReference, create = false): bigint | string | undefined {
    if (!create && !this.initialized) return;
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
    if (!this.initialized) return;
    const local = this.statement("SELECT local_key FROM replica_identity WHERE row_key=?")
      .pluck()
      .get(this.key(ref));
    return local == null ? undefined : { ref, local: decodeStoredKey(local) };
  }
  byReferences(refs: readonly RowReference[]): IdentityBinding[] {
    if (!this.initialized) return [];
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
    if (!this.initialized) return;
    const find = this.statement(
      "SELECT row_key FROM replica_identity WHERE table_name=? AND local_key=?"
    );
    let result: RowReference | undefined;
    for (const candidate of [encodeStoredKey(local)]) {
      const row = find.get(table, candidate) as
        | {
            row_key: Uint8Array;
            global_key: string;
            birth: string;
          }
        | undefined;
      if (!row) continue;
      const ref = this.reference(row.row_key, table);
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
      {
        this.address(binding.ref, true);
        this.statement("UPDATE replica_identity SET local_key=? WHERE row_key=?").run(
          local,
          this.key(binding.ref)
        );
      }
    }
  }
  all(): IdentityBinding[] {
    if (!this.initialized) return [];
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

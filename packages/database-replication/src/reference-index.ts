import type Database from "better-sqlite3";
import {
  readReference,
  referenceKey,
  valueReferences,
  type LogicalRow,
  type ReplicationProfile,
  type RowReference,
} from "@tau/db-schema/replication";
import { replicaFieldReferencesTarget } from "./retention-roots";

/** 只索引已知字段的公开稳定引用，不解释存储类型的业务JSON。 */
export class ReplicaReferenceIndex {
  constructor(
    private readonly db: Database.Database,
    private readonly profile: ReplicationProfile
  ) {}

  needs(target: string | boolean): boolean {
    if (typeof target === "string" && !this.profile.tables.some(table => table.name === target))
      throw new Error("REPLICA_REFERENCE_INVALID: 索引目标不在公开规则中");
    const state = this.db
      .prepare(
        "SELECT profile_hash,forward_schema FROM main.replica_reference_index_state WHERE id='main'"
      )
      .safeIntegers(true)
      .get() as { profile_hash: string; forward_schema: bigint } | undefined;
    if (!state) return target !== false;
    if (state.profile_hash !== this.profile.hash) return true;
    if (typeof target === "boolean") return state.forward_schema !== BigInt(target);
    return (
      state.forward_schema !== 1n &&
      !this.db
        .prepare(
          "SELECT 1 FROM main.replica_reference_targets WHERE target_table=? AND profile_hash=?"
        )
        .get(target, this.profile.hash)
    );
  }

  private install(target: string | boolean, fill: () => void) {
    const current =
      typeof target === "string" &&
      this.db
        .prepare(
          "SELECT 1 FROM main.replica_reference_index_state WHERE id='main' AND profile_hash=?"
        )
        .get(this.profile.hash);
    if (!current) {
      this.db.prepare("DELETE FROM main.replica_reference_index").run();
      this.db.prepare("DELETE FROM main.replica_reference_targets").run();
    } else {
      // referenceKey 的规范数组以完整表名和逗号开头，右方括号是该前缀的上界。
      const end = JSON.stringify([target]);
      this.db
        .prepare("DELETE FROM main.replica_reference_index WHERE target_key>=? AND target_key<?")
        .run(end.slice(0, -1) + ",", end);
    }
    fill();
    this.db
      .prepare(
        "INSERT INTO main.replica_reference_index_state VALUES('main',?,?) ON CONFLICT(id) DO UPDATE SET profile_hash=excluded.profile_hash,forward_schema=excluded.forward_schema"
      )
      .run(this.profile.hash, Number(target === true));
    if (typeof target === "string")
      this.db
        .prepare(
          "INSERT INTO main.replica_reference_targets VALUES(?,?) ON CONFLICT(target_table) DO UPDATE SET profile_hash=excluded.profile_hash"
        )
        .run(target, this.profile.hash);
  }

  private collect(
    target: string | boolean,
    pages: (table?: string) => Iterable<readonly LogicalRow[]>,
    insert: Database.Statement,
    check?: () => void
  ) {
    if (target === false) return;
    const tables =
      typeof target === "string"
        ? this.profile.tables
            .filter(table =>
              table.fields.some(field => replicaFieldReferencesTarget(field, target))
            )
            .map(t => t.name)
        : [undefined];
    for (const table of tables)
      for (const page of pages(table)) {
        check?.();
        for (const row of page) {
          if (row.deleted) continue;
          const owner = referenceKey(row.ref);
          for (const field of Object.values(row.fields))
            for (const ref of valueReferences(field.value))
              if (target === true || ref.target.table === target)
                insert.run(owner, referenceKey(ref.target));
        }
      }
  }

  ensure(
    pages: (table?: string) => Iterable<readonly LogicalRow[]>,
    target: string | boolean
  ): void {
    if (!this.needs(target)) return;
    this.db
      .transaction(() =>
        this.install(target, () =>
          this.collect(
            target,
            pages,
            this.db.prepare(
              "INSERT OR IGNORE INTO main.replica_reference_index(owner_key,target_key) VALUES(?,?)"
            )
          )
        )
      )
      .immediate();
  }

  // 独立连接先在私有表分段枚举。主库只读快照直至最后交换，抢先写入由 SQLite 拒绝升级。
  async prepare(
    target: string | boolean,
    pages: (table?: string) => Iterable<readonly LogicalRow[]>,
    check: () => void,
    confirm: () => Promise<void>
  ) {
    this.db.exec("PRAGMA busy_timeout=0;PRAGMA temp_store=FILE;BEGIN DEFERRED");
    try {
      if (!this.needs(target)) throw new Error("REPLICA_PLAN_STALE");
      if (
        this.db
          .prepare(
            "SELECT 1 FROM main.sqlite_schema WHERE type='trigger' AND tbl_name IN ('replica_reference_index','replica_reference_index_state','replica_reference_targets')"
          )
          .get()
      )
        throw new Error("REPLICA_PLAN_INVALID");
      this.db.exec(
        "CREATE TEMP TABLE prepared_edges(owner TEXT,target TEXT,PRIMARY KEY(owner,target)) WITHOUT ROWID"
      );
      this.collect(
        target,
        pages,
        this.db.prepare("INSERT OR IGNORE INTO temp.prepared_edges VALUES(?,?)"),
        check
      );
      await confirm();
      check();
      this.install(target, () =>
        this.db.exec(
          "INSERT INTO main.replica_reference_index(owner_key,target_key) SELECT owner,target FROM temp.prepared_edges"
        )
      );
      check();
      this.db.exec("COMMIT");
    } catch (error) {
      if (this.db.inTransaction) this.db.exec("ROLLBACK");
      if (error instanceof Error && String(Reflect.get(error, "code")).startsWith("SQLITE_BUSY"))
        throw new Error("REPLICA_PLAN_STALE");
      throw error;
    }
  }

  // 读取器只在一次已核验的规划内有效。没有完整覆盖的目标仍需查原行。
  ownerLookup() {
    const state = this.db
      .prepare(
        "SELECT forward_schema FROM main.replica_reference_index_state WHERE id='main' AND profile_hash=?"
      )
      .get(this.profile.hash) as { forward_schema: bigint } | undefined;
    if (!state) return;
    const targets =
      state.forward_schema === 1n
        ? undefined
        : new Set(
            this.db
              .prepare(
                "SELECT target_table FROM main.replica_reference_targets WHERE profile_hash=?"
              )
              .pluck()
              .all(this.profile.hash) as string[]
          );
    if (targets?.size === 0) return;
    const read = this.db
      .prepare("SELECT owner_key FROM main.replica_reference_index WHERE target_key=?")
      .pluck();
    return (target: RowReference) => {
      if (targets && !targets.has(target.table)) return;
      return (read.all(referenceKey(target)) as string[]).map(key => {
        const [table, id, birth] = JSON.parse(key);
        const owner = readReference({ table, key: id, birth });
        if (referenceKey(owner) !== key) throw new Error("REPLICA_REFERENCE_INVALID");
        return owner;
      });
    };
  }

  replace(
    rows: readonly LogicalRow[],
    scope?: ReadonlySet<string>,
    targets?: ReadonlySet<string>
  ): void {
    const remove = this.db.prepare("DELETE FROM replica_reference_index WHERE owner_key=?");
    for (const key of scope ?? rows.map(row => referenceKey(row.ref))) remove.run(key);
    const insert = this.db.prepare(
      "INSERT OR IGNORE INTO replica_reference_index(owner_key,target_key) VALUES(?,?)"
    );
    for (const row of rows)
      if (!row.deleted)
        for (const field of Object.values(row.fields))
          for (const reference of valueReferences(field.value))
            if (!targets || targets.has(reference.target.table))
              insert.run(referenceKey(row.ref), referenceKey(reference.target));
  }

  update(rows: readonly LogicalRow[], scope?: ReadonlySet<string>): void {
    if (
      this.db
        .prepare(
          "SELECT 1 FROM replica_reference_index_state WHERE id='main' AND profile_hash=? AND forward_schema=1"
        )
        .get(this.profile.hash)
    )
      this.replace(rows, scope);
    else {
      const targets = this.db
        .prepare("SELECT target_table FROM replica_reference_targets WHERE profile_hash=?")
        .pluck()
        .all(this.profile.hash) as string[];
      if (targets.length) this.replace(rows, scope, new Set(targets));
    }
  }
}

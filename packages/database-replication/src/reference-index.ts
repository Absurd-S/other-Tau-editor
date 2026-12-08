import type Database from "better-sqlite3";
import {
  referenceKey,
  valueReferences,
  type LogicalRow,
  type ReplicationProfile,
} from "@tau/db-schema/replication";
import { replicaFieldReferencesTarget } from "./retention-roots";

/** 只索引已知字段的公开稳定引用，不解释存储类型的业务JSON。 */
export class ReplicaReferenceIndex {
  constructor(
    private readonly db: Database.Database,
    private readonly profile: ReplicationProfile
  ) {}

  ensure(pages: () => Iterable<readonly LogicalRow[]>, forwardSchema: boolean): void {
    const state = this.db
      .prepare(
        "SELECT profile_hash,forward_schema FROM replica_reference_index_state WHERE id='main'"
      )
      .get() as
      | {
          profile_hash: string;
          forward_schema: bigint;
        }
      | undefined;
    if (!state && !forwardSchema) return;
    if (state?.profile_hash === this.profile.hash && state.forward_schema === BigInt(forwardSchema))
      return;
    this.db
      .transaction(() => {
        if (
          !forwardSchema ||
          state?.profile_hash !== this.profile.hash ||
          state.forward_schema !== 1n
        ) {
          this.db.prepare("DELETE FROM replica_reference_index").run();
          this.db.prepare("DELETE FROM replica_reference_targets").run();
          if (forwardSchema) for (const page of pages()) this.replace(page);
        }
        this.db
          .prepare(
            "INSERT INTO replica_reference_index_state(id,profile_hash,forward_schema) VALUES('main',?,?) ON CONFLICT(id) DO UPDATE SET profile_hash=excluded.profile_hash,forward_schema=excluded.forward_schema"
          )
          .run(this.profile.hash, Number(forwardSchema));
      })
      .immediate();
  }

  ensureTarget(target: string, pages: (table: string) => Iterable<readonly LogicalRow[]>): void {
    if (!this.profile.tables.some(table => table.name === target))
      throw new Error("REPLICA_REFERENCE_INVALID: 索引目标不在公开规则中");
    const state = this.db
      .prepare(
        "SELECT profile_hash,forward_schema FROM replica_reference_index_state WHERE id='main'"
      )
      .get() as { profile_hash: string; forward_schema: bigint } | undefined;
    if (
      state?.profile_hash === this.profile.hash &&
      (state.forward_schema === 1n ||
        this.db
          .prepare(
            "SELECT 1 FROM replica_reference_targets WHERE target_table=? AND profile_hash=?"
          )
          .get(target, this.profile.hash))
    )
      return;
    this.db
      .transaction(() => {
        if (state?.profile_hash !== this.profile.hash) {
          this.db.prepare("DELETE FROM replica_reference_index").run();
          this.db.prepare("DELETE FROM replica_reference_targets").run();
        }
        this.db
          .prepare("DELETE FROM replica_reference_index WHERE json_extract(target_key,'$[0]')=?")
          .run(target);
        const insert = this.db.prepare(
          "INSERT OR IGNORE INTO replica_reference_index(owner_key,target_key) VALUES(?,?)"
        );
        for (const table of this.profile.tables) {
          const fields = table.fields.filter(field => replicaFieldReferencesTarget(field, target));
          if (!fields.length) continue;
          for (const page of pages(table.name))
            for (const row of page) {
              if (row.deleted) continue;
              for (const field of fields) {
                const value = row.fields[field.id]?.value;
                if (value)
                  for (const reference of valueReferences(value))
                    if (reference.target.table === target)
                      insert.run(referenceKey(row.ref), referenceKey(reference.target));
              }
            }
        }
        this.db
          .prepare(
            "INSERT INTO replica_reference_index_state VALUES('main',?,0) ON CONFLICT(id) DO UPDATE SET profile_hash=excluded.profile_hash,forward_schema=0"
          )
          .run(this.profile.hash);
        this.db
          .prepare(
            "INSERT INTO replica_reference_targets VALUES(?,?) ON CONFLICT(target_table) DO UPDATE SET profile_hash=excluded.profile_hash"
          )
          .run(target, this.profile.hash);
      })
      .immediate();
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

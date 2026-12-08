import type Database from "better-sqlite3";
import { referenceKey, valueReferences, type LogicalRow } from "@tau/db-schema/replication";

/** 只索引已知字段的公开稳定引用，不解释存储类型的业务JSON。 */
export class ReplicaReferenceIndex {
  constructor(
    private readonly db: Database.Database,
    private readonly profile: string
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
    if (state?.profile_hash === this.profile && state.forward_schema === BigInt(forwardSchema))
      return;
    this.db
      .transaction(() => {
        if (!forwardSchema || state?.profile_hash !== this.profile || state.forward_schema !== 1n) {
          this.db.prepare("DELETE FROM replica_reference_index").run();
          if (forwardSchema) for (const page of pages()) this.replace(page);
        }
        this.db
          .prepare(
            "INSERT INTO replica_reference_index_state(id,profile_hash,forward_schema) VALUES('main',?,?) ON CONFLICT(id) DO UPDATE SET profile_hash=excluded.profile_hash,forward_schema=excluded.forward_schema"
          )
          .run(this.profile, Number(forwardSchema));
      })
      .immediate();
  }

  replace(rows: readonly LogicalRow[], scope?: ReadonlySet<string>): void {
    const remove = this.db.prepare("DELETE FROM replica_reference_index WHERE owner_key=?");
    for (const key of scope ?? rows.map(row => referenceKey(row.ref))) remove.run(key);
    const insert = this.db.prepare(
      "INSERT OR IGNORE INTO replica_reference_index(owner_key,target_key) VALUES(?,?)"
    );
    for (const row of rows)
      for (const field of Object.values(row.fields))
        for (const reference of valueReferences(field.value))
          insert.run(referenceKey(row.ref), referenceKey(reference.target));
  }

  update(rows: readonly LogicalRow[], scope?: ReadonlySet<string>): void {
    if (
      this.db
        .prepare(
          "SELECT 1 FROM replica_reference_index_state WHERE id='main' AND profile_hash=? AND forward_schema=1"
        )
        .get(this.profile)
    )
      this.replace(rows, scope);
  }
}

import type { ReplicationProfile } from "@tau/db-schema/replication";
import type { ReplicaDriver } from "./driver";
import { randomUUID } from "./crypto";
import type { ReplicaRowAddress } from "./codec-admissions";
import type { SqlValue } from "@tau/db-schema/replication";

export function createReplicaConstraintScope(profile: ReplicationProfile) {
  const dependents = new Map<string, Set<string>>();
  const depends = (owner: string, target: string) => {
    const owners = dependents.get(target) ?? new Set<string>();
    owners.add(owner);
    dependents.set(target, owners);
  };
  for (const table of profile.tables) {
    for (const key of table.foreignKeys) depends(table.name, key.targetTable);
    for (const field of table.fields) {
      const reference = field.reference;
      if (reference && reference.required !== false)
        for (const target of reference.variants
          ? Object.values(reference.variants)
          : [reference.table])
          if (target !== null) depends(table.name, target);
      for (const reference of field.jsonReferences ?? []) {
        if (reference.required !== false)
          for (const target of reference.variants
            ? Object.values(reference.variants)
            : [reference.targetTable])
            if (target !== null) depends(table.name, target);
        if (reference.relation) depends(table.name, reference.relation.table);
      }
    }
  }
  return (changes: readonly ReplicaRowAddress[]) => {
    const rows = new Map<string, (readonly SqlValue[])[]>();
    for (const change of changes) {
      const keys = rows.get(change.table) ?? [];
      keys.push(change.key);
      rows.set(change.table, keys);
    }
    const changed = new Set(rows.keys());
    // 约束只读取直接目标；实际改写的依赖行已经进入 changed。
    const affected = new Set(changed);
    for (const target of changed)
      for (const owner of dependents.get(target) ?? []) {
        affected.add(owner);
        rows.delete(owner);
      }
    return { tables: affected, rows };
  };
}

/** 私有候选副本的已验证状态；事务回滚也必须撤销可复用证明。 */
export class ConstraintValidation {
  readonly #scope: ReturnType<typeof createReplicaConstraintScope>;
  #stamp: string | undefined;
  #token: string | undefined;
  #scopable = false;
  readonly #schema: string;
  constructor(
    private readonly driver: ReplicaDriver,
    private readonly profile: ReplicationProfile
  ) {
    driver.db.exec(
      "CREATE TEMP TABLE IF NOT EXISTS tau_replica_constraint_validation(id INTEGER PRIMARY KEY CHECK(id=1),token TEXT NOT NULL)"
    );
    this.#schema = this.schema();
    this.#scope = createReplicaConstraintScope(profile);
  }
  private stamp() {
    return `${this.driver.stamp()}:${String(this.driver.db.pragma("temp.schema_version", { simple: true }))}`;
  }
  private schema(): string {
    return ["main", "temp"]
      .map(schema => String(this.driver.db.pragma(`${schema}.schema_version`, { simple: true })))
      .join(":");
  }
  current(): boolean {
    return (
      this.#stamp !== undefined &&
      this.#stamp === this.stamp() &&
      this.driver.db
        .prepare("SELECT token FROM temp.tau_replica_constraint_validation WHERE id=1")
        .pluck()
        .get() === this.#token
    );
  }
  scope(changes: readonly ReplicaRowAddress[]) {
    if (!this.#scopable || !this.current()) return;
    return this.#scope(changes);
  }
  prepare(): () => void {
    const token = randomUUID(),
      db = this.driver.db,
      facts = new Set(this.profile.tables.map(table => table.name));
    const schema = db
      .prepare(
        "SELECT type,name FROM main.sqlite_schema WHERE type IN ('table','trigger') AND name NOT LIKE 'sqlite_%' UNION ALL SELECT type,name FROM temp.sqlite_schema WHERE type IN ('table','trigger') AND name<>'tau_replica_constraint_validation'"
      )
      .all() as { type: string; name: string }[];
    const scopable =
      this.#schema === this.schema() &&
      schema.every(row => row.type === "table" && facts.has(row.name));
    db.prepare(
      "INSERT INTO temp.tau_replica_constraint_validation VALUES(1,?) ON CONFLICT(id) DO UPDATE SET token=excluded.token"
    ).run(token);
    return () => {
      this.#token = token;
      this.#stamp = this.stamp();
      this.#scopable = scopable;
    };
  }
}

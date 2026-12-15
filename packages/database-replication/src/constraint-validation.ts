import type { ReplicationProfile } from "@tau/db-schema/replication";
import type { ReplicaDriver, CapturedRow } from "./driver";
import { preparePageReferenceTargets } from "./page-foreign-keys";
import { randomUUID } from "./crypto";
import type { ReplicaRowAddress } from "./codec-admissions";
import type { SqlValue } from "@tau/db-schema/replication";

/** 仅在已核验的原库上复用未改变的约束；插入、删除和未知列仍走完整检查。 */
export function createConstraintChangeCheck(profile: ReplicationProfile) {
  const inputs = new Map(profile.tables.map(table => [table.name, new Set(table.primaryKey)]));
  for (const table of profile.tables) {
    const columns = inputs.get(table.name)!;
    if (table.hierarchy) {
      columns.add(table.hierarchy.parent);
      for (const partition of table.hierarchy.partition ?? []) columns.add(partition);
    }
    if (table.slotKey) columns.add(table.slotKey);
    for (const key of table.unique ?? []) for (const column of key) columns.add(column);
    for (const field of table.fields) {
      const ref = field.reference;
      if (ref || field.jsonReferences) for (const column of field.columns) columns.add(column);
      if (ref) {
        if (ref.discriminator) columns.add(ref.discriminator);
        for (const target of ref.variants ? Object.values(ref.variants) : [ref.table]) {
          if (target) for (const column of ref.columns) inputs.get(target)?.add(column);
        }
      }
      for (const json of field.jsonReferences ?? []) {
        if (json.relation) {
          const relation = inputs.get(json.relation.table);
          relation?.add(json.relation.owner);
          relation?.add(json.relation.target);
        }
      }
    }
  }
  const masks = new Map(
    profile.tables.map(table => [
      table.name,
      table.columns.map(column => inputs.get(table.name)?.has(column.name)),
    ])
  );
  return (change: CapturedRow) => {
    const mask = masks.get(change.table);
    return (
      change.operation !== "update" ||
      !mask ||
      mask.length !== change.newValues.length ||
      change.newValues.some((value, index) => value !== undefined && mask[index] !== false)
    );
  };
}

export function createReplicaConstraintScope(profile: ReplicationProfile) {
  const dependents = new Map<string, Set<string>>();
  const inputs = new Map<string, Set<string> | undefined>();
  const depends = (owner: string, target: string, columns?: readonly string[]) => {
    if (!columns?.length) inputs.set(target, undefined);
    else {
      if (!inputs.has(target)) inputs.set(target, new Set());
      for (const column of columns) inputs.get(target)?.add(column);
    }
    const owners = dependents.get(target) ?? new Set<string>();
    owners.add(owner);
    dependents.set(target, owners);
  };
  for (const table of profile.tables) {
    for (const key of table.foreignKeys) depends(table.name, key.targetTable, key.targetColumns);
    for (const field of table.fields) {
      const reference = field.reference;
      if (reference && reference.required !== false)
        for (const target of reference.variants
          ? Object.values(reference.variants)
          : [reference.table])
          if (target !== null) depends(table.name, target, reference.columns);
      for (const reference of field.jsonReferences ?? []) {
        if (reference.required !== false)
          for (const target of reference.variants
            ? Object.values(reference.variants)
            : [reference.targetTable])
            if (target !== null)
              depends(
                table.name,
                target,
                profile.tables.find(item => item.name === target)?.primaryKey
              );
        if (reference.relation) depends(table.name, reference.relation.table);
      }
    }
  }
  const collect = (
    changes: readonly ReplicaRowAddress[],
    preserved?: ReadonlyMap<string, ReadonlySet<string>>,
    additions?: ReadonlySet<string>
  ) => {
    const rows = new Map<string, (readonly SqlValue[])[]>();
    for (const change of changes) {
      const keys = rows.get(change.table) ?? [];
      keys.push(change.key);
      rows.set(change.table, keys);
    }
    const changed = new Set(rows.keys());
    // 约束只读取直接目标；实际改写的依赖行已经进入 changed。
    const affected = new Set(changed);
    for (const target of changed) {
      // 在已核验的写前库中，纯新增不会使既有必需目标消失。新增行自身仍须核对所有约束。
      if (preserved?.has(target) || (additions?.has(target) && inputs.get(target))) continue;
      for (const owner of dependents.get(target) ?? []) {
        affected.add(owner);
        rows.delete(owner);
      }
    }
    return { tables: affected, rows, preserved };
  };
  return (
    changes: readonly ReplicaRowAddress[],
    mirror?: ReplicaDriver,
    captured?: readonly CapturedRow[]
  ) => {
    const additions = captured && new Set(captured.map(row => row.table));
    if (captured)
      for (const row of captured)
        if (row.operation !== "insert" || row.retained) additions?.delete(row.table);
    const scope = collect(changes, undefined, additions);
    const verify = mirror
      ? preparePageReferenceTargets(mirror.db, profile, changes, inputs)
      : undefined;
    return { ...scope, implicit: () => (verify ? collect(changes, verify()) : scope) };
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
  scope(changes: readonly ReplicaRowAddress[], verifyTargets = false) {
    if (!this.#scopable || !this.current()) return;
    return this.#scope(changes, verifyTargets ? this.driver : undefined);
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

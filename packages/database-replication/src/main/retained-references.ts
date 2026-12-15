import type { ReplicaProjectionScope, ReplicaProjectionSource } from "../projections";
import type { CapturedRow } from "../driver";
import type Database from "better-sqlite3";
import { nativeValue, readSqlValue, type ReplicationProfile } from "@tau/db-schema/replication";
import { quoteIdentifier } from "../catalog";
import { ReplicaRows } from "../rows";
import { ReplicaIdentities } from "../reference-storage";

function retainedReferenceSources(profile: ReplicationProfile, target: string) {
  return profile.tables.flatMap(table =>
    table.fields.flatMap(field => {
      const reference = field.reference;
      if (!reference?.retains) return [];
      const kinds = reference.variants
        ? Object.entries(reference.variants)
            .filter(([, table]) => table === target)
            .map(([kind]) => kind)
        : undefined;
      if (kinds ? !kinds.length : reference.table !== target) return [];
      return [{ table, field, reference, kinds }];
    })
  );
}

/** 只有声明为持有的引用参与计数，身份映射和读取投影不制造额外持有。 */
export function retainedReferenceCount(
  database: Database.Database,
  profile: ReplicationProfile,
  target: string
): (id: number) => number {
  const statements = retainedReferenceSources(profile, target).flatMap(
    ({ table, field, reference, kinds }) => {
      const column = field.columns[0];
      if (!column) throw new Error("持有引用缺少来源列");
      const where = kinds
        ? ` AND ${quoteIdentifier(reference.discriminator ?? "")} IN (${kinds.map(() => "?").join(",")})`
        : "";
      const statement = database
        .prepare(
          `SELECT count(*) FROM ${quoteIdentifier(table.name)} WHERE ${quoteIdentifier(column)} IS ?${where}`
        )
        .safeIntegers(true)
        .pluck();
      return [(id: number) => statement.get(id, ...(kinds ?? [])) as bigint];
    }
  );
  return id => {
    const count = statements.reduce((sum, read) => sum + read(id), 0n);
    const value = Number(count);
    if (!Number.isSafeInteger(value) || value < 0) throw new Error("声明持有计数超过本机范围");
    return value;
  };
}

/** 一个协同字段持有它保留的各份资料，已删除的逻辑拥有者不再制造持有。 */
export function codecRetentionReader(
  database: Database.Database,
  profile: ReplicationProfile,
  target: string
) {
  const owners = profile.tables.flatMap(table => {
    const fields = table.fields.filter(field =>
      field.codecReferences?.some(
        reference => reference.targetTable === target && reference.retains
      )
    );
    return fields.length ? [{ table, fields }] : [];
  });
  return {
    tables: new Set(owners.map(({ table }) => table.name)),
    read() {
      const counts = new Map<number, number>(),
        addresses = new Set<number>();
      const binding = new ReplicaIdentities(database);
      for (const { table, fields } of owners) {
        for (const row of new ReplicaRows(database, profile).inTable(table.name))
          for (const field of fields) {
            const value = row.fields[field.id]?.value;
            if (value?.kind !== "values") continue;
            for (const reference of value.references ?? []) {
              if (reference.target.table !== target) continue;
              const local = binding.byReference(reference.target);
              if (!local) {
                if (!row.deleted) throw new Error("耐久持有的资料缺少本机地址");
                continue;
              }
              const key = local.local;
              if (key.length !== 1) throw new Error("耐久持有需要单列本机地址");
              const id = Number(nativeValue(readSqlValue(key[0])));
              if (!Number.isSafeInteger(id) || id <= 0) throw new Error("耐久持有的资料地址无效");
              addresses.add(id);
              if (!row.deleted) counts.set(id, (counts.get(id) ?? 0) + 1);
            }
          }
      }
      return { counts, addresses };
    },
  };
}

// 物化可能只改变协同字段的历史持有。必须同时限定逻辑替换范围及实际写入列。
export function preservesContentOwners(
  changes: readonly CapturedRow[] | undefined,
  logicalTables: ReadonlySet<string> | undefined,
  profile: ReplicationProfile
) {
  if (!logicalTables || !changes?.length) return false;
  const history = new Set([
    "content_history_versions",
    "content_history_resources",
    "content_history_retirements",
  ]);
  for (const name of logicalTables) {
    if (
      !history.has(name) &&
      name !== "contents" &&
      name !== "content_documents" &&
      name !== "content_document_states"
    )
      return false;
    const table = profile.tables.find(item => item.name === name);
    if (
      !table ||
      table.fields.some(
        field =>
          field.reference?.retains || field.codecReferences?.some(reference => reference.retains)
      )
    )
      return false;
  }
  return changes.every(change => {
    if (change.retained || !logicalTables.has(change.table)) return false;
    if (history.has(change.table)) return true;
    if (change.operation !== "update") return false;
    const table = profile.tables.find(item => item.name === change.table);
    const allowed =
      change.table === "contents"
        ? ["update_time", "content", "count"]
        : change.table === "content_document_states"
          ? ["state", "state_hash", "projection_revision"]
          : [];
    return (
      !!table &&
      change.newValues.length === table.columns.length &&
      change.newValues.every(
        (value, index) => value === undefined || allowed.includes(table.columns[index]?.name ?? "")
      )
    );
  });
}

/** 白板目录的普通属性不改变页面、文档绑定和协同投影。 */
export function isBoardMetadata(change: CapturedRow, profile: ReplicationProfile) {
  if (change.table !== "white_boards" || change.operation !== "update") return false;
  const table = profile.tables.find(item => item.name === change.table);
  return (
    table &&
    change.newValues.every(
      (value, index) =>
        value === undefined ||
        ["update_time", "description", "tags"].includes(table.columns[index]?.name ?? "")
    )
  );
}

export function entityRetentionProjection(
  database: Database.Database,
  profile: ReplicationProfile,
  scope?: ReplicaProjectionScope
) {
  const targets = ["data_tables", "white_board_contents"].filter(name =>
    profile.tables.some(
      table => table.name === name && table.columnScopes.ref_count === "projection"
    )
  );
  const inputs = new Set([
    ...targets,
    "library_identity",
    "entity_identities",
    "content_documents",
    "content_document_states",
    "content_entity_relations",
    "whiteboard_documents",
    "whiteboard_document_pages",
    "whiteboard_entity_relations",
    "white_boards",
  ]);
  // 独立持有者只通过声明的外键与判别列参与计数，主体、关系和投影表仍按整表观察。
  const direct = new Set(inputs);
  const ownerColumns = new Map<string, Set<number>>();
  for (const target of targets) {
    for (const { table, field, reference } of retainedReferenceSources(profile, target)) {
      inputs.add(table.name);
      if (direct.has(table.name)) continue;
      const columns = ownerColumns.get(table.name) ?? new Set<number>();
      for (const name of [
        ...field.columns,
        ...(reference.discriminator ? [reference.discriminator] : []),
      ])
        columns.add(table.columns.findIndex(column => column.name === name));
      ownerColumns.set(table.name, columns);
    }
  }
  const affectsCounts = (change: CapturedRow) => {
    if (!inputs.has(change.table)) return false;
    if (change.operation !== "update") return true;
    if (change.table === "white_boards" && isBoardMetadata(change, profile)) return false;
    const columns = ownerColumns.get(change.table);
    if (!columns || columns.has(-1)) return true;
    return change.newValues.some((value, i) => value !== undefined && columns.has(i));
  };
  const names = [...inputs];
  // 临时命名空间变更可能改绑未改写的SQL读取，不能沿用主库捕获范围。
  const tempSchema = database.pragma("temp.schema_version", { simple: true });
  const shadow = database.prepare(
    `SELECT 1 FROM temp.sqlite_schema WHERE type IN ('table','view') AND name COLLATE NOCASE IN (${names.map(() => "?").join(",")}) LIMIT 1`
  );
  const prepared = targets.map(table => {
    const kind = table === "data_tables" ? "data-table" : "whiteboard-content";
    const owners = retainedReferenceCount(database, profile, table);
    const relations = database
      .prepare(`SELECT count(*) FROM (
      SELECT r.document_id,r.node_id,r.slot FROM content_entity_relations r
      JOIN library_identity l ON l.id=1 AND l.source_id=r.source_id
      JOIN entity_identities e ON e.entity_kind=r.entity_kind AND e.entity_id=r.entity_id
      JOIN ${table} t ON t.id=e.local_id AND t.create_time=e.created_at
      WHERE r.entity_kind=? AND e.retired_at IS NULL AND t.id=?
      UNION ALL
      SELECT r.document_id,r.node_id,r.slot FROM whiteboard_entity_relations r
      JOIN library_identity l ON l.id=1 AND l.source_id=r.source_id
      JOIN entity_identities e ON e.entity_kind=r.entity_kind AND e.entity_id=r.entity_id
      JOIN ${table} t ON t.id=e.local_id AND t.create_time=e.created_at
      WHERE r.entity_kind=? AND e.retired_at IS NULL AND t.id=?)`)
      .pluck();
    const pages =
      table === "white_board_contents"
        ? database
            .prepare(
              "SELECT (SELECT count(*) FROM whiteboard_document_pages p JOIN whiteboard_documents d USING(document_id) WHERE p.content_id=? AND d.board_id IS NOT NULL)+(SELECT count(*) FROM white_boards b,json_each(CASE WHEN b.document_id IS NULL THEN b.white_board_content_ids ELSE '[]' END) p WHERE p.value=?)"
            )
            .pluck()
        : undefined;
    const ids = database.prepare(`SELECT id FROM ${table}`).safeIntegers(true).pluck();
    const update = database.prepare(
      `UPDATE ${table} SET ref_count=? WHERE id=? AND ref_count IS NOT ?`
    );
    return () => {
      let changed = false;
      for (const raw of ids.all()) {
        const id = Number(raw);
        if (!Number.isSafeInteger(id) || id <= 0 || String(id) !== String(raw))
          throw new Error("实体持有地址超过本机业务范围");
        if (scope?.isLocal(table, [id])) continue;
        const count =
          owners(id) + Number(relations.get(kind, id, kind, id)) + Number(pages?.get(id, id) ?? 0);
        if (!Number.isSafeInteger(count) || count < 0) throw new Error("实体持有计数无效");
        changed = Boolean(update.run(count, id, count).changes) || changed;
      }
      return changed;
    };
  });
  return {
    tables: targets,
    apply(changes?: readonly CapturedRow[], source?: ReplicaProjectionSource) {
      if (
        source === "capture" &&
        changes !== undefined &&
        !changes.some(affectsCounts) &&
        database.pragma("temp.schema_version", { simple: true }) === tempSchema &&
        !shadow.get(...names)
      )
        return false;
      return prepared.reduce((changed, apply) => apply() || changed, false);
    },
  };
}

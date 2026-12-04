import type { Buffer } from "../bytes";
import type Database from "better-sqlite3";
import {
  readLogicalRows,
  nativeValue,
  readSqlValue,
  type ReplicationProfile,
} from "@tau/db-schema/replication";
import { quoteIdentifier } from "../catalog";

/** 只有声明为持有的引用参与计数，身份映射和读取投影不制造额外持有。 */
export function retainedReferenceCount(
  database: Database.Database,
  profile: ReplicationProfile,
  target: string
): (id: number) => number {
  const statements = profile.tables.flatMap(table =>
    table.fields.flatMap(field => {
      const reference = field.reference;
      if (!reference?.retains) return [];
      const kinds = reference.variants
        ? Object.entries(reference.variants)
            .filter(([, table]) => table === target)
            .map(([kind]) => kind)
        : undefined;
      if (kinds ? !kinds.length : reference.table !== target) return [];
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
    })
  );
  return id => {
    const count = statements.reduce((sum, read) => sum + read(id), 0n);
    const value = Number(count);
    if (!Number.isSafeInteger(value) || value < 0) throw new Error("声明持有计数超过本机范围");
    return value;
  };
}

/** 一个协同字段持有它保留的各份资料，已删除的逻辑拥有者不再制造持有。 */
export function readCodecRetentions(
  database: Database.Database,
  profile: ReplicationProfile,
  target: string
) {
  const counts = new Map<number, number>(),
    addresses = new Set<number>(),
    tables = new Set<string>();
  const binding = database
    .prepare(
      "SELECT local_key FROM replica_identity WHERE table_name=? AND global_key=? AND birth=?"
    )
    .pluck();
  for (const table of profile.tables) {
    const fields = table.fields.filter(field =>
      field.codecReferences?.some(
        reference => reference.targetTable === target && reference.retains
      )
    );
    if (!fields.length) continue;
    tables.add(table.name);
    const raw = database
      .prepare(
        "SELECT coalesce(materialized,baseline) AS payload FROM replica_rows WHERE table_name=?"
      )
      .all(table.name) as { payload: Buffer }[];
    for (const row of readLogicalRows(
      raw.map(row => JSON.parse(row.payload.toString())),
      profile
    ))
      for (const field of fields) {
        const value = row.fields[field.id]?.value;
        if (value?.kind !== "values") continue;
        for (const reference of value.references ?? []) {
          if (reference.target.table !== target) continue;
          const local = binding.get(target, reference.target.key, reference.target.birth);
          if (typeof local !== "string") {
            if (!row.deleted) throw new Error("耐久持有的资料缺少本机地址");
            continue;
          }
          const key: unknown = JSON.parse(local);
          if (!Array.isArray(key) || key.length !== 1) throw new Error("耐久持有需要单列本机地址");
          const id = Number(nativeValue(readSqlValue(key[0])));
          if (!Number.isSafeInteger(id) || id <= 0) throw new Error("耐久持有的资料地址无效");
          addresses.add(id);
          if (!row.deleted) counts.set(id, (counts.get(id) ?? 0) + 1);
        }
      }
  }
  return { counts, addresses, tables };
}

export function entityRetentionProjection(
  database: Database.Database,
  profile: ReplicationProfile
) {
  const targets = ["data_tables", "white_board_contents"].filter(name =>
    profile.tables.some(
      table => table.name === name && table.columnScopes.ref_count === "projection"
    )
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
    apply: () => prepared.reduce((changed, apply) => apply() || changed, false),
  };
}

import { readDocumentState } from "@tau/collaboration";
import { standardReplicaCodecs } from "@tau/collaboration/replication";
import type Database from "better-sqlite3";
import { createHash } from "../crypto";
import type { Buffer } from "../bytes";
import * as Y from "yjs";
import { readDocumentIdentity, readNodeDocument, type ContentNode } from "@tau/collaboration";
import type { ContentContractDictionary } from "@tau/db-schema/content-contracts";
import { canonicalJson, sqlValue, type ReplicationProfile } from "@tau/db-schema/replication";
import { createContentDocumentTable } from "./content-document";
import type { CapturedRow } from "../driver";
import type { ReplicaProjector, ReplicaProjectionScope } from "../projections";
import {
  retainedReferenceCount,
  codecRetentionReader,
  entityRetentionProjection,
} from "./retained-references";
import { withReplicaInstallScope } from "../install-scope";
import { historyReplicaProjection } from "./history-projection";
import { diaryContentProjection } from "./diary-content-projection";
import { contentObservationTables } from "./content-publication";

const documents = createContentDocumentTable({
  assertResources() {
    throw new Error("REPLICA_PROJECTION_ONLY: 复制投影不执行来源资源准备");
  },
  applyRelations() {
    throw new Error("REPLICA_PROJECTION_ONLY: 复制投影不执行来源引用增减");
  },
  recordClosed() {
    throw new Error("REPLICA_PROJECTION_ONLY: 复制投影不创建来源历史");
  },
});

/** 只有完整协同结构是正文事实；格式、摘要和可读正文在原提交中派生。 */
export function contentReplicaProjection(
  db: Database.Database,
  profile: ReplicationProfile,
  access: {
    count(content: ContentNode[]): number;
  },
  scope?: ReplicaProjectionScope
): ReplicaProjector {
  const referenceCount = retainedReferenceCount(db, profile, "contents");
  const codecRetentions = codecRetentionReader(db, profile, "contents");
  const shared = db.prepare("SELECT 1 FROM collaboration_bindings WHERE content_id=?");
  const updateReferences = db.prepare(
    "UPDATE contents SET ref_count=? WHERE id=? AND ref_count IS NOT ?"
  );
  const pendingIntent = db.prepare(
    "SELECT 1 FROM content_document_intents WHERE content_id=? LIMIT 1"
  );
  const entities = entityRetentionProjection(db, profile, scope);
  const localPins = db
    .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='task_assistant_content_pin'")
    .get()
    ? db
        .prepare(
          "SELECT count(*) FROM task_assistant_content_pin p JOIN contents c ON c.id=p.content_id AND c.create_time=p.content_created_at WHERE c.id=?"
        )
        .safeIntegers(true)
        .pluck()
    : undefined;
  const titleTables = profile.tables.filter(
    table =>
      (table.columnScopes.title === "projection" ||
        table.fields.some(
          field =>
            field.columns.length === 1 &&
            field.columns[0] === "title" &&
            field.codec &&
            standardReplicaCodecs[field.codec]?.projectedSql
        )) &&
      table.fields.some(
        field => field.reference?.table === "contents" && field.columns.includes("content_id")
      )
  );
  const titleOwners = titleTables.map(table =>
    db.prepare(`SELECT 1 FROM "${table.name}" WHERE content_id=? LIMIT 1`)
  );
  const history = historyReplicaProjection(db, profile);
  // 旧桌面会话把本机哈希写入 Yjs 身份。只有同一正文已通过历史回放校验的完整状态才能作证。
  const archivedState = profile.tables.some(
    table =>
      table.name === "content_history_resources" &&
      table.fields.some(field => field.codec === "history-resources@1")
  )
    ? db.prepare(`SELECT 1 FROM content_history_versions v JOIN content_history_resources r ON r.version_id=v.id
    WHERE v.document_id=? AND json_extract(r.data,'$.stateHash')=? LIMIT 1`)
    : undefined;
  const diary = diaryContentProjection(db, profile);
  // 投影批次中的所有正文共用连接和 SQL，动态契约列表只保留有限种参数长度。
  const statements = new Map<string, Database.Statement>();
  const prepare = (sql: string) => {
    const known = statements.get(sql);
    if (known) return known;
    const statement = db.prepare(sql).safeIntegers(false);
    if (statements.size < 64) statements.set(sql, statement);
    return statement;
  };
  const projectionDatabase = new Proxy(db, {
    get(target, key) {
      if (key === "prepare") return prepare;
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const watched = new Map(
    profile.tables
      .map(
        table =>
          [
            table.name,
            table.columns.flatMap((column, index) => {
              const field = table.fields.find(
                field =>
                  field.reference?.table === "contents" &&
                  field.reference.columns[field.columns.indexOf(column.name)] === "id"
              );
              if (
                (table.name === "contents" && column.name === "id") ||
                (table.name === "content_document_states" && column.name === "content_id") ||
                field
              )
                return [{ index, field, columns: table.columns }];
              return [];
            }),
          ] as const
      )
      .filter(([, indices]) => indices.length > 0)
  );
  const read =
    db.prepare(`SELECT d.document_id,d.revision,s.projection_revision,s.state_hash,s.state
    FROM content_documents d JOIN content_document_states s ON s.content_id=d.content_id WHERE d.content_id=?`);
  const tables = [
    "contents",
    "content_documents",
    "content_document_states",
    "content_contract_definitions",
    "content_document_blocks",
    "content_document_node_blocks",
    "content_document_block_counts",
    "content_entity_relations",
    ...titleTables.map(table => table.name),
    ...history.tables,
    ...entities.tables,
    ...(diary?.tables ?? []),
  ];
  const sources = (changes: readonly CapturedRow[] | undefined, capture: boolean) => {
    if (changes === undefined)
      return (db.prepare("SELECT id FROM contents ORDER BY id").pluck().all() as bigint[]).map(
        Number
      );
    const ids = new Set<number>();
    for (const change of changes) {
      const indices = watched.get(change.table);
      if (!indices) continue;
      const table = profile.tables.find(table => table.name === change.table)!;
      // 普通属性修改不会转移原正文。正文、本机投影列和拥有关系变化仍要重算。
      if (
        capture &&
        change.operation === "update" &&
        indices.every(item => item.field?.reference) &&
        change.newValues.every((value, i) => {
          if (value === undefined) return true;
          const column = table.columns[i]?.name;
          return (
            column &&
            column !== "title" &&
            column !== "create_time" &&
            !table.columnScopes[column] &&
            !indices.some(
              ({ field }) =>
                field?.columns.includes(column) || field?.reference?.discriminator === column
            )
          );
        })
      )
        continue;
      const current = db
        .prepare(
          `SELECT * FROM "${table.name}" WHERE ${table.primaryKey.map(column => `"${column}" IS ?`).join(" AND ")}`
        )
        .get(
          ...table.primaryKey.map(column => {
            const index = table.columns.findIndex(item => item.name === column);
            return change.newValues[index] ?? change.oldValues[index];
          })
        ) as Record<string, import("../driver").NativeScalar> | undefined;
      const complete = (values: CapturedRow["oldValues"], index: number) =>
        values[index] === undefined ? current?.[table.columns[index]!.name] : values[index];
      for (const value of indices.flatMap(({ index, field, columns }) =>
        [change.oldValues, change.newValues].flatMap(values => {
          const reference = field?.reference;
          if (reference) {
            const parts = field.columns.map(column =>
              complete(
                values,
                columns.findIndex(item => item.name === column)
              )
            );
            if (
              parts.every(part => part !== undefined) &&
              reference.emptyValues?.some(
                empty =>
                  canonicalJson(empty) === canonicalJson(parts.map(part => sqlValue(part ?? null)))
              )
            )
              return [];
          }
          return [complete(values, index)];
        })
      ))
        if (typeof value === "number" || typeof value === "bigint") {
          const id = Number(value);
          if (!Number.isSafeInteger(id) || id <= 0) throw new Error("正文复制地址超过本机范围");
          ids.add(id);
        }
    }
    return [...ids];
  };
  return {
    localInputs: contentObservationTables,
    tables,
    apply(changes, source) {
      let changed = false;
      const affected = new Set(sources(changes, source === "capture"));
      const diaryTargets = diary?.targets(changes);
      for (const id of diaryTargets?.contents ?? []) affected.add(id);
      const retentionChanged = changes?.some(change => codecRetentions.tables.has(change.table));
      const retentions =
        source !== "capture" || changes === undefined || affected.size || retentionChanged
          ? codecRetentions.read()
          : undefined;
      // 逻辑历史可以新增持有而不改变当前SQL，物理变化表不能证明持有未变。
      for (const id of retentions?.addresses ?? []) affected.add(id);
      for (const contentId of affected) {
        if (scope?.isLocal("contents", [contentId])) continue;
        const references =
          referenceCount(contentId) +
          (retentions?.counts.get(contentId) ?? 0) +
          Number(localPins?.get(contentId) ?? 0n) -
          (diary?.aliases(contentId) ?? 0);
        if (!Number.isSafeInteger(references) || references < 0)
          throw new Error("正文持有计数无效");
        changed =
          Boolean(updateReferences.run(references, contentId, references).changes) || changed;
        if (shared.get(contentId)) continue;
        const row = read.get(contentId) as
          | {
              document_id: string;
              revision: string;
              projection_revision: string;
              state_hash: string;
              state: Buffer;
            }
          | undefined;
        if (!row) continue;
        const rawState = readDocumentState(row.state);
        const hash = createHash("sha256").update(rawState).digest("hex");
        const pending = Boolean(pendingIntent.get(contentId));
        const titlePending = !pending && titleOwners.some(owner => Boolean(owner.get(contentId)));
        if (row.state_hash === hash && row.projection_revision === row.revision && !titlePending)
          continue;
        const doc = new Y.Doc({ gc: false });
        try {
          Y.applyUpdate(doc, rawState);
          const { documentId } = readDocumentIdentity(doc);
          if (
            doc.store.pendingStructs ||
            doc.store.pendingDs ||
            (documentId !== row.document_id &&
              (!/^local:[a-f0-9]{64}$/.test(documentId) ||
                !archivedState?.get(row.document_id, hash)))
          )
            throw new Error("复制正文的完整结构或稳定身份不匹配，原输入保留");
          const snapshot = readNodeDocument(doc);
          const contracts = doc.getMap("node-tree:contracts").toJSON() as ContentContractDictionary;
          if (!pending)
            for (const table of titleTables) {
              const field = table.fields.find(
                field => field.columns.length === 1 && field.columns[0] === "title"
              );
              const projected = field?.codec && standardReplicaCodecs[field.codec]?.projectedSql;
              const rows = (
                db
                  .prepare(`SELECT * FROM "${table.name}" WHERE content_id=? AND title IS NOT ?`)
                  .all(contentId, snapshot.title) as Record<
                  string,
                  import("../driver").NativeScalar
                >[]
              ).filter(
                row =>
                  !projected ||
                  projected(
                    Object.fromEntries(
                      Object.entries(row).map(([key, value]) => [key, sqlValue(value)])
                    )
                  )
              );
              if (!rows.length) continue;
              const update = db.prepare(
                `UPDATE "${table.name}" SET title=? WHERE ${table.primaryKey.map(key => `"${key}" IS ?`).join(" AND ")}`
              );
              withReplicaInstallScope(db, () => {
                for (const row of rows)
                  changed =
                    Boolean(
                      update.run(snapshot.title, ...table.primaryKey.map(key => row[key]!)).changes
                    ) || changed;
              });
            }
          if (row.state_hash === hash && row.projection_revision === row.revision) continue;
          const saved = documents.commit(
            projectionDatabase,
            contentId,
            { documentId: row.document_id, content: snapshot.content as ContentNode[], contracts },
            {
              expectedRevision: row.revision,
              installDocument: true,
              projection: true,
              preserveUpdateTime: true,
              applyRelations: () => undefined,
              count: access.count(snapshot.content),
            }
          );
          db.prepare(
            "UPDATE content_documents SET state_established=1 WHERE content_id=? AND state_established=0"
          ).run(contentId);
          db.prepare(
            "UPDATE content_document_states SET projection_revision=?,state_hash=? WHERE content_id=?"
          ).run(saved.revision, hash, contentId);
          changed = true;
        } finally {
          doc.destroy();
        }
      }
      const historyTables = history.apply(changes);
      if (diary && diaryTargets) changed = diary.apply(diaryTargets.ids) || changed;
      changed = entities.apply(changes, source) || changed;
      return changed ? tables : historyTables;
    },
  };
}

import { readDocumentState, readDocumentIdentity } from "@tau/collaboration";
import type { ReplicaLocalScope, ReplicaCodecs } from "@tau/db-schema/replication";
import type Database from "better-sqlite3";
import { readSqlValue, sqlValue, type ReplicationProfile } from "@tau/db-schema/replication";
import type { ReplicaPublicationPolicy } from "../publication-queue";
import {
  publicationSnapshot,
  referencedPublicationScopes,
  isReplicaFieldPublished,
} from "../publication-queue";
import * as Y from "yjs";
import { createHash } from "../crypto";
import { isReplicaBytes, Buffer } from "../bytes";
import { NODE_DOCUMENT_MAX_BYTES } from "@tau/collaboration";
import { collectNodeDocumentResources, isSafeResource } from "@tau/collaboration";
import { RESOURCE_REFERENCE_PREFIX, resourceReferenceId } from "@tau/db-schema/replication";
import {
  diagnoseReplicaDatabase,
  replicaDiagnosticId,
  type ReplicaDiagnosticDetail,
} from "../diagnostics";
import { LocalRows } from "../local-rows";
import { mainReplicaCodecs } from "./codecs";
import { mergedHistoryProof } from "./content-history-proof";
import { ReplicaIdentities } from "../reference-storage";

export function contentIdentityCheck(db: Database.Database, profile?: ReplicationProfile) {
  // 旧桌面会话把本机哈希写入 Yjs 身份。只有同一正文已通过历史回放校验的完整状态才能作证。
  const hasHistory = profile?.tables.some(
    table =>
      table.name === "content_history_resources" &&
      table.fields.some(field => field.codec === "history-resources@1")
  );
  return identityCheck(hasHistory ? db : undefined);
}

export function preparedContentIdentityCheck(db: Database.Database, verify: (id: string) => void) {
  return identityCheck(db, verify);
}

function identityCheck(db?: Database.Database, verify?: (id: string) => void) {
  const archivedState =
    db?.prepare(`SELECT v.id,json_extract(r.data,'$.stateHash')=? AS matched FROM content_history_versions v JOIN content_history_resources r ON r.version_id=v.id
    WHERE v.document_id=? ORDER BY matched DESC LIMIT 1`);
  return (doc: Y.Doc, expected: string, hash: string) => {
    if (doc.store.pendingStructs) return "REPLICA_CONTENT_PENDING_STRUCTS";
    if (doc.store.pendingDs) return "REPLICA_CONTENT_PENDING_DELETE";
    let documentId: string;
    try {
      documentId = readDocumentIdentity(doc).documentId;
    } catch {
      return "REPLICA_CONTENT_IDENTITY_MISMATCH";
    }
    if (documentId === expected) return;
    if (!/^local:[a-f0-9]{64}$/.test(documentId)) return "REPLICA_CONTENT_IDENTITY_MISMATCH";
    const proof = archivedState?.get(hash, expected) as
      | { id: string; matched: number | bigint | null }
      | undefined;
    if (!proof) return "REPLICA_CONTENT_LEGACY_PROOF_MISSING";
    if (!proof.matched) {
      const heads = db && mergedHistoryProof(db, expected, doc, hash);
      if (!heads) return "REPLICA_CONTENT_HISTORY_HASH_MISMATCH";
      for (const id of heads) verify?.(id);
      return;
    }
    verify?.(proof.id);
  };
}

export const contentReceptionInputs = [
  "collaboration_bindings",
  "content_document_intents",
] as const;

export const contentProjectionInputs = [
  ...contentReceptionInputs,
  "task_assistant_content_pin",
] as const;

export const contentObservationTables = [
  ...contentProjectionInputs,
  "content_document_cache_receipts",
  "content_document_history_receipts",
  "document_history_entries",
  "document_history_payloads",
] as const;

// 先排除没有本机历史的正文，再按文档做差集，避免每条编辑都解析全部版本。
export const pendingContentHistorySql = `(EXISTS(
  SELECT 1 FROM document_history_entries e WHERE e.document_id=d.document_id
  AND json_extract(e.metadata,'$.kind')!='baseline'
) AND EXISTS(
  SELECT e.operation_id FROM document_history_entries e WHERE e.document_id=d.document_id
  AND json_extract(e.metadata,'$.kind')!='baseline'
  EXCEPT
  SELECT CAST(json_extract(v.metadata,'$.operationId') AS TEXT)
  FROM content_history_versions v WHERE v.document_id=d.document_id
))`;

/** 正文存储类型的发布前提；业务表沿声明的引用关系自动归入对应范围。 */
export interface ContentPublicationCheckpoint {
  state: Uint8Array;
  hash: string;
  projectionRevision: string;
}
type ReadCheckpoint = (
  database: Database.Database,
  contentId: number
) => ContentPublicationCheckpoint | undefined;

function readCheckpoint(
  database: Database.Database,
  contentId: number
): ContentPublicationCheckpoint | undefined {
  const row = database
    .prepare(
      "SELECT projection_revision,state_hash,state FROM content_document_states WHERE content_id=?"
    )
    .get(contentId) as
    | { projection_revision: string; state_hash: string; state: Uint8Array }
    | undefined;
  if (!row) return;
  if (isReplicaBytes(row.state)) row.state = readDocumentState(row.state);
  if (
    !(isReplicaBytes(row.state) || Buffer.isBuffer(row.state)) ||
    !row.state.byteLength ||
    row.state.byteLength > NODE_DOCUMENT_MAX_BYTES ||
    createHash("sha256").update(row.state).digest("hex") !== row.state_hash
  )
    throw new Error("正文检查点摘要或容量不一致，原数据已保留");
  return { projectionRevision: row.projection_revision, hash: row.state_hash, state: row.state };
}

export function createContentPublicationPolicy(
  read: ReadCheckpoint = readCheckpoint,
  localScope?: ReplicaLocalScope
) {
  return function contentPublicationPolicy(
    database: Database.Database,
    profile?: ReplicationProfile,
    codecs: ReplicaCodecs = mainReplicaCodecs
  ): ReplicaPublicationPolicy {
    const identities = new ReplicaIdentities(database);
    // 用协议字段对应的实际列判定，原子组若新增内容相关列则自动退回完整检查。
    const metadata = new Map<string, Set<string>>();
    for (const [name, columns] of [
      ["project", ["last_open_time", "last_open_item_id", "pinned", "archived"]],
      [
        "walk_visits",
        [
          "kind",
          "entity_id",
          "last_seen_time",
          "seen_count",
          "muted",
          "create_time",
          "update_time",
        ],
      ],
    ] as const) {
      const table = profile?.tables.find(item => item.name === name);
      if (!table || table.chunkedBlob) continue;
      const allowed = new Set<string>(columns);
      metadata.set(
        name,
        new Set(
          table.fields
            .filter(
              field =>
                field.columns.length > 0 && field.columns.every(column => allowed.has(column))
            )
            .map(field => field.id)
        )
      );
    }
    const itemFields = profile?.tables.find(table => table.name === "project_item")?.fields;
    const directoryLinks = new Set(
      itemFields
        ?.filter(field =>
          field.columns.every(column => ["children", "parents", "projects"].includes(column))
        )
        .map(field => field.id)
    );
    const itemDetails = new Set(
      itemFields
        ?.filter(field =>
          field.columns.every(column => ["title", "update_time", "tags"].includes(column))
        )
        .map(field => field.id)
    );
    const histories = Boolean(
      profile?.tables.some(table => table.name === "content_history_versions")
    );
    const resources = profile?.tables.some(table => table.name === "resource_blobs");
    const historyResources = profile?.tables.some(
      table => table.name === "content_history_resources"
    );
    // 只复用相同正文解析出的资源编号。附件可在正文不变时到达或被移除，每轮仍在当前事务核对。
    const resourceIds = new Map<
      string,
      { ids: readonly string[]; bytes: number; snapshot?: string }
    >();
    const header = resources
      ? database.prepare(
          "SELECT state_hash AS hash,projection_revision AS projectionRevision FROM content_document_states WHERE content_id=?"
        )
      : undefined;
    let cachedBytes = 0;
    const identityIssue = contentIdentityCheck(database, profile);
    const resourceReady = (
      checkpoint: { hash: string; state?: Uint8Array },
      expected: string,
      contentId: number,
      baseline: boolean,
      snapshot?: string
    ) => {
      if (!resources) return true;
      const { hash: digest, state } = checkpoint;
      const key = digest + ":" + expected;
      const cached = resourceIds.get(key);
      let ids = cached?.ids;
      if (cached) {
        cached.snapshot = snapshot;
        resourceIds.delete(key);
        resourceIds.set(key, cached);
      }
      if (!ids) {
        if (!state) throw new Error("正文检查点验证已失效");
        const doc = new Y.Doc({ gc: false });
        try {
          Y.applyUpdate(doc, state);
          const issue = identityIssue(doc, expected, digest);
          if (issue) {
            diagnoseReplicaDatabase(
              database,
              "capture",
              "unconfirmed",
              {
                table: "content_document_states",
                reason: "history-proof",
                documentHash: replicaDiagnosticId(expected),
                rowHash: digest,
              },
              new Error(issue)
            );
            if (baseline)
              throw new Error(`${issue}: 正文 ${contentId} 完整结构或稳定身份不匹配，原输入保留`);
            return false;
          }
          const banner = doc.getMap("meta").get("bannerBg");
          const found: string[] = [];
          for (const reference of collectNodeDocumentResources(doc)) {
            if (reference.startsWith(RESOURCE_REFERENCE_PREFIX)) {
              found.push(resourceReferenceId(reference));
              continue;
            }
            if (reference.startsWith("tau-collab")) return false;
            if (isSafeResource(reference)) continue;
            if (
              reference !== banner ||
              !/^(?:#|[a-z-]+$|(?:rgb|hsl)a?\(|(?:repeating-)?(?:linear|radial|conic)-gradient\(|var\(|url\()/i.test(
                reference
              ) ||
              !isSafeResource(reference, "bannerBg")
            )
              return false;
          }
          ids = found;
          // 旧身份依赖可变的历史证明，不能仅按正文缓存准入结果。
          // 大知识库会按相同顺序遍历正文，按摘要和引用的体积限额，避免小条目逐轮互相淘汰。
          const bytes = 128 + key.length * 2 + ids.reduce((sum, id) => sum + id.length * 2 + 32, 0);
          const budget = 4 * 1024 * 1024;
          if (bytes <= budget && readDocumentIdentity(doc).documentId === expected) {
            while (cachedBytes + bytes > budget) {
              const oldest = resourceIds.entries().next().value;
              if (!oldest) break;
              resourceIds.delete(oldest[0]);
              cachedBytes -= oldest[1].bytes;
            }
            resourceIds.set(key, { ids, bytes, snapshot });
            cachedBytes += bytes;
          }
        } finally {
          doc.destroy();
        }
      }
      if (!ids.length) return true;
      const exists = database.prepare("SELECT 1 FROM resource_blobs WHERE id=?");
      return ids.every(id => Boolean(exists.get(id)));
    };
    const localContentId = (scope: string) => {
      const ref: unknown = JSON.parse(scope);
      if (
        !Array.isArray(ref) ||
        ref.length !== 3 ||
        ref.some(value => typeof value !== "string") ||
        ref[0] !== "contents"
      )
        throw new Error("正文发布范围身份无效");
      const local = identities.byReference({
        table: ref[0] as string,
        key: ref[1] as string,
        birth: ref[2] as string,
      });
      if (!local) return;
      const key = local.local;
      if (key.length !== 1) throw new Error("正文发布本机地址无效");
      const value = readSqlValue(key[0]);
      if (value.kind !== "integer") throw new Error("正文发布本机地址不是整数");
      const contentId = Number(value.value);
      if (!Number.isSafeInteger(contentId) || contentId <= 0)
        throw new Error("正文发布本机地址超过范围");
      return contentId;
    };
    const readiness = (
      contentId: number,
      baseline = false,
      committedChanges?: bigint
    ):
      | { reason: "document" | "history" | "resource"; step?: ReplicaDiagnosticDetail["step"] }
      | undefined => {
      const content = database
        .prepare(
          "SELECT d.document_id,d.revision,d.format_version,EXISTS(SELECT 1 FROM collaboration_bindings b WHERE b.content_id=c.id) AS shared,EXISTS(SELECT 1 FROM content_document_intents i WHERE i.content_id=c.id) AS pending FROM contents c LEFT JOIN content_documents d ON d.content_id=c.id WHERE c.id=?"
        )
        .get(contentId) as
        | {
            document_id: string;
            revision: string | null;
            format_version: number | bigint | null;
            shared: number | bigint;
            pending: number | bigint;
          }
        | undefined;
      if (!content) return;
      if (content.shared) return baseline ? undefined : { reason: "document" };
      if (
        !content.revision ||
        ![4, 5].includes(Number(content.format_version)) ||
        Boolean(content.pending)
      )
        return { reason: "document" };
      if (
        histories &&
        database
          .prepare(
            `SELECT 1 FROM content_documents d WHERE d.content_id=? AND ${pendingContentHistorySql}`
          )
          .get(contentId)
      )
        return { reason: "history", step: "history-entry-pending" };
      if (
        histories &&
        database
          .prepare(`SELECT 1 FROM content_history_versions v JOIN content_documents d USING(document_id)
          WHERE d.content_id=? AND json_extract(v.metadata,'$.kind')='edit'
          AND json_extract(v.metadata,'$.sealed') IS NOT 1 LIMIT 1`)
          .get(contentId)
      )
        return { reason: "history", step: "history-unsealed" };
      let checkpoint:
        | (Omit<ContentPublicationCheckpoint, "state"> & { state?: Uint8Array })
        | undefined;
      const version = !baseline && header && publicationSnapshot(database, committedChanges);
      const snapshot = version ? `${contentId}:${version}` : undefined;
      if (snapshot && header) {
        const observed = header.get(contentId) as
          | { hash: string; projectionRevision: string }
          | undefined;
        if (
          observed &&
          resourceIds.get(observed.hash + ":" + content.document_id)?.snapshot === snapshot
        )
          checkpoint = observed;
      }
      checkpoint ??= read(database, contentId);
      if (!checkpoint || checkpoint.projectionRevision !== content.revision)
        return { reason: "document" };
      if (!resourceReady(checkpoint, content.document_id, contentId, baseline, snapshot))
        return { reason: "resource" };
      if (
        historyResources &&
        database
          .prepare(
            `SELECT 1 FROM content_history_versions v JOIN content_documents d USING(document_id) LEFT JOIN content_history_resources r ON r.version_id=v.id WHERE d.content_id=? AND r.version_id IS NULL LIMIT 1`
          )
          .get(contentId)
      )
        return { reason: "resource", step: "history-resources" };
      // 本机历史回执已匹配时，无需再解码复制行来证明同一份正文已发布。
      if (
        !histories ||
        database
          .prepare(
            "SELECT 1 FROM content_document_history_receipts WHERE content_id=? AND state_hash=?"
          )
          .get(contentId, checkpoint.hash)
      )
        return;
      return (!baseline &&
        profile &&
        isReplicaFieldPublished(
          database,
          profile,
          "content_document_states",
          [sqlValue(BigInt(contentId))],
          "state"
        )) ||
        (historyResources &&
          database
            .prepare(`SELECT 1 FROM content_history_versions v JOIN content_history_resources r ON r.version_id=v.id
              WHERE v.document_id=? AND json_extract(r.data,'$.stateHash')=? LIMIT 1`)
            .get(content.document_id, checkpoint.hash))
        ? undefined
        : { reason: "history", step: "history-receipt" };
    };
    // 诊断只描述刚刚阻塞的检查，避免再次读取和解码整份正文。
    let lastBlocked:
      | { scope: string; issue: NonNullable<ReturnType<typeof readiness>> }
      | undefined;
    return {
      // 发件资格每次封组都重新核对，只有共享绑定和编辑意图改变收件准入。
      localInputs: contentReceptionInputs,
      metadataOnly(table, kind, fields) {
        const allowed = metadata.get(table);
        return (
          !!allowed &&
          (kind === "update" || (table === "walk_visits" && kind === "create")) &&
          fields.length > 0 &&
          fields.every(id => allowed.has(id))
        );
      },
      assertBaselineReady(snapshot) {
        const contents = profile?.tables.find(table => table.name === "contents");
        const local =
          snapshot ?? (profile && new LocalRows(database, profile, codecs, undefined, localScope));
        for (const row of database
          .prepare("SELECT id FROM contents ORDER BY id")
          .iterate() as Iterable<{ id: number | bigint }>) {
          if (contents && local?.isLocal(contents, row)) continue;
          const id = Number(row.id);
          if (!Number.isSafeInteger(id) || id <= 0 || readiness(id, true) !== undefined)
            throw new Error(
              `REPLICA_BASELINE_NOT_READY: 正文 ${row.id} 或历史尚未准备，原材料保留`
            );
        }
      },
      scopes(event, current) {
        // 条目属性修改仍需等自己的正文准备好，目录变动和混合写入保留全部新旧引用。
        const detailsOnly = event.mutations.every(
          m =>
            m.kind === "update" &&
            m.row.table === "project_item" &&
            Object.keys(m.fields).every(id => itemDetails.has(id))
        );
        if (!detailsOnly) return referencedPublicationScopes(event, current, "contents");
        return referencedPublicationScopes(
          event,
          ref => {
            const row = current(ref);
            if (!row || ref.table !== "project_item") return row;
            return {
              ...row,
              fields: Object.fromEntries(
                Object.entries(row.fields).filter(([id]) => !directoryLinks.has(id))
              ),
            };
          },
          "contents"
        );
      },
      ready(scope, committedChanges) {
        const contentId = localContentId(scope);
        if (contentId === undefined) throw new Error("正文发布范围尚未映射到本机");
        const issue = readiness(contentId, false, committedChanges);
        lastBlocked = issue && { scope, issue };
        return !issue;
      },
      diagnosticScope(scope) {
        const contentId = localContentId(scope);
        const detail = { table: "contents", rowHash: replicaDiagnosticId(scope) };
        if (contentId === undefined) return { ...detail, reason: "document" };
        const blocked = lastBlocked?.scope === scope ? lastBlocked.issue : readiness(contentId);
        lastBlocked = undefined;
        const document = database
          .prepare("SELECT document_id FROM content_documents WHERE content_id=?")
          .get(contentId) as { document_id: string } | undefined;
        let step = blocked?.step;
        if (step === "history-receipt") {
          step = database
            .prepare("SELECT 1 FROM content_document_history_receipts WHERE content_id=?")
            .get(contentId)
            ? "history-receipt-stale"
            : "history-receipt-missing";
        }
        return {
          ...detail,
          reason: blocked?.reason,
          step,
          documentHash: document?.document_id
            ? replicaDiagnosticId(document.document_id)
            : undefined,
        };
      },
      allReceivable() {
        return !database
          .prepare(
            "SELECT 1 FROM content_document_intents UNION ALL SELECT 1 FROM collaboration_bindings LIMIT 1"
          )
          .get();
      },
      receivable(scope) {
        const id = localContentId(scope);
        if (id === undefined) return true;
        return !database
          .prepare(
            "SELECT 1 FROM content_document_intents WHERE content_id=? UNION ALL SELECT 1 FROM collaboration_bindings WHERE content_id=? LIMIT 1"
          )
          .get(id, id);
      },
    };
  };
}

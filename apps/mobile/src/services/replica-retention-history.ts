import type { ContentCacheHistoryVersion } from "@tau/database-replication/main/content-cache-roots";
import type { ReplicaDriver } from "@tau/database-replication/driver";
import * as Y from "yjs";

/** 沿原生缓存的检查点链逐版本读取，借用的文档只在本次迭代内有效。 */
export function* mobileReplicaHistoryDocuments(db: ReplicaDriver["db"]): Generator<Y.Doc> {
  let document: string | undefined,
    baseline: string | undefined,
    sequence = -1,
    checkpoint = -1;
  let doc: Y.Doc | undefined;
  try {
    for (const row of db
      .prepare(
        "SELECT document_id,sequence,baseline_id,checkpoint,state FROM local_content_history ORDER BY document_id,sequence"
      )
      .iterate() as Iterable<{
      document_id: string;
      sequence: number | bigint;
      baseline_id: string;
      checkpoint: number | bigint;
      state: Uint8Array;
    }>) {
      const at = Number(row.sequence),
        base = Number(row.checkpoint);
      if (
        typeof row.document_id !== "string" ||
        !row.document_id ||
        typeof row.baseline_id !== "string" ||
        !row.baseline_id ||
        !Number.isSafeInteger(at) ||
        !Number.isSafeInteger(base) ||
        at < 0 ||
        base < 0 ||
        base > at ||
        !(row.state instanceof Uint8Array) ||
        !row.state.length
      )
        throw new Error("REPLICA_ROOTS_INVALID: 本机历史输入无效");
      const changed = document !== row.document_id;
      if (changed) {
        sequence = -1;
        checkpoint = -1;
        baseline = undefined;
      }
      if (
        at !== sequence + 1 ||
        (base !== at && (base !== checkpoint || baseline !== row.baseline_id))
      )
        throw new Error("REPLICA_ROOTS_INVALID: 本机历史检查点链不完整");
      if (base === at) {
        doc?.destroy();
        doc = new Y.Doc({ gc: false });
      }
      if (!doc) throw new Error("REPLICA_ROOTS_INVALID: 本机历史缺少检查点");
      Y.applyUpdate(doc, row.state);
      if (doc.store.pendingDs || doc.store.pendingStructs)
        throw new Error("REPLICA_ROOTS_INVALID: 本机历史缺少结构依赖");
      document = row.document_id;
      baseline = row.baseline_id;
      sequence = at;
      checkpoint = base;
      yield doc;
    }
  } finally {
    doc?.destroy();
  }
}

export function* mobileReplicaHistoryVersions(
  db: ReplicaDriver["db"]
): Generator<ContentCacheHistoryVersion> {
  for (const row of db
    .prepare(
      "SELECT document_id,sequence,operation_id,baseline_id,metadata FROM local_content_history ORDER BY document_id,sequence"
    )
    .iterate() as Iterable<{
    document_id: string;
    sequence: number | bigint;
    operation_id: string;
    baseline_id: string;
    metadata: string;
  }>) {
    const { stateHash } = JSON.parse(row.metadata) as { stateHash?: string };
    yield {
      cache: row.document_id,
      sequence: row.sequence,
      operation: row.operation_id,
      metadata: row.metadata,
      baselineKeys: [
        ...(stateHash
          ? [`observed-base:${JSON.stringify([row.document_id, stateHash, row.metadata])}`]
          : []),
        `observed-mobile-base:${JSON.stringify([row.document_id, row.baseline_id, row.metadata])}`,
        `mobile-base:${row.baseline_id}`,
      ],
    };
  }
}

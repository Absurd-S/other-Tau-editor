import { createHash } from "node:crypto";
import { cacheRecoverySourceKey, type CollaborationSession } from "@tau/collaboration";
import type { CollaborationLocalStore } from "../collaboration/local-store";
import { sourceDraftKey } from "../collaboration/content-local-state";
import { archiveCacheSession } from "../collaboration/cache-recovery";
import { RecoveryRowStore } from "@tau/database-replication/recovery-rows";

/** 只保全尚未交接的原稿；活动行和原会话均继续保留。 */
export function promoteCacheDrafts(
  store: CollaborationLocalStore,
  info: CollaborationSession,
  check: () => void
) {
  return store.db
    .transaction(() => {
      check();
      const rows = store.db
        .prepare(`SELECT 'document_drafts' AS kind,view_id AS view,'' AS node,'' AS field FROM document_drafts WHERE document_id=? AND applied=0
      UNION ALL SELECT 'input_drafts',view_id,node_id,field FROM input_drafts WHERE document_id=? AND applied=0`)
        .all(info.id, info.id) as { kind: string; view: string; node: string; field: string }[];
      if (!rows.length) return;
      const sourceKey = cacheRecoverySourceKey(info);
      const archive = new RecoveryRowStore(
        store.db,
        "cache-pending-drafts",
        new Set(["document_drafts", "input_drafts", "settings"])
      );
      const unseen: string[] = [];
      for (const row of rows) {
        const input = row.kind === "input_drafts";
        const key = sourceDraftKey(row.view, row.node, row.field);
        const base =
          input && store.db.prepare("SELECT 1 FROM settings WHERE key=?").get(key)
            ? archive.fingerprint({ table: "settings", key: [key] })
            : null;
        const id = createHash("sha256")
          .update(
            JSON.stringify([
              sourceKey,
              archive.fingerprint({
                table: row.kind,
                key: input ? [row.view, row.node, row.field] : [row.view],
              }),
              base,
            ])
          )
          .digest("hex");
        if (!store.db.prepare("SELECT 1 FROM cache_recovery_drafts WHERE id=?").get(id))
          unseen.push(id);
      }
      if (!unseen.length) return;
      const batch = archiveCacheSession(store.db, info.id, "未确认草稿交接");
      const save = store.db.prepare(
        "INSERT INTO cache_recovery_drafts(id,document_id,batch_id) VALUES(?,?,?)"
      );
      for (const id of unseen) save.run(id, info.id, batch);
      return batch;
    })
    .immediate();
}

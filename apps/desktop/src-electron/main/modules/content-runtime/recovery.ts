import type { CollaborationLocalStore } from "../collaboration/local-store";
import { sourceDraftKey, type ContentLocalState } from "../collaboration/content-local-state";
import type { RuntimeSession } from "../collaboration/types";
import type { NodeSessionUpdates } from "../collaboration/node-session-updates";
import { recoverArchivedCache } from "./recover-cache";
import { promoteCacheDrafts } from "./promote-cache-drafts";

/** 无活动视图时先保全旧稿，再沿正式写入协调器接纳；源行在确认前不退出。 */
export async function recoverContentDrafts(
  store: CollaborationLocalStore,
  session: RuntimeSession,
  updates: NodeSessionUpdates,
  isCurrent: () => boolean,
  trustedState?: Uint8Array
) {
  const info = session.info;
  if (
    !isCurrent() ||
    info.frozen ||
    info.leaving ||
    info.status !== "active" ||
    (info.role !== "owner" && info.role !== "editor") ||
    info.mode !== "local" ||
    !info.source?.librarySourceId ||
    !info.source.contentDocumentId
  )
    return false;
  const check = () => {
    if (!isCurrent()) throw new Error("正文草稿恢复期间视图或来源已变化，原稿保留");
  };
  promoteCacheDrafts(store, info, check);
  await recoverArchivedCache(store, updates, session, check, trustedState);
  return true;
}

export function saveSourceInput(
  store: CollaborationLocalStore,
  state: ContentLocalState,
  identity: import("../collaboration/content-local-state").InputDraftIdentity,
  viewId: string,
  draft: import("@tau/collaboration").ContentInputDraft
) {
  if (
    draft.baseValue !== undefined &&
    (typeof draft.baseValue !== "string" || Buffer.byteLength(draft.baseValue) > 8 * 1024 * 1024)
  )
    throw new Error("源码草稿基线无效");
  const key = sourceDraftKey(viewId, draft.nodeId, draft.field);
  store.db.transaction(() => {
    state.saveInputDraft(identity, viewId, draft);
    const row = store.db
      .prepare(
        "SELECT sequence,applied FROM input_drafts WHERE view_id=? AND node_id=? AND field=?"
      )
      .get(viewId, draft.nodeId, draft.field) as { sequence: number; applied: number } | undefined;
    if (row?.sequence === draft.sequence && !row.applied && typeof draft.baseValue === "string") {
      const old = store.get<{ sequence: number; value: string } | null>(key, null);
      if (old?.sequence === draft.sequence && old.value !== draft.baseValue)
        throw new Error("源码草稿基线冲突");
      store.set(key, { sequence: draft.sequence, value: draft.baseValue });
    }
  })();
}

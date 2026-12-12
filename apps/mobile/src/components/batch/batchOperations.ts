import * as tauri from "../../services/tauri";
import {
  assertContentWriteContext,
  type ContentWriteContext,
} from "../../services/content-write-context";

export interface BatchTagChange {
  addTags: string[];
  removeTags: string[];
}

/** 计算单条内容的标签差量，返回更新后的标签数组及是否发生实际变化。 */
export function applyBatchTagChange(
  currentTags: readonly string[],
  change: BatchTagChange
): { nextTags: string[]; changed: boolean } {
  const removeSet = new Set(change.removeTags);
  const nextTags = currentTags.filter(tag => !removeSet.has(tag));
  const seen = new Set(nextTags);
  for (const tag of change.addTags) {
    if (!seen.has(tag)) {
      seen.add(tag);
      nextTags.push(tag);
    }
  }
  const changed =
    nextTags.length !== currentTags.length || nextTags.some((tag, i) => tag !== currentTags[i]);
  return { nextTags, changed };
}

export type BatchChange =
  | { type: "tag"; change: BatchTagChange }
  | { type: "pin"; isTop: boolean }
  | { type: "delete" };

async function applyChange(
  kind: tauri.BatchItemsFilter["kind"],
  item: tauri.BatchItem,
  change: BatchChange,
  context: ContentWriteContext
) {
  const { id } = item;
  switch (change.type) {
    case "tag": {
      const { nextTags, changed } = applyBatchTagChange(item.tags, change.change);
      if (!changed) return;
      const update = kind === "card" ? tauri.updateCardTags : tauri.articleUpdate;
      await update({ id, tags: nextTags }, context);
      return;
    }
    case "pin": {
      if (item.isTop === change.isTop) return;
      const update = kind === "card" ? tauri.updateCardTop : tauri.articleUpdate;
      await update({ id, isTop: change.isTop }, context);
      return;
    }
    case "delete": {
      const remove = kind === "card" ? tauri.deleteCard : tauri.articleDelete;
      if ((await remove(id, context)) <= 0) throw new Error("BATCH_DELETE_FAILED");
    }
  }
}

export function isDatabaseReplaced(error: unknown) {
  return String(error).includes("DATABASE_REPLACED");
}

export async function runBatchMutation(
  kind: tauri.BatchItemsFilter["kind"],
  items: readonly tauri.BatchItem[],
  change: BatchChange,
  context: ContentWriteContext
) {
  const failedIds = new Set<number>();
  for (const item of items) {
    assertContentWriteContext(context);
    try {
      await applyChange(kind, item, change, context);
    } catch (error) {
      // 原生可能先于前端发现同名库已替换，不能把它作为单条失败继续写。
      if (isDatabaseReplaced(error)) throw error;
      failedIds.add(item.id);
    }
    assertContentWriteContext(context);
  }
  return failedIds;
}

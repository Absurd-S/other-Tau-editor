import type { WhiteboardModelCommand } from "@tau/collaboration";
import type { getWhiteboardDirectory, updateWhiteboardMeta } from "@/commands";
import type { BoardCanvasHandle } from "./components/BoardCanvas";
import { normalizeTags, type WhiteboardInfo } from "./model";

export class WhiteboardTitleConflict extends Error {}

function needsRename(original: string, current: string, desired: string) {
  if (current === desired) return false;
  if (current !== original) throw new WhiteboardTitleConflict();
  return true;
}

function titleEdit(current: string, desired: string): WhiteboardModelCommand {
  return { type: "edit_title", edit: { offset: 0, remove: current.length, text: desired } };
}

async function renameFromList(
  databaseName: string,
  documentId: string,
  contentId: number,
  original: string,
  desired: string
) {
  const { whiteboardDocumentEntry } = await import("@/services/whiteboard-documents/registry");
  const entry = whiteboardDocumentEntry({ databaseName, contentId }, documentId);
  const release = entry.retain();
  try {
    const client = await entry.open();
    const { frozen, phase } = client.getSnapshot();
    if (client.isDisposed || client.needsReopen || frozen) throw new Error("白板文档当前不可写");
    const current = client.model.title.toString();
    if (needsRename(original, current, desired)) {
      if (phase === "error") throw new Error("白板文档当前不可写");
      client.model.submit([titleEdit(current, desired)], null);
    }
    await client.flush();
  } finally {
    release();
  }
}

export async function saveWhiteboardInfo(
  databaseName: string,
  commands: {
    getWhiteboardDirectory: typeof getWhiteboardDirectory;
    updateWhiteboardMeta: typeof updateWhiteboardMeta;
  },
  initial: WhiteboardInfo & { id: number },
  next: WhiteboardInfo,
  canvas?: BoardCanvasHandle
) {
  const patch: Partial<WhiteboardInfo> = {};
  const desired = next.title.trim();
  if (desired !== initial.title.trim()) {
    if (canvas?.document) {
      // 详情页沿用画布的提交来源，让改名进入当前撤销历史。
      const api = canvas.document;
      const current = api.snapshot().title;
      if (needsRename(initial.title, current, desired))
        await api.submit([titleEdit(current, desired)]);
      else await canvas.flush();
    } else {
      const [board] = await commands.getWhiteboardDirectory(initial.id);
      if (!board) throw new Error("白板不存在");
      if (board.documentId) {
        const page = board.whiteboardContentList.find(p => p.data.documentId === board.documentId);
        if (!page) throw new Error("白板文档缺少可用页面");
        await renameFromList(databaseName, board.documentId, page.id, initial.title, desired);
      } else if (needsRename(initial.title, board.title, desired)) {
        patch.title = desired;
      }
    }
  }

  const description = next.description.trim();
  if (description !== (initial.description ?? "").trim()) patch.description = description;
  const tags = normalizeTags(next.tags);
  if (tags.length !== initial.tags.length || tags.some((tag, i) => tag !== initial.tags[i]))
    patch.tags = tags;
  if (Object.keys(patch).length) return commands.updateWhiteboardMeta(initial.id, patch);
}

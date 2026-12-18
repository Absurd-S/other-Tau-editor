import { createTestDocument } from "@tau/collaboration/src/testing/node-document";
import { expect, it } from "vitest";
import type { Descendant } from "slate";
import { readNodeDocument } from "@tau/collaboration";
import { createContentSnapshot } from "../snapshot";
import { putSnapshot, releaseConversationSnapshots, reuseEditSnapshot } from "../snapshot-store";
import { getMarkdown } from "@/utils/markdown";
import {
  removeActiveEditingSession,
  updateActiveEditingSessionContent,
  upsertActiveEditingSession,
} from "../active-editor-session";

it("协作文档还原后应使用 formatted 文本更新文章快照", async () => {
  const content = [
    { type: "paragraph", children: [{ type: "formatted", text: "" }] },
    {
      type: "paragraph",
      children: [{ type: "formatted", text: "正文", bold: true }],
    },
  ] satisfies Descendant[];
  const doc = await createTestDocument(
    {
      title: "文章",
      bannerBg: "",
      bannerPosition: "center",
      content,
    },
    { documentId: "article", baselineId: "base", epoch: 0 }
  );
  const sessionId = "article-collaboration-snapshot";
  try {
    upsertActiveEditingSession({
      sessionId,
      contentId: 1,
      entityType: "article",
      entityId: 1,
      content,
    });
    const restored = readNodeDocument(doc).content as Descendant[];
    expect(restored[0]).toMatchObject({
      children: [{ type: "formatted", text: "" }],
    });
    const updated = updateActiveEditingSessionContent(sessionId, restored);

    expect(updated?.snapshot.markdown).toBe("**正文**\n");
    expect(getMarkdown(restored)).toBe("**正文**\n");
    expect(updated?.snapshot.positionMap.slateToMarkdown({ path: [1, 0], offset: 1 })).toEqual({
      line: 0,
      ch: 3,
    });
  } finally {
    removeActiveEditingSession(sessionId);
    doc.destroy();
  }
});

// 同步库合并远端写入时，本机 revision 可能不变。
it("同版本复用要求库、协作基线、合并后状态和选区都一致", () => {
  const owner = "main-chat:snapshot";
  const content = [
    { type: "paragraph", children: [{ type: "formatted", text: "正文" }] },
  ] satisfies Descendant[];
  const state = {
    content,
    revision: "local",
    identity: { documentId: "doc", baselineId: "v1", epoch: 1 },
    state: new Uint8Array([1, 2]),
  };
  const snapshot = createContentSnapshot(content, "database");
  snapshot.revision = state.revision;
  snapshot.editState = {
    state: state.state,
    identity: state.identity,
    contentId: 1,
    databaseName: "library",
  };
  putSnapshot(snapshot, owner);
  try {
    const lookup = (next = state) => reuseEditSnapshot("library", 1, next, undefined, owner);
    expect(lookup(structuredClone(state))).toBe(snapshot);
    expect(lookup({ ...state, state: new Uint8Array([1, 3]) })).toBeNull();
    expect(lookup({ ...state, identity: { ...state.identity, epoch: 2 } })).toBeNull();
    expect(reuseEditSnapshot("other", 1, state, undefined, owner)).toBeNull();
    const point = { path: [0, 0], offset: 1 };
    expect(
      reuseEditSnapshot(
        "library",
        1,
        state,
        { anchor: point, focus: point, isCollapsed: true },
        owner
      )
    ).toBeNull();
  } finally {
    releaseConversationSnapshots(owner);
  }
});

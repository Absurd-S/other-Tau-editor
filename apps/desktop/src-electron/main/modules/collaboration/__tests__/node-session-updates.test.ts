// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { NodeTree } from "@tau/collaboration";
import { readCacheRecoveryPackets } from "./cache-recovery.helpers";
import { setupNodeUpdates } from "./node-session-updates.helpers";

const cleanup: (() => void)[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const run of cleanup.splice(0).reverse()) run();
});
const setup = () => setupNodeUpdates(cleanup);

describe("协议 2 桌面增量接纳", () => {
  it("接收资料库状态保留耐久正文而不伪造本机作者历史", async () => {
    const { session, store, queue, update } = await setup();
    session.info.source = {
      databaseName: "library.db",
      contentId: 1,
      contentCreatedAt: 1,
      librarySourceId: "library",
      contentDocumentId: "document",
    };
    const bytes = update();
    await queue.apply(
      session,
      { bytes: bytes.byteLength, build: async () => bytes, authoritative: true, history: false },
      () => undefined
    );
    const cached = store.load(session.info.id);
    try {
      const tree = new NodeTree(cached.doc);
      try {
        expect(tree.nodeSnapshot("source").code).toBe("原文新增");
      } finally {
        tree.dispose();
      }
      expect(store.db.prepare("SELECT metadata FROM document_history_entries").all()).toEqual([]);
    } finally {
      cached.doc.destroy();
    }
    const next = update();
    await queue.apply(session, next, () => undefined);
    expect(
      store.db
        .prepare(
          "SELECT metadata FROM document_history_entries WHERE json_extract(metadata,'$.kind')='edit'"
        )
        .all()
    ).toHaveLength(1);
  });
  it("本机会话编号与二进制正文身份不同仍按原基线接纳，并按会话编号恢复日志", async () => {
    const { session, store, queue, update } = await setup();
    session.info = { ...session.info, id: "local-routing-id" };
    store.create(session.info, session.doc);
    await queue.apply(session, update(), () => undefined);
    const cached = store.load(session.info.id);
    try {
      expect(cached.doc.getMap("meta").get("documentId")).toBe("document");
      const tree = new NodeTree(cached.doc);
      try {
        expect(tree.nodeSnapshot("source").code).toBe("原文新增");
      } finally {
        tree.dispose();
      }
    } finally {
      cached.doc.destroy();
    }
  });
  it("未确认的整份视图独立保存，迟到旧批次不覆盖；只有原代次已耐久包含全部操作才确认", async () => {
    const { state, session, peer, queue, update, store } = await setup();
    const identity = {
      workspaceId: "workspace",
      documentId: session.info.id,
      baselineId: "baseline",
      epoch: 0,
    };
    const bytes = update();
    const snapshot = Y.encodeStateAsUpdate(peer.doc);
    state.saveDocumentDraft(identity, "view", { state: snapshot, sequence: 2 });
    state.saveDocumentDraft(identity, "view", {
      state: Y.encodeStateAsUpdate(session.doc),
      sequence: 1,
    });
    expect(state.documentDrafts("workspace")[0].state).toEqual(Buffer.from(snapshot));
    queue.confirmDrafts(session.doc, session.info.id);
    expect(state.hasDocumentDrafts("workspace")).toBe(true);
    const failure = vi.spyOn(store, "append").mockImplementation(() => {
      throw new Error("磁盘满");
    });
    await expect(queue.apply(session, bytes, () => {})).rejects.toThrow("磁盘满");
    expect(state.hasDocumentDrafts("workspace")).toBe(true);
    failure.mockRestore();
    await queue.apply(session, bytes, () => {});
    expect(state.hasDocumentDrafts("workspace")).toBe(false);
    state.saveDocumentDraft({ ...identity, epoch: 1 }, "other-view", {
      state: snapshot,
      sequence: 1,
    });
    queue.confirmDrafts(session.doc, session.info.id);
    expect(state.documentDrafts("workspace")).toHaveLength(1);
    expect(() =>
      state.saveDocumentDraft(identity, "other-view", { state: snapshot, sequence: 3 })
    ).toThrow("来源已变化");
  });
  it("保存先于内存应用，重复请求不会丢字，缓存摘要损坏明确拒绝", async () => {
    const { store, session, queue, update } = await setup();
    const bytes = update();
    await queue.apply(session, bytes, () => {});
    await queue.apply(session, bytes, () => {});
    const loaded = store.load(session.info.id),
      tree = new NodeTree(loaded.doc);
    try {
      expect(tree.nodeSnapshot("source").code).toBe("原文新增");
    } finally {
      tree.dispose();
      loaded.doc.destroy();
    }
    store.db.prepare("UPDATE sessions SET state_hash=? WHERE id=?").run("bad", session.info.id);
    expect(() => store.load(session.info.id)).toThrow("摘要");
    expect(store.list()).toHaveLength(1);
  });

  it("落盘失败不修改当前正文，暂停写入后不接受排队中的旧编辑", async () => {
    const { store, session, queue, update } = await setup();
    const before = Y.encodeStateAsUpdate(session.doc);
    const append = vi.spyOn(store, "append").mockImplementation(() => {
      throw new Error("磁盘满");
    });
    await expect(queue.apply(session, update(), () => {})).rejects.toThrow("磁盘满");
    expect(Y.encodeStateAsUpdate(session.doc)).toEqual(before);
    append.mockRestore();
    let checks = 0;
    await expect(
      queue.apply(session, Y.encodeStateAsUpdate(session.doc), () => {
        if (++checks > 1) throw new Error("已冻结");
      })
    ).rejects.toThrow("已冻结");
    expect(Y.encodeStateAsUpdate(session.doc)).toEqual(before);
  });

  it("异步校验期间的纯删除也触发重验，不仅比较不变的状态向量", async () => {
    const { session, queue, update, store } = await setup();
    let checks = 0;
    await queue.apply(session, update(), () => {
      if (++checks === 1) queueMicrotask(() => session.doc.getText("title").delete(0, 1));
    });
    expect(checks).toBe(4);
    expect(session.doc.getText("title").toString()).toBe("题");
    const loaded = store.load(session.info.id);
    try {
      expect(loaded.doc.getText("title").toString()).toBe("题");
    } finally {
      loaded.doc.destroy();
    }
  });

  it("坏会话元数据备份后丢弃，不妨碍列出其他会话", async () => {
    const { store, session } = await setup();
    store.create({ ...session.info, id: "healthy" }, session.doc);
    store.db.prepare("UPDATE sessions SET metadata='bad' WHERE id=?").run(session.info.id);
    expect(store.list().map(info => info.id)).toEqual(["healthy"]);
    expect(store.db.prepare("SELECT 1 FROM sessions WHERE id='document'").get()).toBeUndefined();
    const [backup] = readCacheRecoveryPackets(store.db, "sessions");
    expect(backup.id).toEqual({ type: "text", bytes: Uint8Array.from(Buffer.from("document")) });
    expect(backup.metadata).toEqual({ type: "text", bytes: Uint8Array.from(Buffer.from("bad")) });
    expect(backup.state.type).toBe("blob");
  });
});

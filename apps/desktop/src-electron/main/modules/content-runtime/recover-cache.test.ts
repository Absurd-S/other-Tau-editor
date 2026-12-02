// @vitest-environment node
import * as Y from "yjs";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NodeTree } from "@tau/collaboration";
import { setupNodeUpdates } from "../collaboration/__tests__/node-session-updates.helpers";
import { sourceDraftKey } from "../collaboration/content-local-state";
import { SqliteCacheRecovery } from "../collaboration/cache-recovery-store";
import { NodeSessionUpdates } from "../collaboration/node-session-updates";
import { CollaborationLocalStore } from "../collaboration/local-store";
import { ContentLocalState } from "../collaboration/content-local-state";
import { SqliteNodeSessionJournal } from "./sqlite-node-session-journal";
import { recoverArchivedCache } from "./recover-cache";

const cleanup: (() => void)[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const run of cleanup.splice(0).reverse()) run();
});
const setup = () => setupNodeUpdates(cleanup);

async function archivedInputs(value = "恢复的源码") {
  const f = await setup();
  f.session.info.source = {
    databaseName: "before.db",
    contentId: 7,
    contentCreatedAt: 123,
    librarySourceId: "source-library",
    contentDocumentId: "global-document",
  };
  f.store.metadata(f.session.info);
  f.store.append(f.session.info.id, f.update());
  const identity = {
    workspaceId: "before",
    documentId: f.session.info.id,
    baselineId: "baseline",
    epoch: 0,
  };
  f.state.saveInputDraft(identity, "lost-view", {
    nodeId: "source",
    field: "code",
    value,
    revision: "observed",
    sequence: 4,
  });
  f.store.set(sourceDraftKey("lost-view", "source", "code"), { value: "原文新增", sequence: 4 });
  f.store.set("device-credentials", { secret: "fixture-private" });
  const batch = f.store.discard(f.session.info.id, "恢复演练");
  f.store.create(f.session.info, f.session.doc);
  return { ...f, batch };
}
const codeOf = (doc: Y.Doc) => {
  const tree = new NodeTree(doc);
  try {
    return tree.textField("source", "code").toString();
  } finally {
    tree.dispose();
  }
};
async function forkCache(f: Awaited<ReturnType<typeof archivedInputs>>) {
  const directory = mkdtempSync(join(tmpdir(), "tau-cache-recovery-fork-"));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  await f.store.db.backup(join(directory, "collaboration.db"));
  const store = new CollaborationLocalStore(directory);
  cleanup.push(() => store.db.close());
  const doc = new Y.Doc({ gc: false });
  cleanup.push(() => doc.destroy());
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(f.session.doc));
  const session = { ...f.session, info: structuredClone(f.session.info), doc };
  const queue = new NodeSessionUpdates(
    new SqliteNodeSessionJournal(store),
    new ContentLocalState(store.db)
  );
  return { store, session, queue };
}
const acknowledgedInputs = (store: CollaborationLocalStore) =>
  store.db
    .prepare(
      "SELECT r.id FROM cache_recovery_adoption_materials m JOIN recovery_records r ON r.id=m.record_id WHERE r.table_name='input_drafts'"
    )
    .all();

describe("原始缓存材料的自动重新接纳", () => {
  it("资源准备期间新视图接管时不提交旧纯文本，关闭视图后仍能恢复", async () => {
    const f = await archivedInputs();
    let active = false,
      intercept = true;
    const queue = new NodeSessionUpdates(
      new SqliteNodeSessionJournal(f.store),
      f.state,
      async () => {
        if (intercept) active = true;
        return null;
      }
    );
    const before = Y.encodeStateAsUpdate(f.session.doc);
    await expect(
      recoverArchivedCache(
        f.store,
        queue,
        f.session,
        () => undefined,
        undefined,
        () => !active
      )
    ).rejects.toThrow("编辑视图已接管");
    expect(Y.encodeStateAsUpdate(f.session.doc)).toEqual(before);
    expect(acknowledgedInputs(f.store)).toEqual([]);
    const untouched = f.store.load(f.session.info.id);
    try {
      expect(Y.encodeStateAsUpdate(untouched.doc)).toEqual(before);
    } finally {
      untouched.doc.destroy();
    }
    intercept = false;
    active = false;
    await recoverArchivedCache(
      f.store,
      queue,
      f.session,
      () => undefined,
      undefined,
      () => !active
    );
    expect(codeOf(f.session.doc)).toBe("恢复的源码");
    expect(
      f.store.db
        .prepare(
          "SELECT metadata FROM document_history_entries WHERE json_extract(metadata,'$.source')='cache-recovery'"
        )
        .all()
    ).toHaveLength(1);
  });

  it("正常输入已确认并让位为原包后，旧前缀稿不能在用户改回原文时复活", async () => {
    const f = await archivedInputs("旧稿：原文新增");
    f.state.saveInputDraft(
      { workspaceId: "before", documentId: f.session.info.id, baselineId: "baseline", epoch: 0 },
      "lost-view",
      { nodeId: "source", field: "code", value: "后来的普通输入", revision: "new", sequence: 5 }
    );
    await recoverArchivedCache(f.store, f.queue, f.session, () => undefined);
    const edit = async (value: string) => {
      const peer = new Y.Doc({ gc: false });
      Y.applyUpdate(peer, Y.encodeStateAsUpdate(f.session.doc));
      const vector = Y.encodeStateVector(peer),
        tree = new NodeTree(peer);
      try {
        const text = tree.textField("source", "code");
        text.delete(0, text.length);
        text.insert(0, value);
        await f.queue.apply(f.session, Y.encodeStateAsUpdate(peer, vector), () => undefined);
      } finally {
        tree.dispose();
        peer.destroy();
      }
    };
    await edit("后来的普通输入");
    await edit("原文新增");
    f.store.compact(f.session.info.id, f.session.doc);
    f.store.discard(f.session.info.id, "closed after confirmed input");
    f.store.db.prepare("DELETE FROM input_drafts WHERE document_id=?").run(f.session.info.id);
    f.store.create(f.session.info, f.session.doc);
    await recoverArchivedCache(f.store, f.queue, f.session, () => undefined);
    expect(codeOf(f.session.doc)).toBe("原文新增");
  });
  it("同视图的后到高序号原稿阻止旧归档重新执行，成功后旧稿也不会复活", async () => {
    const f = await archivedInputs();
    f.state.saveInputDraft(
      { workspaceId: "before", documentId: f.session.info.id, baselineId: "baseline", epoch: 0 },
      "lost-view",
      { nodeId: "source", field: "code", value: "后到的新源码", revision: "new", sequence: 5 }
    );
    f.store.set(sourceDraftKey("lost-view", "source", "code"), { value: "原文新增", sequence: 5 });
    await recoverArchivedCache(f.store, f.queue, f.session, () => undefined);
    expect(codeOf(f.session.doc)).toBe("原文新增");
    const { recoverContentDrafts } = await import("./recovery");
    await recoverContentDrafts(f.store, f.session, f.queue, () => true);
    expect(codeOf(f.session.doc)).toBe("后到的新源码");
    await recoverArchivedCache(f.store, f.queue, f.session, () => undefined);
    expect(codeOf(f.session.doc)).toBe("后到的新源码");
    expect(f.state.hasPendingDrafts(f.session.info.id)).toBe(false);
  });
  it("同份旧源码在两个独立缓存恢复后合并只保留一次输入", async () => {
    const f = await archivedInputs(),
      other = await forkCache(f),
      doc = other.session.doc;
    const output =
      process.env.TAU_CACHE_PARALLEL_OUTPUT &&
      join(process.env.TAU_CACHE_PARALLEL_OUTPUT, "desktop");
    if (output) {
      mkdirSync(output, { recursive: true });
      await f.store.db.backup(join(output, "source.db"));
      writeFileSync(
        join(output, "expected.json"),
        JSON.stringify({
          cacheId: f.session.info.id,
          node: "source",
          field: "code",
          value: "恢复的源码",
        })
      );
    }
    other.store.db.pragma("journal_mode=DELETE");
    for (const [peer, prefix] of [
      [f, "甲"],
      [other, "乙"],
    ] as const) {
      const before = Y.encodeStateVector(peer.session.doc);
      peer.session.doc.getText("title").insert(0, prefix);
      peer.store.append(peer.session.info.id, Y.encodeStateAsUpdate(peer.session.doc, before));
    }
    await recoverArchivedCache(f.store, f.queue, f.session, () => undefined);
    await recoverArchivedCache(other.store, other.queue, other.session, () => undefined);
    expect(codeOf(f.session.doc)).toBe("恢复的源码");
    expect(codeOf(doc)).toBe("恢复的源码");
    if (output) {
      await f.store.db.backup(join(output, "left.db"));
      await other.store.db.backup(join(output, "right.db"));
    }
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(f.session.doc));
    Y.applyUpdate(f.session.doc, Y.encodeStateAsUpdate(doc));
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(f.session.doc));
    expect(codeOf(doc)).toBe("恢复的源码");
    expect(codeOf(f.session.doc)).toBe("恢复的源码");
    expect(doc.getText("title").toString()).toContain("甲");
    expect(doc.getText("title").toString()).toContain("乙");
    expect(Y.encodeStateAsUpdate(doc)).toEqual(Y.encodeStateAsUpdate(f.session.doc));
  });

  it("另一端已恢复后又改回原文字时旧副本不再次生成输入", async () => {
    const f = await archivedInputs(),
      other = await forkCache(f);
    await recoverArchivedCache(f.store, f.queue, f.session, () => undefined);
    const tree = new NodeTree(f.session.doc);
    try {
      const text = tree.textField("source", "code");
      text.delete(0, text.length);
      text.insert(0, "原文新增");
    } finally {
      tree.dispose();
    }
    Y.applyUpdate(other.session.doc, Y.encodeStateAsUpdate(f.session.doc));
    await recoverArchivedCache(other.store, other.queue, other.session, () => undefined);
    expect(codeOf(other.session.doc)).toBe("原文新增");
    expect(acknowledgedInputs(other.store)).toEqual([]);
  });

  it("恢复身份与无关编辑碰撞时保留原稿，不换随机身份绕过保护", async () => {
    const f = await archivedInputs(),
      other = await forkCache(f);
    const originalActors = Y.decodeStateVector(Y.encodeStateVector(f.peer.doc));
    await recoverArchivedCache(f.store, f.queue, f.session, () => undefined);
    const actor = [...Y.decodeStateVector(Y.encodeStateVector(f.session.doc)).keys()].find(
      id => !originalActors.has(id)
    );
    if (actor === undefined) throw new Error("恢复夹具缺少可用于碰撞的编辑身份");
    other.session.doc.clientID = actor;
    other.session.doc.getText("title").insert(0, "无关编辑");
    await recoverArchivedCache(other.store, other.queue, other.session, () => undefined);
    expect(codeOf(other.session.doc)).toBe("原文新增");
    expect(other.session.doc.getText("title").toString()).toBe("无关编辑标题");
    expect(acknowledgedInputs(other.store)).toEqual([]);
  });

  it("当前文字虽相同但已换成新的因果结构时保留当前输入与旧稿", async () => {
    const f = await archivedInputs();
    Y.applyUpdate(f.session.doc, Y.encodeStateAsUpdate(f.peer.doc));
    const tree = new NodeTree(f.session.doc);
    try {
      const text = tree.textField("source", "code");
      text.delete(0, text.length);
      text.insert(0, "原文新增");
    } finally {
      tree.dispose();
    }
    await recoverArchivedCache(f.store, f.queue, f.session, () => undefined);
    expect(codeOf(f.session.doc)).toBe("原文新增");
    expect(acknowledgedInputs(f.store)).toEqual([]);
  });

  it("先行事实已保全在另一批次时重试可补齐依赖，不丢弃迟到旧增量", async () => {
    const f = await setup();
    f.session.info.source = {
      databaseName: "a.db",
      contentId: 7,
      contentCreatedAt: 1,
      librarySourceId: "library",
      contentDocumentId: "document",
    };
    f.store.metadata(f.session.info);
    f.store.append(f.session.info.id, f.update());
    f.store.discard(f.session.info.id, "first predecessor");
    f.store.create(f.session.info, f.session.doc);
    f.store.append(f.session.info.id, f.update());
    f.store.discard(f.session.info.id, "late descendant");
    f.store.create(f.session.info, f.session.doc);
    await recoverArchivedCache(f.store, f.queue, f.session, () => undefined);
    expect(codeOf(f.session.doc)).toBe("原文新增新增");
    expect(f.session.doc.store.pendingStructs).toBeNull();
    expect(f.session.doc.store.pendingDs).toBeNull();
  });

  it("旧大编号与重复乱序增量按原始字节重放，未知大列也必须完整验摘要", async () => {
    const f = await setup();
    f.session.info.source = {
      databaseName: "a.db",
      contentId: 7,
      contentCreatedAt: 123,
      librarySourceId: "library",
      contentDocumentId: "global-document",
    };
    f.store.metadata(f.session.info);
    f.store.db.exec("ALTER TABLE sessions ADD COLUMN future BLOB");
    f.store.db.prepare("UPDATE sessions SET future=?").run(Buffer.alloc(1024 * 1024 + 19, 173));
    const first = f.update(),
      second = f.update();
    f.store.db
      .prepare("INSERT INTO updates VALUES(?,?,?,?)")
      .run(
        -9223372036854775808n,
        f.session.info.id,
        Buffer.from(second),
        createHash("sha256").update(second).digest("hex")
      );
    for (const id of [9007199254740993n, 9223372036854775807n])
      f.store.db
        .prepare("INSERT INTO updates VALUES(?,?,?,?)")
        .run(
          id,
          f.session.info.id,
          Buffer.from(first),
          createHash("sha256").update(first).digest("hex")
        );
    f.store.discard(f.session.info.id, "legacy order");
    f.store.create(f.session.info, f.session.doc);
    const packet = f.store.db
      .prepare("SELECT id,part_count FROM recovery_records WHERE table_name='sessions'")
      .get() as { id: string; part_count: number };
    const last = f.store.db
      .prepare("SELECT data FROM recovery_record_parts WHERE record_id=? AND part_index=?")
      .pluck()
      .get(packet.id, packet.part_count - 1) as Buffer;
    const damaged = Buffer.from(last);
    damaged[damaged.length - 1] ^= 1;
    f.store.db
      .prepare("UPDATE recovery_record_parts SET data=? WHERE record_id=? AND part_index=?")
      .run(damaged, packet.id, packet.part_count - 1);
    await recoverArchivedCache(f.store, f.queue, f.session, () => undefined);
    expect(codeOf(f.session.doc)).toBe("原文");
    f.store.db
      .prepare("UPDATE recovery_record_parts SET data=? WHERE record_id=? AND part_index=?")
      .run(last, packet.id, packet.part_count - 1);
    await recoverArchivedCache(f.store, f.queue, f.session, () => undefined);
    expect(codeOf(f.session.doc)).toBe("原文新增新增");
  });

  it("从原件恢复未确认增量与源码，保留原文档、原件和本机凭据", async () => {
    const f = await archivedInputs(),
      original = f.session.doc;
    const packets = f.store.db
      .prepare("SELECT * FROM recovery_record_parts ORDER BY record_id,part_index")
      .all();
    await recoverArchivedCache(f.store, f.queue, f.session, () => undefined);
    expect(f.session.doc).toBe(original);
    expect(codeOf(original)).toBe("恢复的源码");
    const loaded = f.store.load(f.session.info.id);
    try {
      expect(codeOf(loaded.doc)).toBe("恢复的源码");
    } finally {
      loaded.doc.destroy();
    }
    expect(
      f.store.db.prepare("SELECT * FROM recovery_record_parts ORDER BY record_id,part_index").all()
    ).toEqual(packets);
    expect(
      f.store.db
        .prepare("SELECT status FROM cache_recovery_batches WHERE id=?")
        .pluck()
        .get(f.batch)
    ).toBe("pending");
    expect(f.store.get("device-credentials", null)).toEqual({ secret: "fixture-private" });
    const history = f.store.db
      .prepare(
        "SELECT metadata FROM document_history_entries WHERE json_extract(metadata,'$.source')='cache-recovery'"
      )
      .pluck()
      .all() as string[];
    expect(history.map(value => JSON.parse(value).kind)).toEqual(["restore"]);
  });

  it("接纳回执失败时增量与历史一起回滚，当前输入和原始队列不变", async () => {
    const f = await archivedInputs(),
      before = Y.encodeStateAsUpdate(f.session.doc);
    f.store.db.exec(
      `CREATE TEMP TRIGGER fail_adoption BEFORE INSERT ON cache_recovery_adoption_materials BEGIN SELECT RAISE(ABORT,'receipt failed'); END;`
    );
    await expect(
      recoverArchivedCache(f.store, f.queue, f.session, () => undefined)
    ).rejects.toThrow("receipt failed");
    expect(Y.encodeStateAsUpdate(f.session.doc)).toEqual(before);
    expect(f.store.db.prepare("SELECT id FROM cache_recovery_adoptions").all()).toEqual([]);
    expect(f.store.db.prepare("SELECT id FROM updates").all()).toEqual([]);
    expect(f.store.db.prepare("SELECT metadata FROM document_history_entries").all()).toEqual([]);
    expect(f.state.inputDrafts("before").map(row => row.value)).toEqual(["恢复的源码"]);
    f.store.db.exec("DROP TRIGGER fail_adoption");
    await recoverArchivedCache(f.store, f.queue, f.session, () => undefined);
    expect(codeOf(f.session.doc)).toBe("恢复的源码");
  });

  it("落盘后丢确认，重开与更换本机寻址仍复用相同输入身份且只记一次恢复历史", async () => {
    const f = await archivedInputs(),
      before = Y.encodeStateAsUpdate(f.session.doc);
    const journal = new SqliteNodeSessionJournal(f.store),
      commit = journal.commitUpdate.bind(journal);
    vi.spyOn(journal, "commitUpdate").mockImplementationOnce((...args) => {
      commit(...args);
      throw new Error("lost acknowledgement");
    });
    await expect(
      recoverArchivedCache(
        f.store,
        new NodeSessionUpdates(journal, f.state),
        f.session,
        () => undefined
      )
    ).rejects.toThrow("lost acknowledgement");
    expect(Y.encodeStateAsUpdate(f.session.doc)).toEqual(before);
    const durable = f.store.db
      .prepare("SELECT state FROM cache_recovery_adoptions")
      .pluck()
      .get() as Buffer;
    f.store.remove(f.session.info.id, true);
    f.session.info = {
      ...f.session.info,
      id: "new-physical-route",
      source: {
        ...f.session.info.source,
        contentCreatedAt: 123,
        databaseName: "after.db",
        contentId: 999,
        generation: "new-open",
      },
    };
    f.store.create(f.session.info, f.session.doc);
    await recoverArchivedCache(f.store, f.queue, f.session, () => undefined);
    expect(Buffer.from(Y.encodeStateAsUpdate(f.session.doc))).toEqual(durable);
    await recoverArchivedCache(f.store, f.queue, f.session, () => undefined);
    expect(Buffer.from(Y.encodeStateAsUpdate(f.session.doc))).toEqual(durable);
    f.store.db.prepare("UPDATE cache_recovery_adoptions SET paths='damaged'").run();
    await recoverArchivedCache(f.store, f.queue, f.session, () => undefined);
    expect(Buffer.from(Y.encodeStateAsUpdate(f.session.doc))).toEqual(durable);
    expect(
      f.store.db
        .prepare(
          "SELECT metadata FROM document_history_entries WHERE json_extract(metadata,'$.source')='cache-recovery'"
        )
        .all()
    ).toHaveLength(1);
  });

  it("当前源码已变化时保留冲突草稿；回到原基准后可继续接纳而不再发布既有增量", async () => {
    const f = await archivedInputs(),
      tree = new NodeTree(f.session.doc);
    try {
      tree.textField("source", "code").insert(0, "本机正在输入：");
    } finally {
      tree.dispose();
    }
    await recoverArchivedCache(f.store, f.queue, f.session, () => undefined);
    expect(codeOf(f.session.doc)).toBe("本机正在输入：原文新增");
    expect(f.state.inputDrafts("before").map(row => row.value)).toEqual(["恢复的源码"]);
    const editing = new NodeTree(f.session.doc);
    try {
      editing.textField("source", "code").delete(0, "本机正在输入：".length);
    } finally {
      editing.dispose();
    }
    await recoverArchivedCache(f.store, f.queue, f.session, () => undefined);
    expect(codeOf(f.session.doc)).toBe("恢复的源码");
    const states = f.store.db
      .prepare("SELECT state FROM updates ORDER BY id")
      .pluck()
      .all() as Buffer[];
    const packets = states.map(bytes => Buffer.from(bytes));
    await recoverArchivedCache(f.store, f.queue, f.session, () => undefined);
    expect(f.store.db.prepare("SELECT state FROM updates ORDER BY id").pluck().all()).toEqual(
      packets
    );
  });

  it("损坏快照只可由逐字节相同的主库依据确认，其他来源不因本机编号相同被接纳", async () => {
    const f = await setup();
    f.session.info.source = {
      databaseName: "a.db",
      contentId: 7,
      contentCreatedAt: 123,
      librarySourceId: "source-library",
      contentDocumentId: "global-document",
    };
    f.store.metadata(f.session.info);
    const trusted = Y.encodeStateAsUpdate(f.session.doc);
    f.store.db.prepare("UPDATE sessions SET state_hash='damaged'").run();
    f.store.append(f.session.info.id, f.update());
    f.store.discard(f.session.info.id, "bad original digest");
    f.store.create(f.session.info, f.session.doc);
    await recoverArchivedCache(f.store, f.queue, f.session, () => undefined);
    expect(codeOf(f.session.doc)).toBe("原文");
    f.session.info.source.librarySourceId = "different-library";
    f.store.metadata(f.session.info);
    await recoverArchivedCache(f.store, f.queue, f.session, () => undefined, trusted);
    expect(codeOf(f.session.doc)).toBe("原文");
    f.session.info.source.librarySourceId = "source-library";
    f.store.metadata(f.session.info);
    await recoverArchivedCache(f.store, f.queue, f.session, () => undefined, trusted);
    expect(codeOf(f.session.doc)).toBe("原文新增");
  });

  it("坏批次隔离后继续接纳健康原件，缺片与读取故障不被当作恢复成功", async () => {
    const f = await archivedInputs();
    const old = f.store.db
      .prepare(
        "SELECT record_id FROM cache_recovery_members WHERE batch_id=? AND record_id IN (SELECT id FROM recovery_records WHERE table_name='sessions')"
      )
      .pluck()
      .get(f.batch) as string;
    f.store.db
      .prepare("DELETE FROM recovery_record_parts WHERE record_id=? AND part_index=0")
      .run(old);
    await recoverArchivedCache(f.store, f.queue, f.session, () => undefined);
    expect(codeOf(f.session.doc)).toBe("原文");
    f.update();
    f.store.compact(f.session.info.id, f.peer.doc);
    f.store.discard(f.session.info.id, "healthy batch");
    f.store.create(f.session.info, f.session.doc);
    await recoverArchivedCache(f.store, f.queue, f.session, () => undefined);
    expect(codeOf(f.session.doc)).toBe("原文新增新增");
    const port = new SqliteCacheRecovery(f.store.db);
    const failure = vi
      .spyOn(SqliteCacheRecovery.prototype, "parts")
      .mockRejectedValueOnce(new Error("disk unavailable"));
    await expect(
      recoverArchivedCache(f.store, f.queue, f.session, () => undefined)
    ).rejects.toThrow("disk unavailable");
    failure.mockRestore();
    expect((await port.batches("", "", "")).entries.map(row => row.id)).toContain(f.batch);
  });
});

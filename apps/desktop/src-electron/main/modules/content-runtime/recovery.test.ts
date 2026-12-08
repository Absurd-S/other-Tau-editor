// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as Y from "yjs";
import {
  createNodeDocument,
  NodeTree,
  readNodeDocument,
  type CollaborationSession,
} from "@tau/collaboration";
import { prepareContentContract } from "@tau/db-schema/content-contracts";
import { CollaborationLocalStore } from "../collaboration/local-store";
import { ContentLocalState } from "../collaboration/content-local-state";
import { recoverContentDrafts } from "./recovery";
import { NodeSessionUpdates } from "../collaboration/node-session-updates";
import { SqliteNodeSessionJournal } from "./sqlite-node-session-journal";
import type { RuntimeSession } from "../collaboration/types";
import { setupNodeUpdates } from "../collaboration/__tests__/node-session-updates.helpers";
import { readContentCacheRoots } from "./retention-roots";
import { createHash, randomUUID } from "node:crypto";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});
function directory() {
  const root = mkdtempSync(join(tmpdir(), "tau-content-recovery-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
function store(path: string, filename?: string) {
  const value = new CollaborationLocalStore(path, filename);
  cleanups.push(() => {
    if (value.db.open) value.db.close();
  });
  return value;
}
function recover(
  local: CollaborationLocalStore,
  state: ContentLocalState,
  info: CollaborationSession,
  doc: Y.Doc,
  current: () => boolean
) {
  return recoverContentDrafts(
    local,
    { info, doc } as RuntimeSession,
    new NodeSessionUpdates(new SqliteNodeSessionJournal(local), state),
    current
  );
}
async function fixture() {
  const identity = { documentId: "local:fixture", baselineId: "baseline", epoch: 0 };
  const { id, contract } = await prepareContentContract("tau.paragraph", {
    type: "paragraph",
    dataVersion: 1,
    kind: "block",
  });
  const doc = await createNodeDocument(
    identity,
    {
      title: "",
      bannerBg: "",
      bannerPosition: "center",
      content: [
        { type: "paragraph", collabId: "p", tauContract: id, children: [{ text: "原文" }] },
      ],
    },
    { [id]: contract }
  );
  cleanups.push(() => doc.destroy());
  const info: CollaborationSession = {
    id: identity.documentId,
    mode: "local",
    status: "active",
    role: "owner",
    title: "",
    ownerId: "local",
    members: [],
    updatedAt: 1,
    serverUrl: "",
    connection: "connected",
    pending: false,
    leaving: false,
    source: {
      databaseName: "library",
      contentId: 1,
      contentCreatedAt: 1,
      contentDocumentId: "stable",
      librarySourceId: "library-source",
    },
  };
  return { identity, doc, info, contract: id };
}
function change(doc: Y.Doc, text: string) {
  const tree = new NodeTree(doc);
  try {
    tree.insertText("p", 0, text, "test");
  } finally {
    tree.dispose();
  }
}

it("资源根同时保留冷缓存、未落盘正文与历史旧封面，损坏或未确认草稿不触发恢复写入", async () => {
  const local = store(directory(), "content.db"),
    { doc, info, identity } = await fixture();
  const refs = [1, 2, 3, 4].map(n => `tau-resource:${String(n).repeat(64)}`);
  const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
  doc.getMap("meta").set("bannerBg", refs[0]);
  const before = Y.encodeStateAsUpdate(doc),
    vector = Y.encodeStateVector(doc);
  doc.getMap("meta").set("bannerBg", refs[1]);
  const after = Y.encodeStateAsUpdate(doc);
  local.history.append(info.id, {
    operationId: "cover",
    actor: { actorId: "local", actorName: "local" },
    previousRevision: digest(before),
    revision: digest(after),
    before: () => before,
    after: () => after,
    update: Y.encodeStateAsUpdate(doc, vector),
  });
  doc.getMap("meta").set("bannerBg", refs[2]);
  local.create(info, doc);
  doc.getMap("meta").set("bannerBg", refs[3]);
  const active = [{ doc, info } as RuntimeSession],
    saved = local.db.serialize();
  const result = readContentCacheRoots(local, active);
  expect(result.complete).toBe(true);
  expect(result.roots.map(ref => JSON.parse(ref.key)[0][1].values[0].value).sort()).toEqual(
    refs.map(ref => ref.slice(13)).sort()
  );
  expect(local.db.serialize()).toEqual(saved);
  const output = resolve("../../output/replica-business/hot-retention-roots", randomUUID());
  mkdirSync(output, { recursive: true });
  writeFileSync(join(output, "cache.sqlite"), saved);
  writeFileSync(join(output, "active.yjs"), Y.encodeStateAsUpdate(doc));
  writeFileSync(join(output, "roots.json"), JSON.stringify(result));
  console.info("[hot-retention-roots]", output);
  new ContentLocalState(local.db).saveDocumentDraft(
    { workspaceId: "library", ...identity },
    "view",
    { state: Y.encodeStateAsUpdate(doc), sequence: 1 }
  );
  const draft = local.db.serialize();
  expect(readContentCacheRoots(local, active).complete).toBe(false);
  expect(local.db.serialize()).toEqual(draft);
  local.db.exec("UPDATE sessions SET state_hash='damaged'");
  const damaged = local.db.serialize();
  expect(() => readContentCacheRoots(local, active)).toThrow("摘要");
  expect(local.db.serialize()).toEqual(damaged);
  expect(local.db.prepare("SELECT 1 FROM cache_recovery_batches LIMIT 1").get()).toBeUndefined();
});

it("重开本机正文后恢复未投影增量与待确认草稿，重复恢复不重复输入", async () => {
  const local = store(directory(), "content.db");
  const { identity, doc, info, contract } = await fixture();
  local.create(info, doc);
  const vector = Y.encodeStateVector(doc);
  change(doc, "耐久");
  local.append(info.id, Y.encodeStateAsUpdate(doc, vector));
  change(doc, "待确认");
  new ContentLocalState(local.db).saveDocumentDraft(
    { workspaceId: "library", ...identity },
    "view",
    {
      state: Y.encodeStateAsUpdate(doc),
      sequence: 1,
    }
  );
  const state = new ContentLocalState(local.db);
  const restored = local.load(info.id).doc;
  cleanups.push(() => restored.destroy());
  await recover(local, state, info, restored, () => false);
  expect(local.db.prepare("SELECT id FROM cache_recovery_batches").all()).toEqual([]);
  expect(state.hasPendingDrafts(info.id)).toBe(true);
  await recover(local, state, info, restored, () => true);
  await recover(local, state, info, restored, () => true);
  expect(readNodeDocument(restored).content[0]).toMatchObject({
    collabId: "p",
    tauContract: contract,
    children: [{ text: "待确认耐久原文" }],
  });
  expect(state.hasPendingDrafts(info.id)).toBe(false);
  const reopened = local.load(info.id).doc;
  cleanups.push(() => reopened.destroy());
  expect(readNodeDocument(reopened)).toEqual(readNodeDocument(restored));
});

it("恢复写盘失败、换库和失效基线均保留草稿，不覆盖当前正文", async () => {
  const local = store(directory(), "content.db");
  const { identity, doc, info } = await fixture();
  local.create(info, doc);
  const state = new ContentLocalState(local.db);
  change(doc, "未确认");
  state.saveDocumentDraft({ workspaceId: "library", ...identity }, "view", {
    state: Y.encodeStateAsUpdate(doc),
    sequence: 1,
  });
  state.saveDocumentDraft({ workspaceId: "library", ...identity, epoch: 1 }, "other-view", {
    state: Y.encodeStateAsUpdate(doc),
    sequence: 1,
  });
  const reopened = local.load(info.id).doc;
  cleanups.push(() => reopened.destroy());
  const failure = vi.spyOn(local, "append").mockImplementationOnce(() => {
    throw Object.assign(new Error("磁盘写入失败"), { code: "SQLITE_FULL" });
  });
  await expect(recover(local, state, info, reopened, () => true)).rejects.toThrow("磁盘写入失败");
  expect(state.documentDrafts("library")).toHaveLength(2);
  await recover(local, state, info, reopened, () => false);
  expect(readNodeDocument(reopened).content[0].children?.[0].text).toBe("原文");
  await recover(local, state, info, reopened, () => true);
  expect(failure).toHaveBeenCalledTimes(2);
  expect(readNodeDocument(reopened).content[0].children?.[0].text).toBe("未确认原文");
  expect(state.documentDrafts("library").map(draft => draft.viewId)).toEqual(["other-view"]);
});

it("源码草稿只在原字段内容一致时恢复，并保留冲突输入", async () => {
  const local = store(directory(), "content.db");
  const identity = { documentId: "local:source", baselineId: "source", epoch: 0 };
  const { id, contract } = await prepareContentContract("example", {
    type: "example.source",
    dataVersion: 1,
    kind: "block",
    isVoid: true,
    collaboration: { textFields: ["code"] },
  });
  const doc = await createNodeDocument(
    identity,
    {
      title: "",
      bannerBg: "",
      bannerPosition: "center",
      content: [
        {
          type: "example.source",
          collabId: "p",
          tauContract: id,
          code: "原始源码",
          children: [{ text: "" }],
        },
      ],
    },
    { [id]: contract }
  );
  cleanups.push(() => doc.destroy());
  const info: CollaborationSession = {
    id: identity.documentId,
    mode: "local",
    status: "active",
    role: "owner",
    title: "",
    ownerId: "local",
    members: [],
    updatedAt: 1,
    serverUrl: "",
    connection: "connected",
    pending: false,
    leaving: false,
    source: {
      databaseName: "library",
      contentId: 1,
      contentCreatedAt: 1,
      librarySourceId: "library-source",
      contentDocumentId: identity.documentId,
    },
  };
  local.create(info, doc);
  const state = new ContentLocalState(local.db);
  const { saveSourceInput } = await import("./recovery");
  const scope = { workspaceId: "library", ...identity };
  saveSourceInput(local, state, scope, "a", {
    nodeId: "p",
    field: "code",
    value: "完成的输入",
    baseValue: "原始源码",
    revision: "r1",
    sequence: 1,
  });
  saveSourceInput(local, state, scope, "b", {
    nodeId: "p",
    field: "code",
    value: "另一个旧草稿",
    baseValue: "更早版本",
    revision: "r0",
    sequence: 1,
  });
  await recover(local, state, info, doc, () => true);
  const reopened = local.load(info.id).doc;
  cleanups.push(() => reopened.destroy());
  expect(readNodeDocument(reopened).content[0]).toMatchObject({
    code: "完成的输入",
    tauContract: id,
  });
  expect(state.inputDrafts("library").map(draft => draft.value)).toEqual(["另一个旧草稿"]);
  const packets = local.db
    .prepare(
      "SELECT record_id,part_index,data FROM recovery_record_parts ORDER BY record_id,part_index"
    )
    .all();
  await recover(local, state, info, doc, () => true);
  expect(
    local.db
      .prepare(
        "SELECT record_id,part_index,data FROM recovery_record_parts ORDER BY record_id,part_index"
      )
      .all()
  ).toEqual(packets);
});

it("未归档原稿在两个独立缓存自动交接后合并不重复输入", async () => {
  const f = await setupNodeUpdates(cleanups);
  f.session.info.source = {
    databaseName: "library",
    contentId: 7,
    contentCreatedAt: 1,
    librarySourceId: "source",
    contentDocumentId: "document",
  };
  f.store.metadata(f.session.info);
  const { saveSourceInput } = await import("./recovery");
  saveSourceInput(
    f.store,
    f.state,
    { workspaceId: "library", documentId: f.session.info.id, baselineId: "baseline", epoch: 0 },
    "old-view",
    {
      nodeId: "source",
      field: "code",
      baseValue: "原文",
      value: "恢复的原稿",
      revision: "r",
      sequence: 1,
    }
  );
  const root = directory();
  await f.store.db.backup(join(root, "collaboration.db"));
  const other = store(root),
    restored = other.load(f.session.info.id);
  cleanups.push(() => restored.doc.destroy());
  await recoverContentDrafts(f.store, f.session, f.queue, () => true);
  await recover(other, new ContentLocalState(other.db), restored.info, restored.doc, () => true);
  Y.applyUpdate(restored.doc, Y.encodeStateAsUpdate(f.session.doc));
  Y.applyUpdate(f.session.doc, Y.encodeStateAsUpdate(restored.doc));
  expect(readNodeDocument(restored.doc).content[0].code).toBe("恢复的原稿");
  expect(readNodeDocument(f.session.doc).content[0].code).toBe("恢复的原稿");
  expect(Y.encodeStateAsUpdate(restored.doc)).toEqual(Y.encodeStateAsUpdate(f.session.doc));
  expect(f.state.hasPendingDrafts(f.session.info.id)).toBe(false);
  expect(new ContentLocalState(other.db).hasPendingDrafts(f.session.info.id)).toBe(false);
});

it("原稿交接COMMIT失败时原件持有和交接标记一起回滚，重试保留原会话", async () => {
  const local = store(directory()),
    { doc, info, identity } = await fixture();
  local.create(info, doc);
  const state = new ContentLocalState(local.db),
    reopened = local.load(info.id).doc;
  cleanups.push(() => reopened.destroy());
  change(doc, "待确认");
  state.saveDocumentDraft({ workspaceId: "library", ...identity }, "old-view", {
    state: Y.encodeStateAsUpdate(doc),
    sequence: 1,
  });
  local.db.pragma("foreign_keys=ON");
  local.db.exec(
    "CREATE TABLE cache_recovery_fault_parent(id TEXT PRIMARY KEY); CREATE TABLE cache_recovery_fault_child(id TEXT REFERENCES cache_recovery_fault_parent(id) DEFERRABLE INITIALLY DEFERRED);CREATE TEMP TRIGGER fail_handoff AFTER INSERT ON cache_recovery_drafts BEGIN INSERT INTO cache_recovery_fault_child VALUES('missing');END;"
  );
  const before = Y.encodeStateAsUpdate(reopened);
  await expect(recover(local, state, info, reopened, () => true)).rejects.toThrow("FOREIGN KEY");
  expect(Y.encodeStateAsUpdate(reopened)).toEqual(before);
  for (const table of ["cache_recovery_batches", "cache_recovery_drafts"])
    expect(local.db.prepare(`SELECT * FROM ${table}`).all()).toEqual([]);
  expect(
    local.db
      .prepare(
        "SELECT name FROM sqlite_schema WHERE name IN ('recovery_records','recovery_record_parts')"
      )
      .all()
  ).toEqual([]);
  expect(state.hasPendingDrafts(info.id)).toBe(true);
  local.db.exec("DROP TRIGGER fail_handoff");
  await recover(local, state, info, reopened, () => true);
  expect(readNodeDocument(reopened).content[0].children?.[0].text).toBe("待确认原文");
  expect(state.hasPendingDrafts(info.id)).toBe(false);
});

// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
vi.mock("electron");
vi.mock("../../main/modules/video-note-index-queue");
import { canonicalJson } from "@tau/db-schema/replication";
import {
  pluginCreateInputStorage,
  readPluginStorageDeclaration,
} from "@tau/db-schema/plugin-storage";
import { prepareContentContract } from "@tau/db-schema/content-contracts";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { CollaborationLocalStore } from "../../main/modules/collaboration/local-store";
import { captureLibraryHistory } from "../../main/modules/content-runtime/library-history";
import { HistoryResourceSets } from "../../main/modules/content-runtime/history-resources";
import type { PluginStorageDefinition } from "@tau/plugins";
import {
  pluginEntityReplicationPolicy,
  pluginRecordReplicationPolicy,
  pluginLinkReplicationPolicy,
} from "@tau/db-schema/schema/main/60_plugin.replication";
import { managedReplicaDatabase } from "../../main/modules/database-replication/managed";
import PluginEntityTable from "../../main/modules/tables/plugin-entity";
import PluginRecordTable from "../../main/modules/tables/plugin-records";
import PluginLinkTable from "../../main/modules/tables/plugin-links";
import PluginRefsTable from "../../main/modules/tables/plugin-refs";
import CardTable from "../../main/modules/tables/card";
import CalendarTable from "../../main/modules/tables/calendar";
import CalendarEventTable from "../../main/modules/tables/calendar-event";
import PluginCreateReceiptTable from "../../main/modules/tables/plugin-create-receipts";
import { writePluginDirectory } from "../../main/modules/plugin-directories";
import { replayPluginCreate } from "../../main/modules/task-assistant/create-receipts";
import { exchange } from "./fixture";
import {
  peer,
  ordinary,
  createBody,
  establishCreatedBody,
  closeTableReferencePeers,
  assertHealthy,
} from "./table-reference-fixture";

const caches: CollaborationLocalStore[] = [];
afterEach(async () => {
  for (const cache of caches.splice(0)) cache.db.close();
  await closeTableReferencePeers();
});

it("跨端创建回执沿目标出生映射，日程投影刷新不退役，真正删除后重试不会重建", async () => {
  const extra = {
    plugin_entities: pluginEntityReplicationPolicy,
    plugin_records: pluginRecordReplicationPolicy,
    plugin_links: pluginLinkReplicationPolicy,
  };
  const left = await peer("receipt-left", undefined, ":memory:", { fail: false }, false, extra);
  const right = await peer(
    "receipt-right",
    left.checkpoint(),
    ":memory:",
    { fail: false },
    false,
    extra
  );
  const a = ordinary(managedReplicaDatabase(left)),
    b = ordinary(managedReplicaDatabase(right));
  const plugin = "declared-values",
    request = {
      entity: "calendar",
      action: "create",
      requestId: "one-calendar",
      input: { title: "同一个日历", color: "blue" },
    } as const;
  writePluginDirectory(b, plugin, {
    ...request,
    requestId: "another-calendar",
    input: { title: "本机已有日历", color: "blue" },
  });
  const created = writePluginDirectory(a, plugin, request);
  const event = CalendarEventTable.createEvent(a, {
    calendarId: Number(created.id),
    title: "原日程",
    detailContentId: 0,
    startDate: Date.UTC(2026, 11, 4),
    endDate: Date.UTC(2026, 11, 5),
    startTime: null,
    endTime: null,
    color: null,
    allDay: true,
  });
  CardTable.buildCardFromContent(b, await createBody(right, "接收端既有正文"));
  const copied = await createBody(left, "复制正文的请求来源");
  CardTable.buildCardFromContent(a, copied);
  const cache = new CollaborationLocalStore(
    resolve("../../output/replica-business/plugin-storage-contract", randomUUID())
  );
  caches.push(cache);
  for (const db of [a, b])
    for (const row of db
      .prepare(
        "SELECT content_id,document_id,state_hash FROM content_documents JOIN content_document_states USING(content_id)"
      )
      .all() as { content_id: number; document_id: string; state_hash: string }[]) {
      captureLibraryHistory(db, cache, row.document_id, false, undefined, {
        contentId: row.content_id,
        stateHash: row.state_hash,
      });
      expect(new HistoryResourceSets(db).prepare(row.document_id)).toBe(true);
    }
  const copiedBorn = (
    a.prepare("SELECT create_time FROM contents WHERE id=?").get(copied) as { create_time: number }
  ).create_time;
  const requestValue = {
    calendarId: created.id,
    title: "原日程",
    start: "2026-12-04",
    end: "2026-12-05",
    notes: { copyOf: `${copied}:${copiedBorn}` },
  };
  PluginCreateReceiptTable.save(a, plugin, "one-event", {
    input_hash: "original-input",
    entity: "event",
    entity_id: event.id,
    created_at: event.createTime,
    operation_id: "source-operation",
    ...pluginCreateInputStorage("event", requestValue),
  });
  left.reconcile();
  right.reconcile();
  await exchange(left, right, true);
  await exchange(right, left, true);
  expect(right.outcomes().filter(outcome => outcome.status !== "applied")).toEqual([]);
  const replay = writePluginDirectory(b, plugin, request);
  expect(replay.id).not.toBe(created.id);
  expect(replay.title).toBe(created.title);
  expect(() =>
    writePluginDirectory(b, plugin, {
      ...request,
      input: { ...request.input, title: "另一组参数" },
    })
  ).toThrow("不能更换参数");
  const receipt = PluginCreateReceiptTable.read(b, plugin, "one-event")!;
  const receiverBody = (
    b.prepare("SELECT id FROM contents WHERE create_time=?").all(copiedBorn) as { id: number }[]
  ).find(row => row.id !== copied)?.id;
  expect(receiverBody).toBeGreaterThan(0);
  const receiverInput = {
    ...requestValue,
    calendarId: replay.id,
    notes: { copyOf: `${receiverBody}:${copiedBorn}` },
  };
  expect(JSON.parse(receipt.input_value!).input).toEqual(receiverInput);
  expect(
    replayPluginCreate(b, plugin, "one-event", "different-local-id-hash", receiverInput)?.status
  ).toBe("succeeded");
  expect(() =>
    replayPluginCreate(b, plugin, "one-event", "different-local-id-hash", {
      ...receiverInput,
      title: "真的修改参数",
    })
  ).toThrow("不能更换参数");
  expect(PluginCreateReceiptTable.exists(b, receipt)).toBe(true);
  const frames = right.frames().length;
  writePluginDirectory(b, plugin, request);
  right.reconcile();
  expect(right.frames()).toHaveLength(frames);
  CalendarEventTable.updateEvent(a, { ...event, title: "修改日程" });
  left.reconcile();
  await exchange(left, right, true);
  const updated = PluginCreateReceiptTable.read(b, plugin, "one-event")!;
  expect(updated.retired).toBe(0);
  expect(PluginCreateReceiptTable.exists(b, updated)).toBe(true);
  expect(CalendarEventTable.getEventById(b, updated.entity_id).title).toBe("修改日程");
  CalendarEventTable.deleteEvent(a, event.id);
  left.reconcile();
  await exchange(left, right, true);
  expect(PluginCreateReceiptTable.read(b, plugin, "one-event")?.retired).toBe(1);
  expect(
    PluginCreateReceiptTable.exists(b, PluginCreateReceiptTable.read(b, plugin, "one-event")!)
  ).toBe(false);
  CalendarTable.deleteCalendar(a, Number(created.id));
  left.reconcile();
  await exchange(left, right, true);
  expect(() => writePluginDirectory(b, plugin, request)).toThrow("原创建结果已删除");
  for (const store of [left, right]) assertHealthy(store);
});

it("声明资料在同号碰撞、离线整值竞争和重复投递后保留正文、类型化关系与未变事实", async () => {
  const kinds = new Map<string, PluginStorageDefinition>([
    ["note", { references: [{ path: ["category"], kind: "record" }] }],
    [
      "reply",
      {
        references: [
          { path: ["parent"], kind: "plugin-entity" },
          { path: ["targets", "*"], kind: "entity" },
        ],
      },
    ],
  ]);
  const collections = new Map<string, PluginStorageDefinition>([
    ["categories", {}],
    [
      "trail",
      {
        references: [
          { path: ["parent"], kind: "plugin-entity" },
          { path: ["object"], kind: "entity" },
        ],
      },
    ],
  ]);
  const extra = {
    plugin_entities: pluginEntityReplicationPolicy,
    plugin_records: pluginRecordReplicationPolicy,
    plugin_links: pluginLinkReplicationPolicy,
  };
  const left = await peer("plugin-left", undefined, ":memory:", { fail: false }, false, extra);
  const right = await peer(
    "plugin-right",
    left.checkpoint(),
    ":memory:",
    { fail: false },
    false,
    extra
  );
  const leftDb = ordinary(managedReplicaDatabase(left)),
    rightDb = ordinary(managedReplicaDatabase(right));
  const scope = { databaseName: ":memory:", pluginId: "declared-values" };
  const cache = new CollaborationLocalStore(
    resolve("../../output/replica-business/plugin-storage-contract", randomUUID())
  );
  caches.push(cache);
  const paragraph = await prepareContentContract("host.paragraph", {
    type: "paragraph",
    dataVersion: 1,
    kind: "block",
    isVoid: false,
  });
  const body = {
    content: [
      {
        type: "paragraph" as const,
        tauContract: paragraph.id,
        children: [{ type: "formatted" as const, text: "保留的插件正文" }],
      },
    ],
    contracts: { [paragraph.id]: paragraph.contract },
  };
  const create = async (
    store: typeof left,
    db: typeof leftDb,
    kind: string,
    key: string,
    meta: Record<string, unknown>
  ) => {
    const id = PluginEntityTable.reserveId(db, scope);
    const entity = db.transaction(() => {
      PluginEntityTable.consumeReservation(db, scope.pluginId, id);
      return PluginEntityTable.insertResolved(
        db,
        scope.pluginId,
        { kind, key, title: key, meta, storage: readPluginStorageDeclaration(kinds.get(kind)) },
        body,
        id
      );
    })();
    await establishCreatedBody(store, entity.contentId);
    const state = db
      .prepare(
        "SELECT document_id,state_hash FROM content_documents JOIN content_document_states USING(content_id) WHERE content_id=?"
      )
      .get(entity.contentId) as { document_id: string; state_hash: string };
    captureLibraryHistory(db, cache, state.document_id, false, undefined, {
      contentId: entity.contentId,
      stateHash: state.state_hash,
    });
    expect(new HistoryResourceSets(db).prepare(state.document_id)).toBe(true);
    store.reconcile();
    return entity;
  };
  const foreign = await create(right, rightDb, "note", "right-own", {});
  const question = await create(left, leftDb, "note", "left-own", {
    category: "group-a",
    plainNumber: 17,
  });
  expect(question.id).toBe(foreign.id);
  const card = CardTable.buildCardFromContent(leftDb, question.contentId);
  CardTable.buildCardFromContent(rightDb, foreign.contentId);
  const originalDescription = PluginRefsTable.describe(leftDb, {
    ...scope,
    refs: [{ kind: "card", id: String(card.id) }],
    readable: ["card"],
  })[0];
  expect(originalDescription).toMatchObject({
    status: "ok",
    identity: expect.stringMatching(/^tau-object:/),
  });
  const answer = await create(left, leftDb, "reply", "left-answer", {
    parent: String(question.id),
    targets: [{ kind: "plugin-entity", id: String(question.id) }],
  });
  PluginRecordTable.insert(leftDb, {
    ...scope,
    collection: "categories",
    id: "group-a",
    data: { title: "研究" },
    storage: readPluginStorageDeclaration(collections.get("categories")),
  });
  PluginRecordTable.insert(leftDb, {
    ...scope,
    collection: "trail",
    id: "event-a",
    data: {
      parent: String(question.id),
      object: { kind: "plugin-entity", id: String(answer.id) },
      ordinary: { id: question.id },
    },
    storage: readPluginStorageDeclaration(collections.get("trail")),
  });
  PluginLinkTable.add(leftDb, {
    ...scope,
    id: "link-a",
    from: question.id,
    to: { kind: "plugin-entity", id: String(answer.id) },
    role: "reply",
    data: { uninterpreted: question.id },
    readable: false,
  });
  left.reconcile();
  right.reconcile();
  await exchange(left, right, true);
  await exchange(right, left, true);
  const localQuestion = PluginEntityTable.find(rightDb, {
    ...scope,
    kind: "note",
    key: "left-own",
  })!;
  const localAnswer = PluginEntityTable.find(rightDb, {
    ...scope,
    kind: "reply",
    key: "left-answer",
  })!;
  expect(localQuestion.id).not.toBe(question.id);
  const mappedCard = rightDb
    .prepare("SELECT id FROM cards WHERE content_id=?")
    .pluck()
    .get(localQuestion.contentId);
  expect(String(mappedCard)).not.toBe(String(card.id));
  const mappedDescription = PluginRefsTable.describe(rightDb, {
    ...scope,
    refs: [{ kind: "card", id: String(mappedCard) }],
    readable: ["card"],
  })[0];
  expect(mappedDescription).toEqual(originalDescription);
  expect(localAnswer.meta).toEqual({
    parent: String(localQuestion.id),
    targets: [{ kind: "plugin-entity", id: String(localQuestion.id) }],
  });
  expect(
    PluginRecordTable.get(rightDb, { ...scope, collection: "trail", id: "event-a" })?.data
  ).toEqual({
    parent: String(localQuestion.id),
    object: { kind: "plugin-entity", id: String(localAnswer.id) },
    ordinary: { id: question.id },
  });
  expect(PluginLinkTable.list(rightDb, { ...scope, from: localQuestion.id })).toEqual([
    expect.objectContaining({
      from: String(localQuestion.id),
      to: { kind: "plugin-entity", id: String(localAnswer.id) },
      data: { uninterpreted: question.id },
    }),
  ]);
  const clock = vi
    .spyOn(Date, "now")
    .mockReturnValue(Math.max(answer.updatedAt, localAnswer.updatedAt) + 1);
  const ownUpdate = PluginEntityTable.update(leftDb, {
    ...scope,
    id: answer.id,
    patch: { title: "左端改标题" },
    expectedRevision: answer.revision,
    storage: { reply: readPluginStorageDeclaration(kinds.get("reply")) },
  });
  PluginEntityTable.update(rightDb, {
    ...scope,
    id: localAnswer.id,
    patch: { meta: { ...localAnswer.meta, annotation: "右端改元数据" } },
    expectedRevision: localAnswer.revision,
    storage: { reply: readPluginStorageDeclaration(kinds.get("reply")) },
  });
  clock.mockRestore();
  left.reconcile();
  right.reconcile();
  await exchange(left, right, true);
  await exchange(right, left, true);
  expect(() =>
    PluginEntityTable.update(leftDb, {
      ...scope,
      id: answer.id,
      patch: { meta: {} },
      expectedRevision: ownUpdate.revision,
      storage: { reply: readPluginStorageDeclaration(kinds.get("reply")) },
    })
  ).toThrow("PLUGIN_CONFLICT:");
  expect(() =>
    PluginEntityTable.remove(leftDb, {
      ...scope,
      id: answer.id,
      expectedRevision: ownUpdate.revision,
    })
  ).toThrow("PLUGIN_CONFLICT:");
  for (const db of [leftDb, rightDb]) {
    const current = PluginEntityTable.find(db, { ...scope, kind: "reply", key: "left-answer" })!;
    expect(current.title).toBe("左端改标题");
    expect(current.meta.annotation).toBe("右端改元数据");
    const content = current.contentId;
    expect(
      db.prepare("SELECT ref_count FROM content_snapshots WHERE id=?").pluck().get(content)
    ).toBeGreaterThan(0);
  }
  const frames = left.frames().length;
  expect(
    PluginRefsTable.describe(leftDb, {
      ...scope,
      refs: [{ kind: "card", id: String(card.id) }],
      readable: ["card"],
    })[0]
  ).toEqual(originalDescription);
  left.reconcile();
  await exchange(right, left, true);
  left.reconcile();
  expect(left.frames()).toHaveLength(frames);
  // 两处事实独立查询；不能仅以双方共享的 codec 投影相同作为成功。
  expect(canonicalJson(left.logicalRows())).toBe(canonicalJson(right.logicalRows()));
  for (const store of [left, right]) assertHealthy(store);
});

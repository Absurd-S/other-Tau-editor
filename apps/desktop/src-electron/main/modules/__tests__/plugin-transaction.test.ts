import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../services/content-execution", () => ({
  contentExecutor: {
    execute: async (
      request: import("../../../../shared/content-execution").ContentExecutionRequest
    ) => {
      await import("@/app/plugins/content-runtime");
      return (
        globalThis as unknown as { tauContentExecute(input: unknown): Promise<unknown> }
      ).tauContentExecute({ hash: "unit-fixtures", artifacts: [], request });
    },
  },
}));

vi.mock("electron");
vi.mock("../video-note-index-queue");

import MAIN_SCHEMA_SQL from "../../../../../../packages/db-schema/schema/main.sql?raw";
import PluginEntityTable from "../tables/plugin-entity";
import PluginLinkTable from "../tables/plugin-links";
import PluginRecordTable from "../tables/plugin-records";
import PluginTransactionTable from "../tables/plugin-transaction";

const scope = { databaseName: ":memory:", pluginId: "tau.questions" };
const input = (key: string) => ({ kind: "question", key, title: key, meta: {} });
const count = (db: Database.Database, table: string) =>
  (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

describe("PluginTransactionTable", () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(":memory:");
    db.exec(MAIN_SCHEMA_SQL);
  });
  afterEach(() => db.close());

  it("启用同步后无声明的删除与关联不能绕过事务边界，合法声明仍可写入", async () => {
    const declaration = { version: 1 } as const;
    const storage = { question: declaration };
    const first = await PluginEntityTable.create(db, {
      ...scope,
      input: { ...input("first"), storage: declaration },
    });
    const target = await PluginEntityTable.create(db, {
      ...scope,
      input: { ...input("target"), storage: declaration },
    });
    PluginLinkTable.add(db, {
      ...scope,
      id: "retained",
      from: first.id,
      to: { kind: "plugin-entity", id: String(target.id) },
      role: "source",
      data: {},
      readable: false,
    });
    db.exec(
      "INSERT INTO replica_state VALUES('main','source','epoch','profile','actor',0,0,0,x'00',x'00')"
    );
    const before = db.prepare("SELECT * FROM plugin_links").all();
    const rejected = [
      { op: "entity.update", id: first.id, patch: { title: "blocked" }, indexes: {} },
      { op: "entity.delete", id: first.id },
      { op: "link.remove", id: "retained" },
      { op: "link.reorder", from: first.id, ids: ["retained"] },
      {
        op: "link.add",
        id: "new-link",
        from: first.id,
        to: { kind: "plugin-entity", id: String(target.id) },
        role: "another",
        data: {},
        readable: false,
      },
    ] satisfies import("@/types/plugin-transaction").PluginTransactionCommitOp[];
    // 防止旧运行时用删除／关联入口绕过声明校验；同事务中先写的声明资料也必须回滚。
    for (const op of rejected) {
      await expect(
        PluginTransactionTable.commit(db, {
          ...scope,
          ops: [
            {
              op: "record.insert",
              id: "rolled-back",
              collection: "events",
              data: {},
              storage: declaration,
              indexes: {},
            },
            op,
          ],
        })
      ).rejects.toThrow("PLUGIN_STORAGE_DECLARATION_REQUIRED");
      expect(
        PluginRecordTable.get(db, { ...scope, collection: "events", id: "rolled-back" })
      ).toBeNull();
      expect(db.prepare("SELECT * FROM plugin_links").all()).toEqual(before);
      expect(PluginEntityTable.get(db, { ...scope, id: first.id })?.title).toBe("first");
    }
    const contentCount = count(db, "contents");
    await expect(
      PluginEntityTable.create(db, { ...scope, input: input("blocked") })
    ).rejects.toThrow("PLUGIN_STORAGE_DECLARATION_REQUIRED");
    expect(count(db, "contents")).toBe(contentCount);
    await PluginTransactionTable.commit(db, {
      ...scope,
      ops: [
        { op: "link.reorder", from: first.id, ids: ["retained"], storage },
        { op: "link.remove", id: "retained", storage },
        { op: "entity.delete", id: first.id, storage },
      ],
    });
    expect(PluginEntityTable.get(db, { ...scope, id: first.id })).toBeNull();
    expect(PluginEntityTable.get(db, { ...scope, id: target.id })?.title).toBe("target");
    expect(count(db, "plugin_links")).toBe(0);
  });

  it("新建、关联、写记录一起生效；同一事务里能用预留的 ID", async () => {
    const id = PluginEntityTable.reserveId(db, scope);
    const answer = PluginEntityTable.reserveId(db, scope);
    await PluginTransactionTable.commit(db, {
      ...scope,
      ops: [
        { op: "entity.create", id, input: { ...input("q"), content: { markdown: "背景" } } },
        { op: "entity.create", id: answer, input: input("a") },
        {
          op: "link.add",
          id: "l1",
          from: id,
          to: { kind: "plugin-entity", id: String(answer) },
          role: "answer",
          data: {},
          readable: false,
        },
        {
          op: "record.insert",
          collection: "events",
          id: "e1",
          data: { questionId: String(id) },
          indexes: {},
        },
      ],
    });
    expect(PluginEntityTable.get(db, { ...scope, id })?.title).toBe("q");
    expect(PluginLinkTable.list(db, { ...scope, from: id })).toHaveLength(1);
    expect(count(db, "plugin_records")).toBe(1);
    // 预留已消费，不能再用
    await expect(
      PluginTransactionTable.commit(db, {
        ...scope,
        ops: [{ op: "entity.create", id, input: input("again") }],
      })
    ).rejects.toThrow("未预留");
  });

  it("任何一条失败全部回滚；不带 revision 即无条件写入", async () => {
    const first = await PluginEntityTable.create(db, { ...scope, input: input("q1") });
    const id = PluginEntityTable.reserveId(db, scope);
    await expect(
      PluginTransactionTable.commit(db, {
        ...scope,
        ops: [
          { op: "entity.create", id, input: input("q2") },
          { op: "entity.update", id: first.id, patch: { title: "改" }, indexes: {} },
          {
            op: "entity.update",
            id: first.id,
            patch: { title: "再改" },
            expectedRevision: "0",
            indexes: {},
          },
        ],
      })
    ).rejects.toThrow("PLUGIN_CONFLICT:");
    expect(PluginEntityTable.get(db, { ...scope, id })).toBeNull();
    expect(PluginEntityTable.get(db, { ...scope, id: first.id })?.title).toBe("q1");
    // 不带 revision 的修改与删除直接生效，删除仍进「最近删除」
    await PluginTransactionTable.commit(db, {
      ...scope,
      ops: [
        { op: "entity.update", id: first.id, patch: { title: "改" }, indexes: {} },
        { op: "entity.delete", id: first.id },
      ],
    });
    expect(PluginEntityTable.get(db, { ...scope, id: first.id })).toBeNull();
    expect(count(db, "plugin_operations")).toBe(1);
  });

  it("只能用预留给本插件的 ID，不能操作其他插件的数据", async () => {
    const id = PluginEntityTable.reserveId(db, { ...scope, pluginId: "other" });
    await expect(
      PluginTransactionTable.commit(db, {
        ...scope,
        ops: [{ op: "entity.create", id, input: input("q") }],
      })
    ).rejects.toThrow("未预留");
    PluginRecordTable.insert(db, {
      ...scope,
      pluginId: "other",
      collection: "groups",
      id: "r1",
      data: {},
    });
    await expect(
      PluginTransactionTable.commit(db, {
        ...scope,
        ops: [{ op: "record.delete", collection: "groups", id: "r1" }],
      })
    ).rejects.toThrow("记录不存在");
    expect(count(db, "plugin_records")).toBe(1);
  });
});

import Database from "better-sqlite3";
import * as sqliteVec from "sqlite-vec";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({
  main: undefined as Database.Database | undefined,
  index: undefined as Database.Database | undefined,
  ensures: vi.fn(async () => ({})),
}));
vi.mock("electron", () => ({
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn() },
  app: { getPath: () => "/tmp" },
}));
vi.mock("electron-log", () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../database", () => ({
  default: {
    getDatabase: () => state.main,
    getIndexDatabase: () => state.index,
    ensureIndexDatabaseReady: state.ensures,
    getIndexRebuildState: () => "ready",
    setIndexRebuildState: vi.fn(),
    onDatabaseConnected: vi.fn(),
    onDatabaseWrite: vi.fn(),
  },
}));
vi.mock("../video-note-index-queue");
vi.mock("../local-inference", () => ({
  default: { embedTexts: async (texts: string[]) => ({ embeddings: texts.map(() => [1, 0, 0]) }) },
}));
vi.mock("../../services/content-execution", () => ({
  contentExecutor: {
    execute: async (request: unknown) => {
      await import("@/app/plugins/content-runtime");
      return Reflect.get(
        globalThis,
        "tauContentExecute"
      )({ hash: "unit-fixtures", artifacts: [], request });
    },
  },
}));
import mainSql from "@tau/db-schema/schema/main.sql?raw";
import indexSql from "@tau/db-schema/schema/index.sql?raw";
import { ReplicaDriver } from "../database-replication/driver";
import { replicaDatabaseConnection } from "../database-replication/managed";
import { broadcastDatabaseChange } from "../database-notifications";
import queue from "../main-content-fts-index-queue";
import useDynamicExtensionsStore from "@/stores/useDynamicExtensionsStore";

beforeAll(async () => {
  await useDynamicExtensionsStore.getState().initExtensions();
  await import("@/app/plugins/content-runtime");
  const { prepareContentContracts } = await import("@/services/editorKit");
  await prepareContentContracts();
  await queue.init();
}, 60000);
afterEach(() => {
  state.main?.close();
  state.index?.close();
  state.main = undefined;
  state.index = undefined;
  vi.useRealTimers();
});

it("原生同步卡片与正文经防抖对账后可检索，无关同步不启动全文队列", async () => {
  vi.useFakeTimers();
  const source = new ReplicaDriver();
  const target = new ReplicaDriver();
  source.db.exec(mainSql);
  target.db.exec(mainSql);
  state.main = replicaDatabaseConnection(target.db);
  state.index = new Database(":memory:");
  state.index.exec(indexSql);
  state.ensures.mockClear();
  const tables = ["contents", "cards", "articles", "operation"];
  const expected: string[] = [];
  state.ensures.mockImplementation(async () => {
    expect(target.db.inTransaction).toBe(false);
    return {};
  });
  try {
    source.start(tables);
    source.db.transaction(() => {
      for (let id = 1; id <= 150; id++) {
        for (const [table, kind, content] of [
          ["cards", "card", id],
          ["articles", "article", id + 150],
        ] as const) {
          source.db
            .prepare("INSERT INTO contents(id,create_time,update_time,content)VALUES(?,1,1,?)")
            .run(
              content,
              JSON.stringify([
                { type: "paragraph", children: [{ type: "formatted", text: "replicasearch" }] },
              ])
            );
          source.db
            .prepare(
              `INSERT INTO ${table}(id,${table === "articles" ? "title," : ""}create_time,update_time,tags,content_id)VALUES(?,${table === "articles" ? "'batch article'," : ""}1,1,'[]',?)`
            )
            .run(id, content);
          expected.push(`${kind}:${id}`);
        }
      }
    })();
    const bytes = source.take();
    source.stop();
    target.db.transaction(() => target.applyVerified(bytes, tables))();
    const notify = (tables: string[]) =>
      broadcastDatabaseChange("database:replica-committed", "alpha.db", { tables });
    notify(["plugin_kv", "todo_item"]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(state.ensures).not.toHaveBeenCalled();
    target.db.transaction(() => {
      notify(["cards", "articles"]);
      notify(["contents"]);
      expect(state.ensures).not.toHaveBeenCalled();
    })();
    await vi.advanceTimersByTimeAsync(201);
    await vi.runAllTimersAsync();
    await vi.waitFor(() =>
      expect(
        state.index
          ?.prepare("SELECT prefixed_id FROM content_fts WHERE content_fts MATCH 'replicasearch'")
          .pluck()
          .all()
          .sort()
      ).toEqual(expected.sort())
    );
    expect(state.ensures).toHaveBeenCalledTimes(1);
    target.db.exec(
      "UPDATE contents SET content=replace(content,'replicasearch','onlychanged'), update_time=2 WHERE id=1"
    );
    broadcastDatabaseChange("database:replica-committed", "alpha.db", {
      origin: "remote",
      tables: ["project", "contents"],
      updates: [
        { table: "project", key: "id", ids: [2], columns: ["last_open_time"] },
        { table: "contents", key: "id", ids: [1], columns: ["content", "update_time"] },
      ],
    });
    await vi.advanceTimersByTimeAsync(201);
    await vi.runAllTimersAsync();
    await vi.waitFor(() =>
      expect(
        state.index
          ?.prepare("SELECT prefixed_id FROM content_fts WHERE content_fts MATCH 'onlychanged'")
          .pluck()
          .all()
      ).toEqual(["card:1"])
    );
    expect(state.ensures).toHaveBeenCalledTimes(1);
  } finally {
    source.close();
  }
}, 15000);

it("远端正文按主键更新向量，同时间的新文本覆盖旧文本，清空只删除所属实体", async () => {
  const { default: vec } = await import("../main-content-vec-index-queue");
  const main = new ReplicaDriver();
  main.db.exec(mainSql);
  state.main = replicaDatabaseConnection(main.db);
  const index = (state.index = new Database(":memory:"));
  index.exec(indexSql);
  sqliteVec.load(index);
  state.ensures.mockResolvedValue({});
  const body = (text: string) =>
    JSON.stringify([{ type: "paragraph", children: [{ type: "formatted", text }] }]);
  for (const id of [1, 2]) {
    main.db
      .prepare("INSERT INTO contents(id,create_time,update_time,content)VALUES(?,1,1,?)")
      .run(id, body("initial" + id));
    main.db
      .prepare("INSERT INTO cards(id,create_time,update_time,tags,content_id)VALUES(?,1,2,'[]',?)")
      .run(id, id);
  }
  const refresh = (contentIds?: number[]) =>
    vec.reconcileByPolicy({
      mainDbName: "vector-replica.db",
      reason: "replica_committed",
      autoIndex: true,
      embeddingConfig: {
        provider: "local",
        model: "fixture",
        devicePolicy: "auto",
        batchSize: 8,
        distance: 0.5,
        dimensions: 3,
        fingerprint: "fixture",
      },
      fingerprintChanged: false,
      contentIds,
    });
  expect(await refresh()).toMatchObject({ indexed: 2, failed: 0 });
  const rows = () =>
    index.prepare("SELECT prefixed_id,content FROM vec_documents ORDER BY prefixed_id").all();
  const untouched = rows()[1];
  main.db.prepare("UPDATE contents SET content=? WHERE id=1").run(body("changed"));
  expect(await refresh([1])).toMatchObject({ indexed: 1, failed: 0 });
  expect(rows()).toEqual([
    { prefixed_id: "card:1", content: expect.stringContaining("changed") },
    untouched,
  ]);
  main.db.exec("UPDATE contents SET content='[]' WHERE id=1");
  await refresh([1]);
  expect(rows()).toEqual([untouched]);
}, 15000);

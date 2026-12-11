import { mainReplicaStoreOptions } from "@tau/database-replication/main/storage";
import { mobileReplicaCodecs } from "../../../../mobile/src/services/replica-codecs";
// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
vi.mock("electron");
vi.mock("../../main/modules/video-note-index-queue");
import { join, resolve } from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import {
  canonicalJson,
  decodeReplicaEvent,
  readReplicaPublicationFrame,
  type ReplicaCheckpoint,
  type TablePolicy,
} from "@tau/db-schema/replication";
import { setImmediate } from "node:timers/promises";
import DataTableTable from "../../main/modules/tables/data-table";
import ArticleTable from "../../main/modules/tables/article";
import { contentReplicaProjection } from "../../main/modules/database-replication/content-projection";
import type Database from "better-sqlite3";
import { NativeReplicaEndpoint } from "../../main/modules/database-replication/native-endpoint";
import { openRustReplicaPeer } from "./rust-peer-fixture";
import { binding, exchange } from "./fixture";
import schema from "@tau/db-schema/schema/main.sql?raw";
import { dataTableReplicationPolicy } from "@tau/db-schema/schema/main/20_content.replication";
import { CollaborationLocalStore } from "../../main/modules/collaboration/local-store";
import { captureLibraryHistory } from "../../main/modules/content-runtime/library-history";
import { HistoryResourceSets } from "../../main/modules/content-runtime/history-resources";
import { managedReplicaDatabase } from "../../main/modules/database-replication/managed";
import {
  closeTableReferencePeers,
  createOwnedTable,
  namespace,
  columns,
  ordinary,
  policies,
  peer,
  createBody,
  table,
  bodyText,
  assertHealthy,
} from "./table-reference-fixture";
afterEach(closeTableReferencePeers);

it.each([false, true])(
  "完整声明=%s 普通关联内容字段跨端映射同号文章，删除目标后保留引用缓存且未改表格不再发布",
  async fullProfile => {
    const extra: Record<string, TablePolicy> = fullProfile
      ? { data_tables: dataTableReplicationPolicy }
      : {};
    const left = await peer("left", undefined, ":memory:", { fail: false }, false, extra),
      right = await peer("right", left.checkpoint(), ":memory:", { fail: false }, false, extra);
    const a = await createBody(left, "来源文章正文"),
      b = await createBody(right, "本机文章正文");
    if (fullProfile) {
      const cache = new CollaborationLocalStore(
        resolve("../../output/replica-business/table-weak-history", randomUUID())
      );
      try {
        for (const store of [left, right]) {
          const db = ordinary(managedReplicaDatabase(store));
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
        }
      } finally {
        cache.db.close();
      }
    }
    const source = left.write(db => ArticleTable.buildArticleFromContent(ordinary(db), a));
    const local = right.write(db => ArticleTable.buildArticleFromContent(ordinary(db), b));
    expect(source.id).toBe(local.id);
    left.write(db =>
      createOwnedTable(db, {
        columns: [{ id: "link", title: "关联内容", type: "content-link" }],
        rows: [{ id: "row", link: [{ kind: "article", id: source.id, title: "来源文章" }] }],
      })
    );
    await exchange(left, right, true);
    await exchange(right, left, true);
    expect(right.outcomes().filter(outcome => outcome.status !== "applied")).toEqual([]);
    const linked = table(right.driver.db).rows[0]!.link[0];
    expect(linked.id).not.toBe(local.id);
    expect(
      bodyText(
        right.driver.db,
        ArticleTable.getArticleById(ordinary(right.driver.db), linked.id).contentId
      )
    ).toContain("来源文章正文");
    expect(
      bodyText(
        right.driver.db,
        ArticleTable.getArticleById(ordinary(right.driver.db), local.id).contentId
      )
    ).toContain("本机文章正文");
    const frames = left.frames();
    left.reconcile();
    expect(left.frames()).toEqual(frames);
    left.write(db => ArticleTable.deleteArticleById(ordinary(db), source.id));
    await exchange(left, right, true);
    await exchange(right, left, true);
    expect(table(right.driver.db).rows[0]!.link).toEqual([
      { kind: "article", id: linked.id, title: "来源文章" },
    ]);
    expect(
      right.driver.db.prepare("SELECT 1 FROM articles WHERE id=?").get(linked.id)
    ).toBeUndefined();
    for (const store of [left, right]) assertHealthy(store);
    expect(canonicalJson(left.logicalRows())).toBe(canonicalJson(right.logicalRows()));
  }
);

it("真实正文与表格在本机同号碰撞后按稳定身份寻址，替换及删行仍保留撤销所需正文", async () => {
  const path = resolve("../../output/replica-business/table-references-basic", randomUUID());
  mkdirSync(path, { recursive: true });
  writeFileSync(
    "../../output/replica-business/table-references-basic-latest.json",
    JSON.stringify({ path })
  );
  const left = await peer("left", undefined, join(path, "left.db")),
    right = await peer("right", left.checkpoint(), join(path, "right.db"));
  const [a, b, other] = [
    await createBody(left, "正文A"),
    await createBody(left, "正文B"),
    await createBody(right, "接收端原有正文"),
  ];
  expect(a).toBe(other);
  left.write(db =>
    createOwnedTable(db, {
      columns,
      rows: [
        {
          id: "row",
          name: "原行",
          number: a,
          detailContentId: a,
          body: [{ contentId: b, title: "正文B" }],
        },
        { id: "anchor", name: "锚" },
      ],
    })
  );
  await exchange(left, right, true);
  await exchange(right, left, true);
  const target = table(right.driver.db),
    row = target.rows.find(row => row.id === "row");
  const linked = new Map([
    [left, [a, b]],
    [right, [Number(row?.detailContentId), Number(row?.body[0].contentId)]],
  ]);
  expect(row?.detailContentId).not.toBe(other);
  expect(bodyText(right.driver.db, Number(row?.detailContentId))).toContain("正文A");
  expect(bodyText(right.driver.db, Number(row?.body[0].contentId))).toContain("正文B");
  expect(row?.number).toBe(a);
  expect(bodyText(right.driver.db, other)).toContain("接收端原有正文");
  const before = canonicalJson(left.logicalRows());
  expect(() => left.write(db => db.prepare("DELETE FROM contents WHERE id=?").run(a))).toThrow();
  expect(canonicalJson(left.logicalRows())).toBe(before);
  left.write(db =>
    DataTableTable.applyChanges(ordinary(db), {
      id: table(db).id,
      rows: { upsert: [{ id: "row", body: [] }], remove: [] },
    })
  );
  right.write(db =>
    DataTableTable.patchRow(ordinary(db), {
      tableId: target.id,
      rowId: "row",
      expected: { name: "原行" },
      patch: { name: "远端修改" },
    })
  );
  await exchange(right, left, true);
  await exchange(left, right, true);
  left.write(db =>
    DataTableTable.applyChanges(ordinary(db), {
      id: table(db).id,
      rows: { upsert: [], remove: ["row"] },
    })
  );
  await exchange(left, right, true);
  for (const store of [left, right]) {
    expect(table(store.driver.db, "anchor").rows.map(row => row.id)).toEqual(["anchor"]);
    for (const id of linked.get(store) ?? [])
      expect(
        store.driver.db.prepare("SELECT ref_count FROM contents WHERE id=?").pluck().get(id)
      ).toBe(1n);
    assertHealthy(store);
  }
  expect(canonicalJson(left.logicalRows())).toBe(canonicalJson(right.logicalRows()));
});

it("表格改回原SQL后接收新增的逻辑历史持有，无关事实改写不能掩盖它", async () => {
  const left = await peer("left"),
    right = await peer("right", left.checkpoint());
  const a = await createBody(left, "当前正文"),
    b = await createBody(left, "历史正文");
  left.write(db => {
    ArticleTable.buildArticleFromContent(ordinary(db), b);
    createOwnedTable(db, {
      columns,
      rows: [{ id: "row", body: [{ contentId: a, title: "正文" }] }],
    });
  });
  await exchange(left, right);
  const before = left.driver.db.prepare("SELECT rows,update_time FROM data_tables").get() as {
    rows: string;
    update_time: bigint;
  };
  const document = left.driver.db
    .prepare("SELECT document_id FROM content_documents WHERE content_id=?")
    .pluck()
    .get(b);
  const target = right.driver.db
    .prepare("SELECT content_id FROM content_documents WHERE document_id=?")
    .pluck()
    .get(document);
  const targetBefore = right.driver.db.prepare("SELECT rows,update_time FROM data_tables").get();
  expect(
    right.driver.db.prepare("SELECT ref_count FROM contents WHERE id=?").pluck().get(target)
  ).toBe(1n);
  for (const id of [b, a])
    left.write(db => {
      DataTableTable.applyChanges(ordinary(db), {
        id: table(db).id,
        rows: { upsert: [{ id: "row", body: [{ contentId: id, title: "正文" }] }], remove: [] },
      });
      db.prepare("UPDATE data_tables SET update_time=?").run(before.update_time);
    });
  left.write(db => db.exec("UPDATE database_item SET title='unrelated'"));
  expect(left.driver.db.prepare("SELECT rows,update_time FROM data_tables").get()).toEqual(before);
  for (const frame of left.frames()) await right.receive(frame);
  const plan = right.prepare();
  right.commit(plan);
  expect(right.driver.db.prepare("SELECT rows,update_time FROM data_tables").get()).toEqual(
    targetBefore
  );
  expect(
    right.driver.db.prepare("SELECT ref_count FROM contents WHERE id=?").pluck().get(target)
  ).toBe(2n);
  assertHealthy(right);
});

it("引用转换、业务正文持有与事件捕获在来源投影失败后一起回滚，重试不多计持有", async () => {
  const control = { fail: false },
    left = await peer("left", undefined, ":memory:", control);
  const id = await createBody(left, "持有原文");
  const before = canonicalJson(left.logicalRows()),
    frames = left.frames();
  control.fail = true;
  expect(() =>
    left.write(db =>
      createOwnedTable(db, {
        columns,
        rows: [{ id: "row", detailContentId: id, body: [{ contentId: id, title: "重复引用" }] }],
      })
    )
  ).toThrow("projection interrupted");
  control.fail = false;
  expect(canonicalJson(left.logicalRows())).toBe(before);
  expect(left.frames()).toEqual(frames);
  expect(left.driver.db.prepare("SELECT count(*) FROM data_tables").pluck().get()).toBe(0n);
  left.write(db =>
    createOwnedTable(db, {
      columns,
      rows: [{ id: "row", detailContentId: id, body: [{ contentId: id, title: "重复引用" }] }],
    })
  );
  expect(left.driver.db.prepare("SELECT ref_count FROM contents WHERE id=?").pluck().get(id)).toBe(
    1n
  );
  assertHealthy(left);
});

it("真实 Rust 持久端接收动态正文引用，反向换行详情及退出重开保持本机寻址", async () => {
  const path = resolve("../../output/replica-business/table-references-native", randomUUID());
  mkdirSync(path, { recursive: true });
  const left = await peer("desktop");
  const [a, b] = [await createBody(left, "原生正文A"), await createBody(left, "原生正文B")];
  let native = await openRustReplicaPeer(path, schema),
    phone: NativeReplicaEndpoint | undefined;
  const open = (checkpoint?: ReplicaCheckpoint) =>
    NativeReplicaEndpoint.open(
      native.connection,
      { nativeBinding: binding },
      { ...namespace, actor: "native" },
      policies(left.driver.db),
      checkpoint,
      mobileReplicaCodecs,
      mainReplicaStoreOptions(policies(left.driver.db), { content: contentReplicaProjection })
    );
  try {
    phone = await open(left.checkpoint());
    left.write(db =>
      createOwnedTable(db, {
        columns,
        rows: [
          {
            id: "row",
            name: "原生行",
            detailContentId: a,
            body: [{ contentId: b, title: "正文B" }],
          },
        ],
      })
    );
    for (const frame of left.frames()) await phone.receive(frame);
    await phone.reconcile();
    await phone.write(db => {
      const value = table(db);
      DataTableTable.patchRow(ordinary(db), {
        tableId: value.id,
        rowId: "row",
        expected: { detailContentId: a },
        patch: { detailContentId: b },
      });
    });
    for (const frame of await phone.frames()) await left.receive(frame);
    left.reconcile();
    expect(table(left.driver.db).rows[0]?.detailContentId).toBe(b);
    const confirmed = await phone.rows("SELECT columns,rows FROM data_tables");
    await expect(
      phone.write(
        db =>
          DataTableTable.applyChanges(ordinary(db), {
            id: table(db).id,
            rows: { upsert: [], remove: ["row"] },
          }),
        true
      )
    ).rejects.toThrow();
    await phone.close();
    await native.close();
    native = await openRustReplicaPeer(path, schema);
    phone = await open();
    await phone.reconcile();
    expect(await phone.rows("SELECT columns,rows FROM data_tables")).toEqual(confirmed);
    expect(await phone.rows("SELECT ref_count FROM contents")).toEqual([
      { ref_count: 1n },
      { ref_count: 1n },
    ]);
    assertHealthy(left);
    writeFileSync(
      join(path, "summary.json"),
      JSON.stringify(
        {
          path,
          dynamicReferences: true,
          durableHolds: true,
          crashBeforeCommit: true,
          reopened: true,
          fullObjectiveComplete: false,
        },
        null,
        2
      )
    );
  } finally {
    await phone?.close();
    await native.close();
  }
}, 90000);

it.runIf(process.env.TAU_TABLE_REFERENCES_STRESS === "1")(
  "多端动态正文持有在离线换引用、删行、乱序、回滚与重开后和完整重放一致",
  async () => {
    const path = resolve("../../output/replica-business/table-references-pressure", randomUUID());
    mkdirSync(path, { recursive: true });
    const left = await peer("left", undefined, join(path, "left.db")),
      checkpoint = left.checkpoint();
    let right = await peer("right", checkpoint, join(path, "right.db"));
    const third = await peer("third", checkpoint, join(path, "third.db")),
      oracle = await peer("oracle", checkpoint, join(path, "oracle.db"), { fail: false }, true);
    const original: number[][] = [];
    for (let at = 0; at < 8; at++) {
      const ids: number[] = [];
      for (const suffix of ["A", "B", "C", "D"])
        ids.push(await createBody(left, `表${at}-正文${suffix}`));
      original.push(ids);
    }
    left.write(db => {
      for (const [at, ids] of original.entries())
        createOwnedTable(db, {
          columns,
          rows: [
            {
              id: `row-${at}`,
              name: "行",
              detailContentId: ids[2],
              body: [{ contentId: ids[0], title: "正文" }],
              number: 0,
            },
            { id: `anchor-${at}`, name: "锚" },
          ],
        });
    });
    await exchange(left, right);
    await exchange(left, third);
    const docs = original.map(ids =>
      ids.map(id =>
        String(
          left.driver.db
            .prepare("SELECT document_id FROM content_documents WHERE content_id=?")
            .pluck()
            .get(id)
        )
      )
    );
    const localIds = (db: Database.Database, at: number) =>
      (docs[at] ?? []).map(documentId =>
        Number(
          db
            .prepare("SELECT content_id FROM content_documents WHERE document_id=?")
            .pluck()
            .get(documentId)
        )
      );
    let sourceRollbacks = 0,
      receiveRollbacks = 0,
      duplicates = 0;
    for (let round = 0; round < 24; round++) {
      for (const [actor, store] of [left, right, third].entries()) {
        const write = (db: Database.Database) => {
          for (let at = 0; at < 8; at++) {
            const value = table(db, `anchor-${at}`),
              ids = localIds(db, at),
              rowId = `row-${at}`;
            const patch =
              actor === 0
                ? { body: [{ contentId: ids[round % 2], title: "正文" }] }
                : actor === 1
                  ? { detailContentId: ids[2 + (round % 2)] }
                  : { number: round };
            DataTableTable.applyChanges(ordinary(db), {
              id: value.id,
              rows: { upsert: [{ id: rowId, ...patch }], remove: [] },
            });
            if (actor === 0 && round === 23 && at % 4 === 0)
              DataTableTable.applyChanges(ordinary(db), {
                id: value.id,
                rows: { upsert: [], remove: [rowId] },
              });
          }
        };
        if (round % 8 === 0) {
          const before = canonicalJson(store.logicalRows());
          expect(() =>
            store.write(db => {
              write(db);
              throw new Error("reference source interrupted");
            })
          ).toThrow("source interrupted");
          expect(canonicalJson(store.logicalRows())).toBe(before);
          sourceRollbacks++;
        }
        store.write(write);
      }
      await setImmediate();
    }
    const frames = [
      ...new Map(
        [left, right, third]
          .flatMap(store => store.frames())
          .map(frame => [Buffer.from(frame).toString("base64"), frame])
      ).values(),
    ];
    for (const store of [left, right, third]) {
      for (const [at, frame] of [...frames].reverse().entries()) {
        expect(await store.receive(frame)).toBe("known");
        if (at % 13 === 0) {
          await store.receive(frame);
          duplicates++;
        }
        if (at === 0) store.reconcile();
      }
      const before = canonicalJson(store.logicalRows()),
        plan = store.prepare(),
        apply = store.driver.applyVerified.bind(store.driver);
      const fault = vi.spyOn(store.driver, "applyVerified").mockImplementationOnce((...args) => {
        apply(...args);
        throw new Error("reference receive interrupted");
      });
      try {
        expect(() => store.commit(plan)).toThrow("receive interrupted");
        receiveRollbacks++;
      } finally {
        fault.mockRestore();
      }
      expect(canonicalJson(store.logicalRows())).toBe(before);
      store.reconcile();
      await setImmediate();
    }
    for (const frame of frames) await oracle.receive(frame);
    oracle.reconcile();
    right.close();
    right = await peer("right", undefined, join(path, "right.db"));
    for (const store of [left, right, third, oracle]) {
      expect(canonicalJson(store.logicalRows())).toBe(canonicalJson(oracle.logicalRows()));
      for (let at = 0; at < 8; at++) {
        const value = table(store.driver.db, `anchor-${at}`),
          ids = localIds(store.driver.db, at),
          row = value.rows.find(row => row.id === `row-${at}`);
        if (at % 4 === 0) expect(row).toBeUndefined();
        else {
          expect(row?.body).toEqual([{ contentId: ids[1], title: "正文" }]);
          expect(row?.detailContentId).toBe(ids[3]);
          expect(row?.number).toBe(23);
        }
        for (const [index, id] of ids.entries()) {
          expect(bodyText(store.driver.db, id)).toContain(
            `表${at}-正文${["A", "B", "C", "D"][index]}`
          );
          expect(
            store.driver.db.prepare("SELECT ref_count FROM contents WHERE id=?").pluck().get(id)
          ).toBe(1n);
        }
      }
      assertHealthy(store);
    }
    const limits = { maxBytes: 16 * 1024 * 1024, maxMutations: 100000, maxDependencies: 100000 };
    const mutations = frames.flatMap(
      frame =>
        (
          readReplicaPublicationFrame(frame, left.profile, limits)?.event ??
          decodeReplicaEvent(frame, left.profile, limits)
        ).mutations
    );
    const report = {
      path,
      tables: 8,
      bodies: 32,
      rounds: 24,
      cellWrites: 576,
      deletedRows: 2,
      sourceRollbacks,
      receiveRollbacks,
      duplicates,
      eventFrames: frames.length,
      mutations: mutations.length,
      persistentPeers: 3,
      completeReplayOracle: true,
      reopened: true,
      durableReferencesKept: true,
      fullObjectiveComplete: false,
    };
    writeFileSync(join(path, "summary.json"), JSON.stringify(report, null, 2));
    writeFileSync(
      "../../output/replica-business/table-references-pressure-latest.json",
      JSON.stringify(report, null, 2)
    );
  },
  240000
);

it.each([false, true])(
  "完整声明=%s 关联表和视图按跨端身份还原，远端查询修改推进本机修订并拒绝旧编辑",
  async fullProfile => {
    const { default: Views } = await import("../../main/modules/tables/data-table-view");
    const { default: Queries } = await import("../../main/modules/tables/data-table-query");
    const extra: Record<string, TablePolicy> = fullProfile
      ? { data_tables: dataTableReplicationPolicy }
      : {};
    const left = await peer("left", undefined, ":memory:", { fail: false }, false, extra),
      right = await peer("right", left.checkpoint(), ":memory:", { fail: false }, false, extra);
    right.write(db => createOwnedTable(db, { columns: [], rows: [{ id: "collision" }] }));
    let targetId = 0,
      sourceId = 0,
      queryId = 0;
    left.write(db => {
      targetId = createOwnedTable(db, {
        columns: [{ id: "title", type: "text", title: "标题" }],
        rows: [{ id: "target-row", title: "关联目标" }],
      }).id;
      sourceId = createOwnedTable(db, {
        columns: [
          { id: "related", type: "relation", title: "关联", config: { targetTableId: targetId } },
        ],
        rows: [{ id: "source-row", related: ["target-row"] }],
      }).id;
      queryId = createOwnedTable(db, { columns: [], rows: [] }).id;
      Queries.attach(ordinary(db), queryId, {
        version: 1,
        language: "dsl",
        code: "TABLE title FROM cards",
      });
      Views.create(ordinary(db), {
        tableId: sourceId,
        name: "自定视图",
        order: 0,
        type: "acme.view",
        config: { rowOrder: ["source-row"], columnOrder: ["related"] },
      });
    });
    await exchange(left, right, true);
    const received = table(right.driver.db, "source-row"),
      target = table(right.driver.db, "target-row");
    expect(target.id).not.toBe(targetId);
    expect(received.columns[0].config).toMatchObject({ targetTableId: target.id });
    expect(received.rows[0].related).toEqual(["target-row"]);
    const view = Views.listByTableId(ordinary(right.driver.db), received.id).find(
      v => v.type === "acme.view"
    );
    expect(view?.config.rowOrder).toEqual(["source-row"]);
    expect(view?.config.columnOrder).toEqual(["related"]);
    const receivedQuery = right.driver.db
      .prepare("SELECT table_id FROM data_table_queries")
      .pluck()
      .get() as bigint;
    const before = Queries.get(ordinary(right.driver.db), Number(receivedQuery))!;
    left.write(db =>
      Queries.update(ordinary(db), {
        tableId: queryId,
        expectedRevision: 1,
        definition: { version: 1, language: "dsl", code: "TABLE title FROM articles" },
      })
    );
    await exchange(left, right, true);
    expect(Queries.get(ordinary(right.driver.db), Number(receivedQuery))?.revision).toBeGreaterThan(
      before.revision
    );
    const queue = right.frames();
    expect(() =>
      right.write(db =>
        Queries.update(ordinary(db), {
          tableId: Number(receivedQuery),
          expectedRevision: before.revision,
          definition: before.definition,
        })
      )
    ).toThrow("重新读取");
    expect(right.frames()).toEqual(queue);
    expect(Queries.get(ordinary(right.driver.db), Number(receivedQuery))?.definition.code).toBe(
      "TABLE title FROM articles"
    );
    right.write(db => Views.remove(ordinary(db), { id: view!.id, tableId: received.id }));
    await exchange(right, left, true);
    expect(
      Views.listByTableId(ordinary(left.driver.db), sourceId).some(v => v.type === "acme.view")
    ).toBe(false);
    assertHealthy(left);
    assertHealthy(right);
  }
);

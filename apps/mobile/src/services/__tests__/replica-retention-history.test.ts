// @vitest-environment node
import { expect, it } from "vitest";
import * as Y from "yjs";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import { readContentCacheHistoryRoots } from "@tau/database-replication/main/content-cache-roots";
import {
  mobileReplicaHistoryDocuments,
  mobileReplicaHistoryVersions,
} from "../replica-retention-history";

it("逐版本保留已被后继删除的旧值，并沿原生检查点继续回放", async () => {
  const runtime = await WasmReplicaRuntime.create(),
    driver = runtime.open();
  const doc = new Y.Doc({ gc: false });
  try {
    driver.db.exec(
      "CREATE TABLE local_content_history(document_id TEXT,sequence INTEGER,baseline_id TEXT,checkpoint INTEGER,state BLOB)"
    );
    const insert = driver.db.prepare(
      "INSERT INTO local_content_history VALUES('document',?,'baseline',?,?)"
    );
    doc.getMap("inputs").set("attachment", "original-reference");
    insert.run(0, 0, Y.encodeStateAsUpdate(doc));
    const before = Y.encodeStateVector(doc);
    doc.getMap("inputs").delete("attachment");
    insert.run(1, 0, Y.encodeStateAsUpdate(doc, before));
    doc.getMap("inputs").set("attachment", "later-reference");
    insert.run(2, 2, Y.encodeStateAsUpdate(doc));
    const values = [];
    for (const version of mobileReplicaHistoryDocuments(driver.db))
      values.push(version.getMap("inputs").get("attachment"));
    expect(values).toEqual(["original-reference", undefined, "later-reference"]);
    driver.db.exec("DELETE FROM local_content_history WHERE sequence=1");
    expect(() => [...mobileReplicaHistoryDocuments(driver.db)]).toThrow("检查点链不完整");
    expect(driver.db.prepare("SELECT count(*) FROM local_content_history").pluck().get()).toBe(2n);
  } finally {
    doc.destroy();
    driver.close();
  }
});

it("原生缓存的基线观察与已归档操作不阻止回收，未归档编辑及来源不明的旧身份保留", async () => {
  const runtime = await WasmReplicaRuntime.create(),
    cache = runtime.open(),
    main = runtime.open(),
    doc = new Y.Doc({ gc: false }),
    cacheId = JSON.stringify(["source", "document"]),
    id = (key: string) => JSON.stringify(["document", key]);
  try {
    cache.db.exec(
      "CREATE TABLE local_content_history(document_id TEXT,sequence INTEGER,baseline_id TEXT,checkpoint INTEGER,state BLOB,operation_id TEXT,metadata TEXT)"
    );
    main.db.exec(
      "CREATE TABLE library_identity(id INTEGER PRIMARY KEY,source_id TEXT);INSERT INTO library_identity VALUES(1,'source');CREATE TABLE content_history_versions(id TEXT PRIMARY KEY,document_id TEXT,version_key TEXT,metadata TEXT)"
    );
    const baseline = JSON.stringify({ kind: "baseline", operationId: "baseline:0", time: 1 }),
      edited = JSON.stringify({ kind: "edit", operationId: "first", sealed: true, time: 2 });
    doc.getMap("inputs").set("value", "baseline");
    cache.db
      .prepare("INSERT INTO local_content_history VALUES(?,0,'base',0,?,'baseline:0',?)")
      .run(cacheId, Y.encodeStateAsUpdate(doc), baseline);
    main.db
      .prepare("INSERT INTO content_history_versions VALUES(?,'document','old',?)")
      .run(id("old"), JSON.stringify({ kind: "baseline", operationId: "old", time: 0 }));
    const inspect = () => {
      const beforeCache = cache.db.serialize(),
        beforeMain = main.db.serialize();
      // 身份扫描复用实际检查点回放的完整性结果，不把缺链缓存当作完整空根。
      const integrity = { complete: [...mobileReplicaHistoryDocuments(cache.db)].length > 0 };
      const roots = readContentCacheHistoryRoots(
        cache.db,
        main.db,
        mobileReplicaHistoryVersions(cache.db),
        integrity
      );
      expect(cache.db.serialize()).toEqual(beforeCache);
      expect(main.db.serialize()).toEqual(beforeMain);
      return roots;
    };
    expect(inspect()).toEqual({ complete: true, identities: [] });
    const before = Y.encodeStateVector(doc);
    doc.getMap("inputs").set("value", "first");
    cache.db
      .prepare("INSERT INTO local_content_history VALUES(?,1,'base',0,?,'first',?)")
      .run(cacheId, Y.encodeStateAsUpdate(doc, before), edited);
    expect(inspect()).toEqual({ complete: true, identities: [id("old")] });
    const observed = `observed-mobile-base:${JSON.stringify([cacheId, "base", baseline])}`;
    main.db
      .prepare("INSERT INTO content_history_versions VALUES(?,'document',?,?)")
      .run(id(observed), observed, baseline);
    main.db
      .prepare("INSERT INTO content_history_versions VALUES(?,'document','op:first',?)")
      .run(id("op:first"), edited);
    expect(inspect()).toEqual({ complete: true, identities: [] });
    // 初始起点后直接收到同步起点，前者未被引用，归档不会为它建立主库版本。
    cache.db.exec("SAVEPOINT consecutive");
    try {
      const remote = JSON.stringify({
        kind: "baseline",
        operationId: "baseline:1",
        time: 2,
        source: "replica",
      });
      const key = `observed-mobile-base:${JSON.stringify([cacheId, "base", remote])}`;
      cache.db.exec("UPDATE local_content_history SET sequence=2,checkpoint=1 WHERE sequence=1");
      cache.db
        .prepare("INSERT INTO local_content_history VALUES(?,1,'base',1,?,'baseline:1',?)")
        .run(cacheId, Y.encodeStateAsUpdate(doc), remote);
      main.db
        .prepare(
          "UPDATE content_history_versions SET id=?,version_key=?,metadata=? WHERE version_key=?"
        )
        .run(id(key), key, remote, observed);
      expect(inspect()).toEqual({ complete: true, identities: [] });
      // 显式撤销目标即使不是紧邻前驱，也不能作为无引用起点跳过。
      const action = JSON.stringify({ kind: "restore", operationId: "first", target: 0, time: 2 });
      cache.db.prepare("UPDATE local_content_history SET metadata=? WHERE sequence=2").run(action);
      main.db
        .prepare("UPDATE content_history_versions SET metadata=? WHERE version_key='op:first'")
        .run(action);
      expect(inspect().identities).toContain(id("old"));
      main.db
        .prepare("UPDATE content_history_versions SET metadata=? WHERE version_key='op:first'")
        .run(edited);
      main.db
        .prepare(
          "UPDATE content_history_versions SET id=?,version_key=?,metadata=? WHERE version_key=?"
        )
        .run(id(observed), observed, baseline, key);
    } finally {
      cache.db.exec("ROLLBACK TO consecutive; RELEASE consecutive");
    }
    cache.db.exec(
      "UPDATE local_content_history SET metadata=json_remove(metadata,'$.sealed') WHERE sequence=1"
    );
    expect(inspect().complete).toBe(false);
    cache.db.exec("UPDATE local_content_history SET document_id='legacy-unscoped'");
    expect(inspect().complete).toBe(false);
    cache.db
      .prepare(
        "UPDATE local_content_history SET document_id=?,metadata=CASE sequence WHEN 0 THEN ? ELSE ? END"
      )
      .run(JSON.stringify(["another-source", "document"]), baseline, edited);
    expect(inspect()).toEqual({ complete: true, identities: [] });
  } finally {
    doc.destroy();
    cache.close();
    main.close();
  }
});

// @vitest-environment node
import { expect, it } from "vitest";
import * as Y from "yjs";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import { mobileReplicaHistoryDocuments } from "../replica-retention-history";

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

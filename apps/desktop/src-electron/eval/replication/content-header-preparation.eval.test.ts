import { afterEach, expect, it } from "vitest";
import Database from "better-sqlite3";
import * as Y from "yjs";
import { createHash } from "node:crypto";
import schema from "@tau/db-schema/schema/main.sql?raw";
import { createTestDocument } from "@tau/collaboration/src/testing/node-document";
import { readNodeDocument } from "@tau/collaboration";
import { readContractDictionary } from "@tau/database-replication/main/content-contract-store";
import { validateStoredContent } from "@tau/database-replication/main/content-document";
import { prepareLegacyContentHeaders } from "@tau/database-replication/main/prepare-content-headers";
import { RecoveryRowStore } from "@tau/database-replication/recovery-rows";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";

const databases: Database.Database[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) if (db.open) db.close();
});
async function fixture(kind: "node" | "wasm" = "node") {
  const db =
    kind === "node"
      ? new ReplicaDriver({}, new Database(":memory:")).db
      : (await WasmReplicaRuntime.create()).open().db;
  databases.push(db);
  db.exec(schema);
  db.pragma("foreign_keys=OFF");
  db.exec(
    "INSERT INTO content_documents(content_id,document_id,format_version,contract_ids,revision)VALUES(42,'blocks',4,'[]','blocks-revision'),(43,'state',4,'[]','state-revision'); INSERT INTO entity_identities VALUES('content','blocks',42,100,NULL),('content','state',43,200,NULL); INSERT INTO content_document_blocks VALUES(42,'p',0,'{\"type\":\"paragraph\",\"children\":[{\"text\":\"原分块正文\"}]}',5)"
  );
  const doc = await createTestDocument(
    {
      title: "",
      bannerBg: "",
      bannerPosition: "center",
      content: [{ type: "paragraph", collabId: "p", children: [{ text: "原完整检查点" }] }],
    },
    { documentId: "state", baselineId: "source", epoch: 0 }
  );
  const state = Y.encodeStateAsUpdate(doc),
    expected = readNodeDocument(doc).content;
  const contracts = doc.getMap("node-tree:contracts").toJSON();
  for (const [hash, contract] of Object.entries(contracts))
    db.prepare("INSERT INTO content_contract_definitions VALUES(?,?)").run(
      hash,
      JSON.stringify(contract)
    );
  db.prepare("UPDATE content_documents SET contract_ids=? WHERE content_id=43").run(
    JSON.stringify(Object.keys(contracts))
  );
  doc.destroy();
  db.prepare("INSERT INTO content_document_states VALUES(43,'state-revision',?,?)").run(
    createHash("sha256").update(state).digest("hex"),
    state
  );
  db.pragma("foreign_keys=ON");
  return {
    db,
    state,
    expected,
    prepare: (check = () => {}) => prepareLegacyContentHeaders(db, { source: "source", check }),
  };
}

it.each(["node", "wasm"] as const)(
  "%s缺主行时保全完整分块和检查点，再按已有出生恢复正文；取消与COMMIT失败保留原件且可重试",
  async kind => {
    const { db, state, expected, prepare } = await fixture(kind);
    const originals = db.prepare("SELECT * FROM content_documents ORDER BY content_id").all();
    expect(() =>
      prepare(() => {
        if (db.prepare("SELECT 1 FROM recovery_records LIMIT 1").get())
          throw new Error("cancel-header");
      })
    ).toThrow("cancel-header");
    expect(db.prepare("SELECT * FROM contents").all()).toEqual([]);
    expect(db.prepare("SELECT id FROM recovery_records").all()).toEqual([]);
    db.exec(
      "CREATE TABLE commit_parent(id INTEGER PRIMARY KEY);CREATE TABLE commit_guard(id INTEGER REFERENCES commit_parent(id) DEFERRABLE INITIALLY DEFERRED);CREATE TEMP TRIGGER reject_header AFTER INSERT ON contents BEGIN INSERT INTO commit_guard VALUES(1);END"
    );
    expect(() => prepare()).toThrow("FOREIGN KEY");
    expect(db.prepare("SELECT id FROM contents").all()).toEqual([]);
    expect(db.prepare("SELECT id FROM recovery_records").all()).toEqual([]);
    db.exec("DROP TRIGGER reject_header");
    expect(prepare()).toEqual({ restored: [42n, 43n], unresolved: [] });
    const blocks = db
      .prepare("SELECT content,create_time,update_time,count FROM content_snapshots WHERE id=42")
      .get() as { content: string; create_time: bigint; update_time: bigint; count: bigint };
    expect(JSON.parse(blocks.content)).toEqual([
      { type: "paragraph", children: [{ text: "原分块正文" }] },
    ]);
    expect([blocks.create_time, blocks.update_time, blocks.count]).toEqual([100n, 100n, 5n]);
    expect(
      JSON.parse(
        db.prepare("SELECT content FROM content_snapshots WHERE id=43").pluck().get() as string
      )
    ).toEqual(expected);
    expect(db.prepare("SELECT state FROM content_document_states").pluck().get()).toEqual(
      Buffer.from(state)
    );
    expect(db.prepare("SELECT * FROM content_documents ORDER BY content_id").all()).toEqual(
      originals
    );
    expect(db.pragma("foreign_key_check")).toEqual([]);
    const packets = (db.prepare("SELECT id FROM recovery_records").pluck().all() as string[]).map(
      id => new RecoveryRowStore(db, "source", new Set()).read(id)
    );
    expect(
      packets.find(packet => packet.header.table === "content_document_states")?.values[3]
    ).toEqual({ type: "blob", bytes: state });
    const writes = db.prepare("SELECT total_changes()").pluck().get();
    expect(prepare()).toEqual({ restored: [], unresolved: [] });
    expect(db.prepare("SELECT total_changes()").pluck().get()).toBe(writes);
  }
);

it.each(["node", "wasm"] as const)(
  "%s没有出生证明、已退役身份、损坏或未结算检查点不能被当成可恢复正文",
  async kind => {
    const { db, prepare, state } = await fixture(kind);
    db.exec(
      "UPDATE entity_identities SET retired_at=300 WHERE local_id=42;UPDATE content_document_states SET state_hash='bad' WHERE content_id=43"
    );
    expect(prepare()).toEqual({
      restored: [],
      unresolved: [
        { content: 42n, code: "content-birth-unresolved" },
        { content: 43n, code: "content-state-invalid" },
      ],
    });
    expect(db.prepare("SELECT id FROM contents").all()).toEqual([]);
    expect(db.prepare("SELECT id FROM recovery_records").all()).toEqual([]);
    db.prepare("UPDATE content_document_states SET state_hash=? WHERE content_id=43").run(
      createHash("sha256").update(state).digest("hex")
    );
    db.exec(
      "INSERT INTO content_document_intents(intent_id,content_id,base_hash,kind,payload)VALUES('pending',43,'old','update','{}')"
    );
    expect(prepare().unresolved).toEqual([
      { content: 42n, code: "content-birth-unresolved" },
      { content: 43n, code: "content-state-pending" },
    ]);
    db.exec(
      "DELETE FROM content_document_intents;UPDATE content_documents SET document_id='other-document' WHERE content_id=43"
    );
    expect(prepare().unresolved).toEqual([
      { content: 42n, code: "content-birth-unresolved" },
      { content: 43n, code: "content-state-incomplete" },
    ]);
    db.exec(
      "UPDATE entity_identities SET retired_at=NULL WHERE local_id=42;UPDATE content_document_blocks SET content=CAST(x'7B226368696C6472656E223A5B7B2274657874223A22FF227D5D7D' AS TEXT) WHERE content_id=42"
    );
    expect(prepare().unresolved).toEqual([
      { content: 42n, code: "content-block-invalid" },
      { content: 43n, code: "content-state-incomplete" },
    ]);
    expect(
      db.prepare("SELECT hex(CAST(content AS BLOB)) FROM content_document_blocks").pluck().get()
    ).toBe("7B226368696C6472656E223A5B7B2274657874223A22FF227D5D7D");
    expect(db.prepare("SELECT id FROM contents").all()).toEqual([]);
  }
);

it.each(["node", "wasm"] as const)(
  "%s只有完整检查点时从其中的既有文档身份和声明恢复元数据，正文与检查点原件可独立读取",
  async kind => {
    const { db, prepare, expected, state } = await fixture(kind);
    db.pragma("foreign_keys=OFF");
    db.exec("DELETE FROM content_documents WHERE content_id=43");
    db.pragma("foreign_keys=ON");
    expect(prepare()).toEqual({ restored: [42n, 43n], unresolved: [] });
    const metadata = db
      .prepare(
        "SELECT document_id,contract_ids,revision FROM content_documents WHERE content_id=43"
      )
      .get() as { document_id: string; contract_ids: string; revision: string };
    expect(metadata.document_id).toBe("state");
    const content = JSON.parse(
      db.prepare("SELECT content FROM content_snapshots WHERE id=43").pluck().get() as string
    );
    expect(content).toEqual(expected);
    expect(
      validateStoredContent(content, readContractDictionary(db, metadata.contract_ids))
    ).toEqual([]);
    expect(
      db.prepare("SELECT projection_revision FROM content_document_states").pluck().get()
    ).toBe(metadata.revision);
    expect(db.prepare("SELECT state FROM content_document_states").pluck().get()).toEqual(
      Buffer.from(state)
    );
    expect(db.pragma("foreign_key_check")).toEqual([]);
  }
);

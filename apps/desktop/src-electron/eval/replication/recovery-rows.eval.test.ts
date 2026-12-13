// @vitest-environment node
import { afterEach, expect, it } from "vitest";
import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import recoverySql from "@tau/db-schema/schema/main/57_recovery_records.sql?raw";
import declarations from "@tau/db-schema/schema/main/57_recovery_records.replication";
import {
  RECOVERY_PART_BYTES,
  readRecoveryHeader,
  decodeRecoveryRecord,
} from "@tau/db-schema/recovery";
import { canonicalJson, compileReplicationProfile } from "@tau/db-schema/replication";
import { prepareLegacyReferences } from "@tau/database-replication/legacy-references";
import { prepareLegacyCollections } from "@tau/database-replication/legacy-collections";
import { prepareLegacySchema } from "@tau/database-replication/main/legacy-schema";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import { RecoveryRowStore } from "@tau/database-replication/recovery-rows";
import { ReplicaStore } from "@tau/database-replication/store";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { binding, peer, policies, namespace, exchange } from "./fixture";

const databases: Database.Database[] = [],
  stores: ReplicaStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) if (store.driver.db.open) store.close();
  for (const db of databases.splice(0)) if (db.open) db.close();
});
const sourceSchema =
  "CREATE TABLE old_values(id INTEGER PRIMARY KEY,wide INTEGER,real_value REAL,bytes BLOB,text_value TEXT,nullable TEXT,empty_text TEXT,empty_blob BLOB,integral_real REAL)";
function database(encoding = "UTF-8") {
  const db = new Database(":memory:");
  databases.push(db);
  db.pragma(`encoding='${encoding}'`);
  db.exec(recoverySql + sourceSchema);
  return db;
}
const archive = (db: Database.Database) =>
  new RecoveryRowStore(db, "library-origin", new Set(["old_values"]));

it.each(["node", "wasm"] as const)(
  "%s首次同步按当前SQL退役旧列并刷新索引触发器，COMMIT失败回滚且旧字节完整留底",
  async kind => {
    const runtime = kind === "wasm" ? await WasmReplicaRuntime.create() : undefined;
    const driver = runtime?.open() ?? new ReplicaDriver({ nativeBinding: binding });
    const db = driver.db;
    try {
      const current =
        "CREATE TABLE owners(id INTEGER PRIMARY KEY AUTOINCREMENT,label TEXT NOT NULL);CREATE TABLE observed(id INTEGER PRIMARY KEY,updates INTEGER);CREATE INDEX idx_owner ON owners(label);CREATE TRIGGER update_owner AFTER UPDATE ON owners BEGIN UPDATE observed SET updates=updates+10;END;";
      db.exec(
        recoverySql +
          "CREATE TABLE owners(id INTEGER PRIMARY KEY AUTOINCREMENT,label TEXT NOT NULL,retired_blob BLOB,retired_text TEXT,retired_wide INTEGER);CREATE TABLE observed(id INTEGER PRIMARY KEY,updates INTEGER);INSERT INTO observed VALUES(1,0);CREATE TABLE untouched(id INTEGER PRIMARY KEY,opaque BLOB);INSERT INTO untouched VALUES(1,x'00FF80');CREATE INDEX idx_retired ON owners(retired_wide);CREATE TRIGGER update_owner AFTER UPDATE ON untouched BEGIN UPDATE observed SET updates=updates+1;END;INSERT INTO owners VALUES(7,'kept',x'00FF80',CAST(x'61FF0062' AS TEXT),9007199254740993);CREATE TABLE commit_guard(id INTEGER REFERENCES owners(id) DEFERRABLE INITIALLY DEFERRED);CREATE TRIGGER fail_archive AFTER INSERT ON recovery_records BEGIN INSERT INTO commit_guard VALUES(999);END;"
      );
      const prepare = () =>
        prepareLegacySchema(driver, {
          source: "schema-source",
          schema: current,
          tables: ["owners", "observed"],
          check: () => {},
        });
      const before = db.serialize();
      expect(prepare).toThrow("FOREIGN KEY");
      expect(db.serialize()).toEqual(before);
      db.exec("DROP TRIGGER fail_archive");
      expect(prepare()).toEqual({ owners: 1 });
      const id = db
        .prepare("SELECT id FROM recovery_records WHERE reason_code='legacy-schema-columns'")
        .pluck()
        .get() as string;
      const saved = new RecoveryRowStore(db, "schema-source", new Set(["owners"])).read(id);
      expect(saved.header.sql).toContain("retired_blob");
      expect(saved.values).toEqual([
        { type: "integer", value: "7" },
        { type: "text", bytes: new Uint8Array(Buffer.from("kept")) },
        { type: "blob", bytes: new Uint8Array([0, 255, 128]) },
        { type: "text", bytes: new Uint8Array([97, 255, 0, 98]) },
        { type: "integer", value: "9007199254740993" },
      ]);
      expect(db.prepare("SELECT * FROM owners").all()).toEqual([{ id: 7n, label: "kept" }]);
      expect(db.prepare("SELECT hex(opaque) FROM untouched").pluck().get()).toBe("00FF80");
      db.exec("UPDATE owners SET label='edited' WHERE id=7");
      expect(db.prepare("SELECT updates FROM observed").pluck().get()).toBe(10n);
      const changes = db.prepare("SELECT total_changes()").pluck().get();
      expect(prepare()).toEqual({});
      expect(db.prepare("SELECT total_changes()").pluck().get()).toBe(changes);
      db.exec(
        "CREATE TABLE replica_legacy_queue(id INTEGER PRIMARY KEY,bytes BLOB);INSERT INTO replica_legacy_queue VALUES(1,x'00FF');ALTER TABLE owners ADD COLUMN future TEXT;"
      );
      const queued = db.serialize();
      expect(prepare).toThrow("已有复制材料");
      expect(db.serialize()).toEqual(queued);
      const incomplete = runtime?.open() ?? new ReplicaDriver({ nativeBinding: binding });
      try {
        incomplete.db.exec(
          recoverySql +
            "CREATE TABLE nullable_keys(tenant TEXT,id INTEGER,retired BLOB,PRIMARY KEY(tenant,id));INSERT INTO nullable_keys VALUES(NULL,1,x'00FF80');"
        );
        const original = incomplete.db.serialize();
        expect(() =>
          prepareLegacySchema(incomplete, {
            source: "nullable-source",
            schema: "CREATE TABLE nullable_keys(tenant TEXT,id INTEGER,PRIMARY KEY(tenant,id))",
            tables: ["nullable_keys"],
            check: () => {},
          })
        ).toThrow("主键为空");
        expect(incomplete.db.serialize()).toEqual(original);
      } finally {
        incomplete.close();
      }
    } finally {
      driver.close();
    }
  }
);

it("活动原行指纹流式区分坏文本原字节和未知列尾部，不创建恢复副本", () => {
  const db = database();
  db.exec("ALTER TABLE old_values ADD COLUMN future BLOB");
  const bytes = Buffer.alloc(RECOVERY_PART_BYTES + 3, 173);
  db.prepare(
    "INSERT INTO old_values(id,text_value,future)VALUES(1,CAST(x'61FF0062' AS TEXT),?)"
  ).run(bytes);
  const store = archive(db),
    ref = { table: "old_values", key: [1n] };
  const fingerprint = db.transaction(() => store.fingerprint(ref)).immediate;
  const changes = db.prepare("SELECT total_changes()").pluck().get();
  const first = fingerprint();
  expect(fingerprint()).toBe(first);
  expect(db.prepare("SELECT total_changes()").pluck().get()).toBe(changes);
  expect(db.prepare("SELECT id FROM recovery_records").all()).toEqual([]);
  db.exec("UPDATE old_values SET text_value=CAST(x'61FE0062' AS TEXT)");
  const second = fingerprint();
  expect(second).not.toBe(first);
  bytes[bytes.length - 1] ^= 1;
  db.prepare("UPDATE old_values SET future=? WHERE id=1").run(bytes);
  expect(fingerprint()).not.toBe(second);
  expect(() => store.fingerprint(ref)).toThrow("一致性读取事务");
});

it("缺少主状态但残留旧复制材料时拒绝旁路保全，原队列与用户行保留", () => {
  const db = database();
  db.exec(
    "CREATE TABLE replica_old_queue(id INTEGER PRIMARY KEY,bytes BLOB); INSERT INTO replica_old_queue VALUES(1,x'0001ff'); INSERT INTO old_values(id,bytes) VALUES(1,x'0203');"
  );
  expect(() =>
    archive(db).capture({ table: "old_values", key: [1n] }, "unresolved", "component")
  ).toThrow("显式迁移");
  expect(db.prepare("SELECT bytes FROM replica_old_queue").pluck().get()).toEqual(
    Buffer.from([0, 1, 255])
  );
  expect(db.prepare("SELECT bytes FROM old_values").pluck().get()).toEqual(Buffer.from([2, 3]));
  expect(db.prepare("SELECT id FROM recovery_records").all()).toEqual([]);
});

it("保全并还原整数极值、实数位型、坏 UTF8 文本和空值，不以 JSON number 或转码损坏原件", () => {
  const db = database();
  db.prepare(
    "INSERT INTO old_values VALUES(1,?,?,?,CAST(x'61FF0062' AS TEXT),NULL,'',x'',1.0)"
  ).run(9223372036854775807n, Infinity, Buffer.from([0, 255, 1, 128]));
  const store = archive(db),
    result = store.capture({ table: "old_values", key: [1n] }, "missing-owner", "todo:220"),
    read = store.read(result.id);
  expect(read.header).toMatchObject({
    source: "library-origin",
    table: "old_values",
    encoding: "UTF-8",
  });
  expect(read.values).toEqual([
    { type: "integer", value: "1" },
    { type: "integer", value: "9223372036854775807" },
    { type: "real", bits: "7ff0000000000000" },
    { type: "blob", bytes: Uint8Array.from([0, 255, 1, 128]) },
    { type: "text", bytes: Uint8Array.from([97, 255, 0, 98]) },
    { type: "null" },
    { type: "text", bytes: new Uint8Array() },
    { type: "blob", bytes: new Uint8Array() },
    { type: "real", bits: "3ff0000000000000" },
  ]);
  const restored = database();
  const values = read.values.map(value =>
    value.type === "integer"
      ? BigInt(value.value)
      : value.type === "real"
        ? Buffer.from(value.bits, "hex").readDoubleBE()
        : value.type === "null"
          ? null
          : Buffer.from(value.bytes)
  );
  restored
    .prepare("INSERT INTO old_values VALUES(?,?,?,?,CAST(? AS TEXT),?,CAST(? AS TEXT),?,?)")
    .run(...values);
  const sql =
    "SELECT id,wide,typeof(wide) AS wt,real_value,typeof(real_value) AS rt,hex(bytes) AS bytes,hex(CAST(text_value AS BLOB)) AS text,nullable,typeof(empty_text) AS et,typeof(empty_blob) AS eb,integral_real,typeof(integral_real) AS ir FROM old_values";
  expect(restored.prepare(sql).safeIntegers(true).get()).toEqual(
    db.prepare(sql).safeIntegers(true).get()
  );
  const changes = db.prepare("SELECT total_changes()").pluck().get();
  expect(store.capture({ table: "old_values", key: [1n] }, "missing-owner", "todo:220")).toEqual({
    ...result,
    created: false,
  });
  expect(db.prepare("SELECT total_changes()").pluck().get()).toBe(changes);
  db.prepare("INSERT INTO old_values(id,wide)VALUES(2,?)").run(-9223372036854775808n);
  expect(
    store.read(store.capture({ table: "old_values", key: [2n] }, "missing-owner", "todo:220").id)
      .values[1]
  ).toEqual({ type: "integer", value: "-9223372036854775808" });
});

it("分片中途或原行退出失败时整笔回滚，重试成功后才允许移除原行", () => {
  const db = database(),
    bytes = Buffer.alloc(RECOVERY_PART_BYTES * 3 + 7, 0xab);
  db.prepare("INSERT INTO old_values(id,bytes)VALUES(1,?)").run(bytes);
  db.exec(
    "CREATE TRIGGER fail_part BEFORE INSERT ON recovery_record_parts WHEN NEW.part_index=1 BEGIN SELECT RAISE(ABORT,'recovery-part-fault'); END;"
  );
  let store = archive(db);
  const transfer = () =>
    db
      .transaction(() => {
        const record = store.capture({ table: "old_values", key: [1n] }, "missing-owner", "task:1");
        db.exec("DELETE FROM old_values WHERE id=1");
        return record;
      })
      .immediate();
  expect(transfer).toThrow("recovery-part-fault");
  expect(db.prepare("SELECT bytes FROM old_values").pluck().get()).toEqual(bytes);
  expect(db.prepare("SELECT id FROM recovery_records").all()).toEqual([]);
  expect(db.prepare("SELECT record_id FROM recovery_record_parts").all()).toEqual([]);
  db.exec(
    "DROP TRIGGER fail_part;CREATE TRIGGER fail_exit BEFORE DELETE ON old_values BEGIN SELECT RAISE(ABORT,'recovery-exit-fault'); END;"
  );
  store = archive(db);
  expect(transfer).toThrow("recovery-exit-fault");
  expect(db.prepare("SELECT bytes FROM old_values").pluck().get()).toEqual(bytes);
  expect(db.prepare("SELECT id FROM recovery_records").all()).toEqual([]);
  db.exec("DROP TRIGGER fail_exit");
  store = archive(db);
  const result = transfer();
  expect(db.prepare("SELECT * FROM old_values").all()).toEqual([]);
  expect(store.read(result.id).values[3]).toEqual({ type: "blob", bytes: new Uint8Array(bytes) });
});

it("缺片、字节损坏与头部伪造明确报错，现有原件和分片不被覆盖修好", () => {
  const db = database();
  db.prepare("INSERT INTO old_values(id,bytes)VALUES(1,?)").run(
    Buffer.alloc(RECOVERY_PART_BYTES * 2, 7)
  );
  const store = archive(db),
    record = store.capture({ table: "old_values", key: [1n] }, "unresolved", "component"),
    parts = [...store.parts(record.id)].map(bytes => Buffer.from(bytes));
  db.prepare("DELETE FROM recovery_record_parts WHERE record_id=? AND part_index=1").run(record.id);
  expect(() => store.verify(record.id)).toThrow("分片");
  expect(() =>
    store.capture({ table: "old_values", key: [1n] }, "unresolved", "component")
  ).toThrow("分片");
  expect(db.prepare("SELECT id FROM old_values").pluck().get()).toBe(1);
  db.prepare("INSERT INTO recovery_record_parts VALUES(?,1,?)").run(record.id, parts[1]);
  const corrupt = Buffer.from(parts.at(-1) ?? []);
  corrupt[corrupt.length - 1] ^= 1;
  db.prepare("UPDATE recovery_record_parts SET data=? WHERE record_id=? AND part_index=?").run(
    corrupt,
    record.id,
    parts.length - 1
  );
  expect(() => store.verify(record.id)).toThrow("摘要");
  const packet = Buffer.concat(parts),
    bad = Buffer.from(packet);
  bad[0] = 0;
  expect(() => decodeRecoveryRecord(bad)).toThrow("格式");
  const oversized = Buffer.from(packet);
  oversized.writeUInt32BE(2 * 1024 * 1024, 8);
  expect(() => readRecoveryHeader(oversized)).toThrow("预算");
  expect(() => decodeRecoveryRecord(packet.subarray(0, packet.length - 1))).toThrow("未齐");
});

it("保留 UTF16 文本原字节，超过查看预算可流式验证而不丢弃大材料", () => {
  const db = database("UTF-16le"),
    text = "保留\0原字节🙂";
  db.prepare("INSERT INTO old_values(id,text_value,bytes)VALUES(1,?,?)").run(
    text,
    Buffer.alloc(RECOVERY_PART_BYTES * 5, 42)
  );
  const store = archive(db),
    record = store.capture({ table: "old_values", key: [1n] }, "unresolved", "component");
  const read = store.read(record.id);
  expect(read.header.encoding).toBe("UTF-16le");
  expect(read.values[4]).toEqual({
    type: "text",
    bytes: new Uint8Array(Buffer.from(text, "utf16le")),
  });
  expect(() => store.read(record.id, RECOVERY_PART_BYTES)).toThrow("预算");
  const hash = createHash("sha256");
  for (const bytes of store.parts(record.id)) hash.update(bytes);
  expect(hash.digest("hex")).toBe(record.id);
  expect(() =>
    store.capture({ table: "recovery_records", key: [record.id] }, "invalid", "component")
  ).toThrow("范围");
});

it.each(["node", "wasm"] as const)(
  "%s未声明的本机行与强弱引用者保留原位，迁移后按新事实一起接入且禁止退回本机",
  async kind => {
    const runtime = kind === "wasm" ? await WasmReplicaRuntime.create() : undefined;
    const source = `CREATE TABLE private_values(id INTEGER PRIMARY KEY AUTOINCREMENT,entity_key TEXT NOT NULL UNIQUE,raw TEXT,storage_contract TEXT); CREATE TABLE private_links(id INTEGER PRIMARY KEY AUTOINCREMENT,owner_id INTEGER NOT NULL REFERENCES private_values(id),label TEXT); CREATE TABLE private_optional_links(id INTEGER PRIMARY KEY AUTOINCREMENT,owner_id INTEGER,label TEXT);
    CREATE TABLE private_cycle(id INTEGER PRIMARY KEY AUTOINCREMENT,next_id INTEGER REFERENCES private_cycle(id),owner_id INTEGER REFERENCES private_values(id));`;
    const { jsonValueReplicaCodec } = await import("@tau/collaboration/replication");
    const codecs = {
      "declared-value@1": {
        ...jsonValueReplicaCodec(),
        localSql: (values: readonly import("@tau/db-schema/replication").SqlValue[]) =>
          values[0]?.kind === "null",
      },
    };
    const declared = {
      ...policies,
      private_values: {
        identity: "keyed" as const,
        identityKey: ["entity_key"],
        codecs: { storage_contract: "declared-value@1" },
      },
      private_optional_links: {
        references: [
          {
            columns: ["owner_id"],
            targetTable: "private_values",
            targetColumns: ["id"],
            required: false,
          },
        ],
      },
    };
    const pc = await peer(undefined, ":memory:", "local-source", {
      driver: runtime?.open(),
      policies: declared,
      codecs,
      initialize(db) {
        db.exec(
          source +
            `INSERT INTO private_values VALUES(1,'original-key',' {"legacy":"readable"} ',NULL); INSERT INTO private_links VALUES(1,1,'unchanged child'); INSERT INTO private_optional_links VALUES(1,1,'unchanged weak relation');
            INSERT INTO private_cycle VALUES(1,2,1),(2,1,NULL);`
        );
      },
    });
    stores.push(pc);
    const target = await peer(pc.checkpoint(), ":memory:", "local-target", {
      driver: runtime?.open(),
      policies: declared,
      codecs,
      initialize: db => db.exec(source),
    });
    stores.push(target);
    const original = pc.driver.db
      .prepare("SELECT CAST(raw AS BLOB),storage_contract FROM private_values")
      .raw()
      .get();
    expect(pc.logicalRows().some(row => row.ref.table.startsWith("private_"))).toBe(false);
    expect(target.driver.db.prepare("SELECT * FROM private_values").all()).toEqual([]);
    // 从第二行回到第一行时，第一行还有一条尚未检查的本机引用。
    expect(target.driver.db.prepare("SELECT * FROM private_cycle").all()).toEqual([]);
    target.write(db => db.exec("INSERT INTO folders(title) VALUES('remote write')"));
    await exchange(target, pc, true);
    expect(
      pc.driver.db
        .prepare("SELECT CAST(raw AS BLOB),storage_contract FROM private_values")
        .raw()
        .get()
    ).toEqual(original);
    pc.write(db =>
      db.exec(`UPDATE private_values SET storage_contract='{"version":1}' WHERE id=1`)
    );
    await exchange(pc, target, true);
    expect(target.driver.db.prepare("SELECT raw FROM private_values").pluck().get()).toBe(
      ' {"legacy":"readable"} '
    );
    const joined = target.driver.db
      .prepare("SELECT c.label,p.raw FROM private_links c JOIN private_values p ON p.id=c.owner_id")
      .get();
    expect(joined).toEqual({ label: "unchanged child", raw: ' {"legacy":"readable"} ' });
    expect(
      target.driver.db
        .prepare(
          "SELECT p.entity_key FROM private_cycle a JOIN private_cycle b ON a.next_id=b.id AND b.next_id=a.id JOIN private_values p ON a.owner_id=p.id"
        )
        .pluck()
        .all()
    ).toEqual(["original-key"]);
    expect(
      target.driver.db
        .prepare(
          "SELECT c.label,p.entity_key FROM private_optional_links c JOIN private_values p ON p.id=c.owner_id"
        )
        .get()
    ).toEqual({ label: "unchanged weak relation", entity_key: "original-key" });
    expect(() =>
      pc.write(db => db.exec("UPDATE private_values SET storage_contract=NULL WHERE id=1"))
    ).toThrow("REPLICA_LOCAL_SCOPE");
    expect(pc.driver.db.prepare("SELECT storage_contract FROM private_values").pluck().get()).toBe(
      '{"version":1}'
    );
    const frames = pc.frames().length;
    pc.reconcile();
    await exchange(target, pc, true);
    expect(pc.frames()).toHaveLength(frames);
  }
);

it("通用复制检查点携带完整恢复材料，接收方按来源地址查看而不生成同号业务对象", async () => {
  let id = "";
  const declared = {
    ...policies,
    ...Object.fromEntries(
      Object.entries(declarations).map(([name, value]) => [name, value.policy])
    ),
    old_values: { scope: "local" as const },
  };
  const pc = await peer(undefined, ":memory:", "source", {
    policies: declared,
    initialize: db => {
      db.exec(recoverySql + sourceSchema);
      db.prepare("INSERT INTO old_values(id,wide,text_value)VALUES(220,?,?)").run(
        9223372036854775807n,
        "原件"
      );
      id = new RecoveryRowStore(db, namespace.source, new Set(["old_values"])).capture(
        { table: "old_values", key: [220n] },
        "missing-owner",
        "todo:220"
      ).id;
    },
  });
  stores.push(pc);
  const target = await peer(pc.checkpoint(), ":memory:", "target", {
    policies: declared,
    initialize: db => db.exec(recoverySql + sourceSchema),
  });
  stores.push(target);
  const remote = new RecoveryRowStore(target.driver.db, namespace.source, new Set(["old_values"]));
  expect(remote.read(id).values[0]).toEqual({ type: "integer", value: "220" });
  expect(target.driver.db.prepare("SELECT * FROM old_values").all()).toEqual([]);
  expect(canonicalJson(pc.logicalRows())).toBe(canonicalJson(target.logicalRows()));
  expect(() =>
    remote.capture({ table: "old_values", key: [220n] }, "unresolved", "component")
  ).toThrow("已有复制会话");
});

async function legacyReferenceFixture() {
  const driver = new ReplicaDriver({ nativeBinding: binding });
  const db = driver.db;
  db.defaultSafeIntegers(false);
  databases.push(db);
  db.pragma("foreign_keys=OFF");
  db.exec(
    recoverySql +
      `
    CREATE TABLE owners(id INTEGER PRIMARY KEY AUTOINCREMENT);
    CREATE TABLE retained_parents(id INTEGER PRIMARY KEY AUTOINCREMENT,owner_id INTEGER NOT NULL REFERENCES owners(id),raw TEXT,wide INTEGER,bytes BLOB);
    CREATE TABLE retained_children(id INTEGER PRIMARY KEY AUTOINCREMENT,parent_id INTEGER NOT NULL REFERENCES retained_parents(id) ON DELETE CASCADE,note TEXT);
    CREATE TABLE retained_optional(id INTEGER PRIMARY KEY AUTOINCREMENT,parent_id INTEGER REFERENCES retained_parents(id) ON DELETE SET NULL,note TEXT);
    CREATE TABLE retirement_effects(id INTEGER PRIMARY KEY AUTOINCREMENT,note TEXT);
    CREATE TRIGGER retire_parent AFTER DELETE ON retained_parents BEGIN UPDATE retirement_effects SET note='retired' WHERE id=1; END;
    INSERT INTO owners VALUES(1);
    INSERT INTO retained_parents VALUES(10,99,CAST(x'61FF0062' AS TEXT),9223372036854775807,x'00FF80'),(11,1,'healthy',7,x'01');
    INSERT INTO retained_children VALUES(20,10,'retained child'),(21,11,'healthy child');
    INSERT INTO retained_optional VALUES(30,10,'surviving weak reference');
    INSERT INTO retirement_effects VALUES(1,'original retirement input');
  `
  );
  db.pragma("foreign_keys=ON");
  const profile = await compileReplicationProfile(
    readReplicationCatalog(db),
    {
      ...Object.fromEntries(
        Object.entries(declarations).map(([name, value]) => [name, value.policy])
      ),
      retained_optional: {
        references: [
          {
            columns: ["parent_id"],
            targetTable: "retained_parents",
            targetColumns: ["id"],
            required: false,
          },
        ],
      },
      retained_parents: { triggerRoles: { retire_parent: "fact" } },
    },
    async bytes => createHash("sha256").update(bytes).digest("hex")
  );
  const prepare = (check = () => undefined, recoverable = () => false) =>
    prepareLegacyReferences(driver, {
      profile,
      source: "all-libraries",
      check,
      recoverable,
    });
  return { db, prepare };
}

it("任意声明的失联拥有者及从属行先保全原字节，取消或删除失败整组回滚且可幂等重试", async () => {
  const { db, prepare } = await legacyReferenceFixture();
  expect(() =>
    prepare(() => {
      if (db.inTransaction && db.prepare("SELECT 1 FROM recovery_records LIMIT 1").get())
        throw new Error("cancel-preparation");
    })
  ).toThrow("cancel-preparation");
  expect(db.prepare("SELECT id FROM retained_children ORDER BY id").pluck().all()).toEqual([
    20, 21,
  ]);
  expect(db.prepare("SELECT id FROM recovery_records").all()).toEqual([]);
  db.exec(
    "CREATE TEMP TRIGGER fail_orphan_delete BEFORE DELETE ON retained_parents BEGIN SELECT RAISE(ABORT,'orphan-delete-failure');END"
  );
  expect(() => prepare()).toThrow("orphan-delete-failure");
  expect(db.prepare("SELECT id FROM retained_parents ORDER BY id").pluck().all()).toEqual([10, 11]);
  expect(db.prepare("SELECT id FROM retained_children ORDER BY id").pluck().all()).toEqual([
    20, 21,
  ]);
  expect(db.prepare("SELECT id FROM recovery_records").all()).toEqual([]);
  db.exec("DROP TRIGGER fail_orphan_delete");
  expect(prepare()).toEqual({
    tables: {
      retained_parents: { preserved: 1, removed: 1, recoverable: 0 },
      retained_children: { preserved: 1, removed: 1, recoverable: 0 },
      retained_optional: { preserved: 1, removed: 0, recoverable: 0 },
      retirement_effects: { preserved: 1, removed: 0, recoverable: 0 },
    },
  });
  expect(db.prepare("SELECT id FROM retained_parents").pluck().all()).toEqual([11]);
  expect(db.prepare("SELECT id FROM retained_children").pluck().all()).toEqual([21]);
  expect(db.pragma("foreign_key_check")).toEqual([]);
  expect(db.prepare("SELECT parent_id,note FROM retained_optional").get()).toEqual({
    parent_id: null,
    note: "surviving weak reference",
  });
  expect(db.prepare("SELECT note FROM retirement_effects").pluck().get()).toBe("retired");
  const originals = new RecoveryRowStore(
    db,
    "all-libraries",
    new Set(["retained_parents", "retained_children", "retained_optional", "retirement_effects"])
  );
  const records = (db.prepare("SELECT id FROM recovery_records").pluck().all() as string[]).map(
    id => originals.read(id)
  );
  expect(records.find(record => record.header.table === "retained_parents")?.values).toEqual([
    { type: "integer", value: "10" },
    { type: "integer", value: "99" },
    { type: "text", bytes: Uint8Array.of(97, 255, 0, 98) },
    { type: "integer", value: "9223372036854775807" },
    { type: "blob", bytes: Uint8Array.of(0, 255, 128) },
  ]);
  expect(records.find(record => record.header.table === "retained_children")?.values).toEqual([
    { type: "integer", value: "20" },
    { type: "integer", value: "10" },
    { type: "text", bytes: new TextEncoder().encode("retained child") },
  ]);
  expect(records.find(record => record.header.table === "retained_optional")?.values).toEqual([
    { type: "integer", value: "30" },
    { type: "integer", value: "10" },
    { type: "text", bytes: new TextEncoder().encode("surviving weak reference") },
  ]);
  expect(records.find(record => record.header.table === "retirement_effects")?.values).toEqual([
    { type: "integer", value: "1" },
    { type: "text", bytes: new TextEncoder().encode("original retirement input") },
  ]);
  const before = db.prepare("SELECT total_changes()").pluck().get();
  expect(prepare()).toEqual({ tables: {} });
  expect(db.prepare("SELECT total_changes()").pluck().get()).toBe(before);
});

it("存储拥有者仍可恢复的记录留在活动表，事务前已修复的引用不会被旧扫描结果删除", async () => {
  const { db, prepare } = await legacyReferenceFixture();
  expect(prepare(undefined, () => true)).toEqual({
    tables: { retained_parents: { preserved: 0, removed: 0, recoverable: 1 } },
  });
  expect(db.prepare("SELECT id FROM retained_parents ORDER BY id").pluck().all()).toEqual([10, 11]);
  expect(db.prepare("SELECT id FROM recovery_records").all()).toEqual([]);
  let repaired = false;
  expect(
    prepare(() => {
      if (!db.inTransaction && !repaired) {
        repaired = true;
        db.prepare("INSERT INTO owners VALUES(?)").run(99);
      }
    })
  ).toEqual({ tables: {} });
  expect(db.prepare("SELECT id FROM retained_parents ORDER BY id").pluck().all()).toEqual([10, 11]);
  expect(db.prepare("SELECT id FROM recovery_records").all()).toEqual([]);
});

it("旧弱引用按当前目标建立稳定出生，失联集合留底后移除且保留有效项、扩展属性和游标", async () => {
  const db = database();
  db.exec(`CREATE TABLE items(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT);
    CREATE TABLE old_edges(kind TEXT NOT NULL,target_id INTEGER NOT NULL,seen INTEGER,PRIMARY KEY(kind,target_id));
    CREATE TABLE old_lists(day TEXT NOT NULL PRIMARY KEY,items TEXT,cursor INTEGER);
    INSERT INTO items VALUES(1,'live');
    INSERT INTO old_edges VALUES('item',1,7),('item',99,3);`);
  const live = { target: { kind: "item", id: 1 }, future: { preserved: true } },
    lost = { target: { kind: "item", id: 99 } };
  const raw = JSON.stringify([lost, live, lost]);
  db.prepare("INSERT INTO old_lists VALUES('mixed',?,2),('empty',?,1),('valid',?,0)").run(
    raw,
    JSON.stringify([lost]),
    JSON.stringify([live])
  );
  // 空资料库首页也会保存当天牌堆，误删后每台新设备都会重新创建。
  db.exec("INSERT INTO old_lists VALUES('zero','[ ]',0)");
  const reference = {
    columns: ["target_id"],
    targetTable: "items",
    targetColumns: ["id"],
    discriminator: "kind",
    variants: { item: "items" },
    required: false,
  };
  const declared = {
    ...Object.fromEntries(
      Object.entries(declarations).map(([name, value]) => [name, value.policy])
    ),
    old_values: { scope: "local" as const },
    old_edges: { identity: "natural" as const, references: [reference] },
    old_lists: {
      identity: "natural" as const,
      jsonReferences: {
        items: [
          {
            path: ["*", "target", "id"],
            targetTable: "items",
            discriminator: "kind",
            variants: { item: "items" },
            required: false,
          },
        ],
      },
    },
  };
  const profile = await compileReplicationProfile(
    readReplicationCatalog(db),
    declared,
    async bytes => createHash("sha256").update(bytes).digest("hex")
  );
  const driver = new ReplicaDriver({}, db);
  const prepare = (check = () => {}) => {
    prepareLegacyReferences(driver, {
      source: "old-source",
      profile,
      check,
      recoverable: () => false,
      additional: [
        {
          table: "old_edges",
          columns: reference.columns,
          reference: {
            table: "items",
            columns: ["id"],
            discriminator: "kind",
            variants: reference.variants,
          },
        },
      ],
    });
    return prepareLegacyCollections(driver, {
      source: "old-source",
      profile,
      check,
      collections: [{ table: "old_lists", column: "items", cursor: "cursor" }],
    });
  };
  expect(() =>
    prepare(() => {
      if (db.prepare("SELECT 1 FROM recovery_records WHERE table_name='old_lists'").get())
        throw new Error("cancel-after-original");
    })
  ).toThrow("cancel-after-original");
  expect(db.prepare("SELECT items FROM old_lists WHERE day='mixed'").pluck().get()).toBe(raw);
  expect(db.prepare("SELECT id FROM recovery_records WHERE table_name='old_lists'").all()).toEqual(
    []
  );
  expect(prepare()).toEqual({
    tables: { old_lists: { preserved: 2, removedEntries: 3, removedRows: 1 } },
  });
  expect(db.prepare("SELECT kind,target_id,seen FROM old_edges").all()).toEqual([
    { kind: "item", target_id: 1n, seen: 7n },
  ]);
  expect(db.prepare("SELECT items,cursor FROM old_lists WHERE day='mixed'").get()).toEqual({
    items: JSON.stringify([live]),
    cursor: 1n,
  });
  expect(db.prepare("SELECT day FROM old_lists ORDER BY day").pluck().all()).toEqual([
    "mixed",
    "valid",
    "zero",
  ]);
  expect(db.prepare("SELECT items,cursor FROM old_lists WHERE day='zero'").get()).toEqual({
    items: "[ ]",
    cursor: 0n,
  });
  const archive = new RecoveryRowStore(db, "old-source", new Set());
  const packets = (db.prepare("SELECT id FROM recovery_records").pluck().all() as string[]).map(
    id => archive.read(id)
  );
  expect(
    packets.find(
      packet =>
        packet.header.table === "old_lists" &&
        packet.values[0]?.type === "text" &&
        new TextDecoder().decode(packet.values[0].bytes) === "mixed"
    )?.values[1]
  ).toEqual({ type: "text", bytes: new TextEncoder().encode(raw) });
  const changes = db.prepare("SELECT total_changes()").pluck().get();
  prepare();
  expect(db.prepare("SELECT total_changes()").pluck().get()).toBe(changes);
  const store = await ReplicaStore.open(
    driver,
    { source: "old-source", epoch: "adopted", actor: "source" },
    declared
  );
  stores.push(store);
  const owner = store.logicalRows().find(row => row.ref.table === "items")!.ref;
  const edge = store.logicalRows().find(row => row.ref.table === "old_edges")!;
  expect(
    Object.values(edge.fields)
      .map(field => field.value)
      .find(value => value.kind === "reference")
  ).toEqual({
    kind: "reference",
    target: owner,
  });
  const list = store.logicalRows().find(row => row.ref.table === "old_lists")!;
  expect(
    Object.values(list.fields)
      .map(field => field.value)
      .flatMap(value => (value.kind === "values" ? (value.references ?? []) : []))
      .map(reference => reference.target)
  ).toEqual([owner]);
});

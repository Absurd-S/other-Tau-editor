// @vitest-environment node
/** 旧缓存中的离线材料必须原位升级，失败时结构、版本和载荷一起回滚。 */
import Database from "better-sqlite3";
import * as Y from "yjs";
import { documentHistorySchema } from "@tau/collaboration";
import migration from "@tau/db-schema/schema/collaboration.migrations.json";
import { createHash } from "node:crypto";
import { prepareCollaborationCache } from "../cache-schema";
import {
  createReadStream,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { CollaborationLocalStore } from "../local-store";
import { sqliteDocumentHistory } from "../../content-runtime/closed-content-history";
import recoverySchema from "@tau/db-schema/schema/main/57_recovery_records.sql?raw";
import { readCacheRecoveryPackets } from "./cache-recovery.helpers";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});
const workspace = () => {
  const directory = mkdtempSync(join(tmpdir(), "tau-collab-store-"));
  directories.push(directory);
  return directory;
};

function legacy(directory: string, version: number) {
  const old = new Database(join(directory, "collaboration.db"));
  old.exec(`CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE sessions (id TEXT PRIMARY KEY, metadata TEXT NOT NULL, state BLOB NOT NULL,private_nodes TEXT NOT NULL DEFAULT '[]');
    CREATE TABLE updates (id INTEGER PRIMARY KEY,document_id TEXT NOT NULL,state BLOB NOT NULL);
    CREATE TABLE resources(id TEXT PRIMARY KEY,document_id TEXT,name TEXT,mime TEXT,path TEXT,uploaded INTEGER);
    CREATE TABLE legacy_material(id TEXT PRIMARY KEY,payload BLOB NOT NULL);
    CREATE TABLE input_drafts(workspace_id TEXT,document_id TEXT,baseline_id TEXT,epoch INTEGER,view_id TEXT,node_id TEXT,field TEXT,value TEXT,revision TEXT,sequence INTEGER,applied INTEGER,updated_at INTEGER);
    INSERT INTO input_drafts VALUES('lib','doc','base',0,'view','node','text','unconfirmed','rev',17,0,1);
    INSERT INTO legacy_material VALUES('pending',x'0001ff');`);
  old.exec(documentHistorySchema);
  old.exec(`INSERT INTO document_history_entries VALUES('doc',7,'original-operation','rev',1,3,'{}');
    INSERT INTO document_history_payloads VALUES('doc',7,0,x'0102ff');`);
  old
    .prepare("INSERT INTO resources VALUES (?,?,?,?,?,?)")
    .run("asset", "doc", "image.png", "image/png", "/resources/image.png", 0);
  old.prepare("INSERT INTO settings VALUES (?,?)").run("identity:https://collab", '\"device\"');
  const doc = new Y.Doc({ gc: false });
  doc.getText("title").insert(0, "初始");
  old
    .prepare("INSERT INTO sessions VALUES (?,?,?,?)")
    .run(
      "doc",
      '{"id":"doc","pending":true}',
      Buffer.from(Y.encodeStateAsUpdate(doc)),
      '["private"]'
    );
  const updates: Uint8Array[] = [];
  doc.on("update", update => updates.push(update));
  doc.getText("title").insert(2, "离线");
  const update = Buffer.from(updates[0]);
  // 重复的旧增量不能为了建立摘要索引而删行；大编号不能经过浮点转换。
  old.prepare("INSERT INTO updates VALUES(?,?,?)").run(-9223372036854775808n, "doc", update);
  old.prepare("INSERT INTO updates VALUES(?,?,?)").run(9007199254740993n, "doc", update);
  old.pragma(`user_version=${version}`);
  doc.destroy();
  return old;
}

it.each([0, 1, 2, 3])("版本 %i 原位升级保全历史、草稿、重复增量和旧字段", version => {
  const directory = workspace();
  const old = legacy(directory, version);
  const original = old
    .prepare("SELECT id,document_id,state FROM updates ORDER BY id")
    .safeIntegers()
    .all();
  old.close();
  const store = new CollaborationLocalStore(directory);
  try {
    expect(store.get("identity:https://collab", null)).toBe("device");
    expect(
      store.db.prepare("SELECT id,document_id,state FROM updates ORDER BY id").safeIntegers().all()
    ).toEqual(original);
    const loaded = store.load("doc");
    expect(loaded.doc.getText("title").toString()).toBe("初始离线");
    loaded.doc.destroy();
    expect(store.db.prepare("SELECT private_nodes FROM sessions").get()).toEqual({
      private_nodes: '["private"]',
    });
    expect(store.db.prepare("SELECT value,sequence,applied FROM input_drafts").get()).toEqual({
      value: "unconfirmed",
      sequence: 17,
      applied: 0,
    });
    expect(store.db.prepare("SELECT operation_id FROM document_history_entries").get()).toEqual({
      operation_id: "original-operation",
    });
    expect(store.db.prepare("SELECT state FROM document_history_payloads").get()).toEqual({
      state: Buffer.from([1, 2, 255]),
    });
    expect(store.db.prepare("SELECT payload FROM legacy_material").get()).toEqual({
      payload: Buffer.from([0, 1, 255]),
    });
    expect(store.db.prepare("SELECT path,uploaded FROM resources").get()).toEqual({
      path: "/resources/image.png",
      uploaded: 0,
    });
    for (const row of store.db.prepare("SELECT state,hash FROM updates").all() as {
      state: Buffer;
      hash: string;
    }[]) {
      expect(row.hash).toBe(createHash("sha256").update(row.state).digest("hex"));
      store.append("doc", row.state);
    }
    expect(
      store.db.prepare("SELECT id,document_id,state FROM updates ORDER BY id").safeIntegers().all()
    ).toEqual(original);
    expect(readdirSync(directory)).not.toContain("discarded");
  } finally {
    store.db.close();
  }
  const reopened = new CollaborationLocalStore(directory);
  expect(
    reopened.db.prepare("SELECT id,document_id,state FROM updates ORDER BY id").safeIntegers().all()
  ).toEqual(original);
  reopened.db.close();
});

it("升级事务失败保留原格式和载荷，移除故障后可以重试", () => {
  const db = legacy(workspace(), 1);
  db.exec(
    "CREATE TRIGGER fail_migration BEFORE UPDATE ON updates BEGIN SELECT RAISE(ABORT,'upgrade-fault'); END;"
  );
  expect(() => prepareCollaborationCache(db)).toThrow("upgrade-fault");
  expect(db.pragma("user_version", { simple: true })).toBe(1);
  expect(
    (db.pragma("table_info(sessions)") as { name: string }[]).map(column => column.name)
  ).not.toContain("state_hash");
  expect(db.prepare("SELECT id FROM updates ORDER BY id").safeIntegers().all()).toEqual([
    { id: -9223372036854775808n },
    { id: 9007199254740993n },
  ]);
  db.exec("DROP TRIGGER fail_migration");
  prepareCollaborationCache(db);
  expect(db.prepare("SELECT private_nodes FROM sessions").get()).toEqual({
    private_nodes: '["private"]',
  });
  db.close();
});

it("COMMIT 失败也回滚升级，保留队列供重开重试", () => {
  const directory = workspace();
  const db = legacy(directory, 2);
  db.pragma("foreign_keys=ON");
  db.exec(`CREATE TABLE migration_parent(id TEXT PRIMARY KEY);
    CREATE TABLE migration_child(id TEXT REFERENCES migration_parent(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TRIGGER fail_commit AFTER UPDATE ON updates BEGIN INSERT INTO migration_child VALUES('missing'); END;`);
  expect(() => prepareCollaborationCache(db)).toThrow(/FOREIGN KEY/);
  expect(db.inTransaction).toBe(false);
  expect(db.pragma("user_version", { simple: true })).toBe(2);
  expect(db.prepare("SELECT * FROM migration_child").all()).toEqual([]);
  expect(
    (db.pragma("table_info(updates)") as { name: string }[]).map(column => column.name)
  ).not.toContain("hash");
  db.exec("DROP TRIGGER fail_commit");
  db.close();
  const recovered = new CollaborationLocalStore(directory);
  const loaded = recovered.load("doc");
  expect(loaded.doc.getText("title").toString()).toBe("初始离线");
  loaded.doc.destroy();
  recovered.db.close();
});

it("较新缓存保持原文件与未确认材料并要求升级客户端", () => {
  const directory = workspace();
  const path = join(directory, "collaboration.db");
  legacy(directory, migration.version + 1).close();
  const before = readFileSync(path);
  expect(() => new CollaborationLocalStore(directory)).toThrow("COLLAB_CACHE_UPGRADE_REQUIRED");
  expect(readFileSync(path)).toEqual(before);
  expect(readdirSync(directory)).not.toContain("discarded");
});

it("单篇缓存重建保留上传队列和作者完成映射，明确移除才释放", () => {
  const store = new CollaborationLocalStore(workspace());
  try {
    store.db
      .prepare("INSERT INTO sessions(id,metadata,state) VALUES (?,?,?)")
      .run("doc", '{"id":"doc"}', Buffer.from([0, 0]));
    store.db
      .prepare("INSERT INTO resources VALUES (?,?,?,?,?,?)")
      .run("asset", "doc", "image.png", "image/png", "/resources/image.png", 0);
    store.set("owner-images:doc", { asset: "https://owner.test/image.png" });
    store.discard("doc", "缓存校验失败");
    expect(store.db.prepare("SELECT uploaded FROM resources WHERE id='asset'").get()).toEqual({
      uploaded: 0,
    });
    expect(store.get("owner-images:doc", null)).toEqual({ asset: "https://owner.test/image.png" });
    store.remove("doc");
    expect(store.db.prepare("SELECT * FROM resources").all()).toEqual([]);
    expect(store.get("owner-images:doc", null)).toBeNull();
  } finally {
    store.db.close();
  }
});

it("读不出的设置值备份后按缺省处理", () => {
  const directory = workspace();
  const store = new CollaborationLocalStore(directory);
  store.db.prepare("INSERT INTO settings VALUES (?,?)").run("whiteboard-binding:lib:doc", "{oops");
  expect(store.get("whiteboard-binding:lib:doc", null)).toBeNull();
  const [backup] = readdirSync(join(directory, "discarded"));
  expect(JSON.parse(readFileSync(join(directory, "discarded", backup), "utf8"))).toEqual({
    key: "whiteboard-binding:lib:doc",
    value: "{oops",
  });
  expect(store.db.prepare("SELECT count(*) AS count FROM settings").get()).toEqual({ count: 0 });
  store.db.close();
});

it("活动缓存释放保全完整旧行、原编号、草稿、稳定历史与引用持有", () => {
  const directory = workspace();
  const store = new CollaborationLocalStore(directory);
  store.db.exec(`ALTER TABLE sessions ADD COLUMN legacy_extra BLOB;
    CREATE TABLE future_material(id INTEGER PRIMARY KEY,document_id TEXT,payload BLOB);
    INSERT INTO future_material VALUES(1,'doc',x'0001ff');
    INSERT INTO future_material VALUES(2,'other',x'ff');
    INSERT INTO sessions VALUES('doc','{"id":"doc","source":{"librarySourceId":"source","contentDocumentId":"body"}}',x'0102','original-hash',x'0002ff');
    INSERT INTO updates VALUES(9007199254740993,'doc',x'0304','original-update-hash');
    INSERT INTO input_drafts VALUES('lib','doc','base',2,'view','node','code','input','rev',19,0,7);
    INSERT INTO document_drafts VALUES('view','lib','doc','base',2,x'0506','draft-hash',21,0);
    INSERT INTO entity_holds VALUES('lib','document:doc','editor','source','card','7');
    INSERT INTO document_history_entries VALUES('["source","body"]',8,'history-operation','revision',8,2,'{}');
    INSERT INTO document_history_payloads VALUES('["source","body"]',8,0,x'0708');`);
  store.set("input-base:retained", { sequence: 19, value: "original code" });
  const batch = store.discard("doc", "corrupt-cache");
  expect(readCacheRecoveryPackets(store.db, "sessions")[0].legacy_extra).toEqual({
    type: "blob",
    bytes: Uint8Array.from([0, 2, 255]),
  });
  expect(readCacheRecoveryPackets(store.db, "updates")[0].id).toEqual({
    type: "integer",
    value: "9007199254740993",
  });
  expect(readCacheRecoveryPackets(store.db, "document_drafts")[0].state).toEqual({
    type: "blob",
    bytes: Uint8Array.from([5, 6]),
  });
  expect(readCacheRecoveryPackets(store.db, "input_drafts")[0].sequence).toEqual({
    type: "integer",
    value: "19",
  });
  expect(readCacheRecoveryPackets(store.db, "document_history_payloads")[0].state).toEqual({
    type: "blob",
    bytes: Uint8Array.from([7, 8]),
  });
  expect(readCacheRecoveryPackets(store.db, "future_material")).toEqual([
    {
      id: { type: "integer", value: "1" },
      document_id: { type: "text", bytes: Uint8Array.from(Buffer.from("doc")) },
      payload: { type: "blob", bytes: Uint8Array.from([0, 1, 255]) },
    },
  ]);
  expect(
    store.db
      .prepare("SELECT source_id,entity_kind,entity_id FROM entity_holds WHERE holder=?")
      .get(`recovery:${batch}`)
  ).toEqual({ source_id: "source", entity_kind: "card", entity_id: "7" });
  expect(store.db.prepare("SELECT * FROM sessions WHERE id='doc'").get()).toBeUndefined();
  store.db.close();
  const reopened = new CollaborationLocalStore(directory);
  expect(
    reopened.db.prepare("SELECT status FROM cache_recovery_batches WHERE id=?").get(batch)
  ).toEqual({ status: "pending" });
  expect(readCacheRecoveryPackets(reopened.db, "updates")[0].state).toEqual({
    type: "blob",
    bytes: Uint8Array.from([3, 4]),
  });
  reopened.db.close();
});

it.each(["part", "commit"])("缓存保全 %s 失败保留原行与队列，重试不留下半份材料", fault => {
  const store = new CollaborationLocalStore(workspace());
  store.db.exec(recoverySchema);
  store.db.exec(
    "INSERT INTO sessions(id,metadata,state) VALUES('doc','broken',x'0102'); INSERT INTO updates(id,document_id,state) VALUES(17,'doc',x'0304');"
  );
  if (fault === "part")
    store.db.exec(
      "CREATE TRIGGER fail_cache_archive BEFORE INSERT ON recovery_record_parts BEGIN SELECT RAISE(ABORT,'archive-part-fault'); END;"
    );
  else {
    store.db.pragma("foreign_keys=ON");
    store.db.exec(`CREATE TABLE archive_parent(id TEXT PRIMARY KEY);
      CREATE TABLE archive_child(id TEXT REFERENCES archive_parent(id) DEFERRABLE INITIALLY DEFERRED);
      CREATE TRIGGER fail_cache_archive AFTER DELETE ON sessions BEGIN INSERT INTO archive_child VALUES('missing'); END;`);
  }
  expect(() => store.discard("doc", "retained")).toThrow(
    fault === "part" ? /archive-part-fault/ : /FOREIGN KEY/
  );
  expect(store.db.prepare("SELECT metadata,state FROM sessions").get()).toEqual({
    metadata: "broken",
    state: Buffer.from([1, 2]),
  });
  expect(store.db.prepare("SELECT id,state FROM updates").get()).toEqual({
    id: 17,
    state: Buffer.from([3, 4]),
  });
  expect(store.db.prepare("SELECT * FROM recovery_records").all()).toEqual([]);
  expect(store.db.prepare("SELECT * FROM cache_recovery_batches").all()).toEqual([]);
  store.db.exec("DROP TRIGGER fail_cache_archive");
  store.discard("doc", "retained");
  expect(readCacheRecoveryPackets(store.db, "updates")[0].state).toEqual({
    type: "blob",
    bytes: Uint8Array.from([3, 4]),
  });
  store.db.close();
});

it("版本 4 的缺失摘要不会在恢复队列升级时被重新认证", () => {
  const directory = workspace();
  const store = new CollaborationLocalStore(directory);
  store.db.exec(
    "INSERT INTO sessions(id,metadata,state,state_hash) VALUES('retained','broken',x'0102',NULL); PRAGMA user_version=4;"
  );
  store.db.close();
  const upgraded = new CollaborationLocalStore(directory);
  expect(
    upgraded.db.prepare("SELECT state,state_hash FROM sessions WHERE id='retained'").get()
  ).toEqual({ state: Buffer.from([1, 2]), state_hash: null });
  expect(upgraded.db.pragma("user_version", { simple: true })).toBe(migration.version);
  expect(() => upgraded.load("retained")).toThrow("摘要不匹配");
  upgraded.db.close();
});

it.runIf(Boolean(process.env.TAU_CACHE_RECOVERY_ROOT))(
  "真实缓存材料进入完整恢复队列，故障与进程中断保留可重试原件",
  async () => {
    const root = process.env.TAU_CACHE_RECOVERY_ROOT;
    if (!root) throw new Error("缺少实际材料隔离目录");
    const mode = process.env.TAU_CACHE_RECOVERY_MODE;
    for (const label of ["local", "shared"]) {
      if (process.env.TAU_CACHE_RECOVERY_LABEL && process.env.TAU_CACHE_RECOVERY_LABEL !== label)
        continue;
      const name =
        mode === "crash" || mode === "recover"
          ? "crash-desktop"
          : mode === "cross"
            ? "mobile"
            : "desktop";
      const directory = join(root, label, name);
      const store = new CollaborationLocalStore(directory);
      if (mode === "older") {
        store.db.close();
        const path = join(directory, "collaboration.db");
        const digest = async () => {
          const hash = createHash("sha256");
          for await (const part of createReadStream(path)) hash.update(part);
          return hash.digest("hex");
        };
        const before = await digest();
        const old = await import(join(root, "old-client/cache-schema.ts"));
        const db = new Database(path);
        try {
          expect(() => old.prepareCollaborationCache(db)).toThrow("COLLAB_CACHE_UPGRADE_REQUIRED");
        } finally {
          db.close();
        }
        expect(await digest()).toBe(before);
        continue;
      }
      const ids = store.db.prepare("SELECT id FROM sessions ORDER BY id").pluck().all() as string[];
      if (mode === "crash") {
        store.db.pragma(`journal_mode=${process.env.TAU_CACHE_RECOVERY_JOURNAL ?? "WAL"}`);
        store.db.exec(recoverySchema);
        let parts = 0;
        store.db.function("cache_recovery_crash", () => {
          if (++parts === 8) {
            writeFileSync(
              join(directory, "writer-killed.json"),
              JSON.stringify({ phase: "recovery-part", parts, pid: process.pid })
            );
            process.kill(process.pid, "SIGKILL");
          }
          return 0;
        });
        store.db.exec(
          "CREATE TRIGGER archive_crash BEFORE INSERT ON recovery_record_parts BEGIN SELECT cache_recovery_crash(); END;"
        );
        store.discard(ids[0], "crash");
        throw new Error("进程中断未触发");
      }
      if (mode === "cross") {
        const batches = store.db
          .prepare("SELECT id FROM cache_recovery_batches WHERE status='pending'")
          .all();
        expect(batches.length).toBeGreaterThan(0);
        for (const record of store.db
          .prepare("SELECT table_name FROM recovery_records GROUP BY table_name")
          .pluck()
          .all() as string[])
          expect(readCacheRecoveryPackets(store.db, record).length).toBeGreaterThan(0);
      } else {
        expect(ids.length).toBeGreaterThan(0);
        if (mode === "recover") {
          expect(store.db.prepare("SELECT * FROM cache_recovery_batches").all()).toEqual([]);
          store.db.exec("DROP TRIGGER archive_crash");
        } else {
          store.db.exec(recoverySchema);
          store.db.pragma("foreign_keys=ON");
          store.db.exec(`CREATE TABLE archive_parent(id TEXT PRIMARY KEY);
            CREATE TABLE archive_child(id TEXT REFERENCES archive_parent(id) DEFERRABLE INITIALLY DEFERRED);
            CREATE TRIGGER archive_failure AFTER DELETE ON sessions BEGIN INSERT INTO archive_child VALUES('missing'); END;`);
          expect(() => store.discard(ids[0], "failure")).toThrow(/FOREIGN KEY/);
          expect(store.db.prepare("SELECT id FROM sessions ORDER BY id").pluck().all()).toEqual(
            ids
          );
          expect(store.db.prepare("SELECT * FROM cache_recovery_batches").all()).toEqual([]);
          await store.db.backup(join(directory, "failed.db"));
          store.db.exec("DROP TRIGGER archive_failure");
        }
        for (const id of ids) store.discard(id, "retained-material");
        expect(store.db.prepare("SELECT id FROM sessions").all()).toEqual([]);
      }
      store.db.close();
    }
  },
  120_000
);

it.runIf(Boolean(process.env.TAU_CACHE_UPGRADE_FIXTURE))(
  "实际缓存隔离副本保全旧材料并支持跨绑定、失败和崩溃后重试",
  async () => {
    const root = process.env.TAU_CACHE_UPGRADE_FIXTURE;
    if (!root) throw new Error("实际缓存隔离副本路径未配置");
    const mode = process.env.TAU_CACHE_UPGRADE_MODE;
    const sources = JSON.parse(readFileSync(join(root, "sources.json"), "utf8")) as {
      label: string;
    }[];
    expect(sources.length).toBeGreaterThan(0);
    const hash = (state: Uint8Array) => createHash("sha256").update(state).digest("hex");
    const fileHash = async (path: string) => {
      const digest = createHash("sha256");
      for await (const chunk of createReadStream(path)) digest.update(chunk);
      return digest.digest("hex");
    };
    const report: unknown[] = [];
    for (const { label } of sources) {
      if (process.env.TAU_CACHE_UPGRADE_LABEL && process.env.TAU_CACHE_UPGRADE_LABEL !== label)
        continue;
      const file = (name: string) => join(root, label, name, "collaboration.db");
      if (mode === "seed") {
        const db = new Database(file("legacy-desktop"));
        db.exec(documentHistorySchema);
        const history = sqliteDocumentHistory(db);
        const sessions = db.prepare("SELECT id,state FROM sessions").all() as {
          id: string;
          state: Buffer;
        }[];
        expect(sessions.length).toBeGreaterThan(0);
        let actions = 0;
        let duplicates = 0;
        db.transaction(() => {
          for (const { id, state } of sessions) {
            const doc = new Y.Doc({ gc: false });
            Y.applyUpdate(doc, state);
            const retained = db
              .prepare("SELECT state FROM updates WHERE document_id=? ORDER BY id")
              .all(id) as { state: Buffer }[];
            for (const row of retained) Y.applyUpdate(doc, row.state);
            for (let index = 0; index < 256; index++) {
              const before = Y.encodeStateAsUpdate(doc);
              const vector = Y.encodeStateVector(doc);
              doc.getText("title").insert(doc.getText("title").length, "迁");
              const after = Y.encodeStateAsUpdate(doc);
              const update = Y.encodeStateAsUpdate(doc, vector);
              db.prepare("INSERT INTO updates(document_id,state) VALUES(?,?)").run(
                id,
                Buffer.from(update)
              );
              if (index % 17 === 0) {
                db.prepare("INSERT INTO updates(document_id,state) VALUES(?,?)").run(
                  id,
                  Buffer.from(update)
                );
                duplicates++;
              }
              history.append(id, {
                operationId: `cache-upgrade-${index}`,
                actor: { actorId: "cache-upgrade", actorName: "migration" },
                previousRevision: hash(before),
                revision: hash(after),
                update,
                before: () => before,
                after: () => after,
                mergeable: false,
              });
              actions++;
            }
            db.prepare("INSERT OR REPLACE INTO document_drafts VALUES(?,?,?,?,?,?,?,?,?)").run(
              `migration:${id}`,
              "isolated-library",
              id,
              "retained-baseline",
              0,
              Buffer.from(Y.encodeStateAsUpdate(doc)),
              hash(Y.encodeStateAsUpdate(doc)),
              256,
              0
            );
            db.prepare("INSERT OR REPLACE INTO input_drafts VALUES(?,?,?,?,?,?,?,?,?,?,?,?)").run(
              "isolated-library",
              id,
              "retained-baseline",
              0,
              `migration:${id}`,
              "title",
              "text",
              "未确认输入",
              "original-revision",
              257,
              0,
              1
            );
            doc.destroy();
          }
        })();
        for (const name of [
          "legacy-mobile",
          "failed-desktop",
          "failed-mobile",
          "crash-desktop",
          "crash-mobile",
        ]) {
          rmSync(file(name));
          await db.backup(file(name));
        }
        db.close();
        report.push({ label, actions, duplicates, sessions: sessions.length });
      } else if (mode === "crash") {
        const db = new Database(file("crash-desktop"));
        db.function("cache_upgrade_crash", () => {
          writeFileSync(
            join(root, label, "crash-desktop", "writer-killed.json"),
            JSON.stringify({ phase: "hash-update", pid: process.pid })
          );
          return process.kill(process.pid, "SIGKILL");
        });
        db.exec(
          "CREATE TRIGGER cache_upgrade_crash BEFORE UPDATE ON updates BEGIN SELECT cache_upgrade_crash(); END;"
        );
        prepareCollaborationCache(db);
        throw new Error("崩溃故障未触发");
      } else if (mode === "cross") {
        new CollaborationLocalStore(join(root, label, "mobile-desktop")).db.close();
      } else if (mode === "recover") {
        const db = new Database(file("crash-desktop"));
        expect(db.pragma("user_version", { simple: true })).toBe(1);
        expect(
          (db.pragma("table_info(sessions)") as { name: string }[]).map(row => row.name)
        ).not.toContain("state_hash");
        db.exec("DROP TRIGGER cache_upgrade_crash");
        db.close();
        new CollaborationLocalStore(join(root, label, "crash-desktop")).db.close();
      } else {
        for (const name of ["desktop", "desktop-mobile", "legacy-desktop"])
          new CollaborationLocalStore(join(root, label, name)).db.close();
        const failed = new Database(file("failed-desktop"));
        failed.pragma("foreign_keys=ON");
        failed.exec(`CREATE TABLE migration_parent(id TEXT PRIMARY KEY);
          CREATE TABLE migration_child(id TEXT REFERENCES migration_parent(id) DEFERRABLE INITIALLY DEFERRED);
          CREATE TRIGGER cache_upgrade_fail AFTER UPDATE ON updates BEGIN INSERT INTO migration_child VALUES('missing'); END;`);
        expect(() => prepareCollaborationCache(failed)).toThrow(/FOREIGN KEY/);
        await failed.backup(join(root, label, "failed-desktop", "failed.db"));
        failed.exec("DROP TRIGGER cache_upgrade_fail");
        failed.close();
        new CollaborationLocalStore(join(root, label, "failed-desktop")).db.close();
        const future = await fileHash(file("future-desktop"));
        expect(() => new CollaborationLocalStore(join(root, label, "future-desktop"))).toThrow(
          "COLLAB_CACHE_UPGRADE_REQUIRED"
        );
        expect(await fileHash(file("future-desktop"))).toBe(future);
      }
    }
    if (mode === "seed")
      writeFileSync(join(root, "seed-report.json"), JSON.stringify(report, null, 2));
  },
  120_000
);

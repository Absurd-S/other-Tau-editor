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
